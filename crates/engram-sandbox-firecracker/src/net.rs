//! Per-sandbox networking for the Firecracker backend.
//!
//! Each VM gets a dedicated `/30` carved out of the host-agent's
//! configured engram CIDR (default `10.200.0.0/16`). The host owns
//! the gateway IP; the guest gets the next address. A TAP device
//! lives on the host, terminated at the gateway IP. Static IP via
//! the kernel `ip=` cmdline (`CONFIG_IP_PNP_*=y`) — no DHCP server
//! on the host, less attack surface.
//!
//! **Hostname policy lives at the egress proxy, not in iptables.**
//! iptables holds one host-wide guest policy (see `guest_policy`),
//! installed at host-agent startup and re-asserted after: a guest
//! reaches only the proxy, DNS and gateway listeners, through their
//! REDIRECTs; nothing from or to a guest is forwarded; a forged source
//! address is dropped; and the guest-facing interfaces carry no IPv6.
//! Per-VM provisioning is TAP (or netns + veth) creation only.
//!
//! **Invariant: two deliberate subprocess spawns per happy-path
//! restore.** Everything in the per-VM netns leg is netlink/ioctl
//! except `ip netns add` (owns the `/var/run/netns/<name>` bind-mount
//! bookkeeping the teardown cascade and the ADR 0044 K2 `ip netns
//! attach` reattach both key on) and the in-ns `iptables-restore` of
//! the SNAT and FORWARD rules (packet-filter engine, not a
//! spawn-elimination candidate without an nftables migration).
//! Firecracker itself is exec'd directly and `setns`'d in via
//! `pre_exec` — no `ip netns exec` wrapper fork.
//! Any future addition to this leg that shells out is a regression
//! against this contract (ADR 0020 P4).

use std::collections::HashSet;
use std::net::Ipv4Addr;

use engram_core::types::ids::SandboxId;

/// One `/30` carved from the engram pool. Per RFC 3021 a /30 has 4
/// addresses: network, gateway, guest, broadcast. We assign:
///   - `.0` — network (unused)
///   - `.1` — host-side TAP gateway
///   - `.2` — guest's eth0
///   - `.3` — broadcast (unused)
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub struct VmCidr {
    /// Network address (`.0`).
    network: Ipv4Addr,
}

impl VmCidr {
    pub fn new(network: Ipv4Addr) -> Self {
        Self { network }
    }

    /// `.0` of the /30. Used by the snapshot manifest to record which
    /// slot the source VM had so restore can re-reserve it.
    pub fn network(&self) -> Ipv4Addr {
        self.network
    }

    pub fn host(&self) -> Ipv4Addr {
        let o = self.network.octets();
        Ipv4Addr::new(o[0], o[1], o[2], o[3] | 0b01)
    }

    pub fn guest(&self) -> Ipv4Addr {
        let o = self.network.octets();
        Ipv4Addr::new(o[0], o[1], o[2], o[3] | 0b10)
    }

    /// `<network>/30` form for matching in iptables / netlink.
    pub fn cidr_str(&self) -> String {
        format!("{}/30", self.network)
    }

    /// Kernel `ip=` cmdline tail for the guest. Static config means
    /// no DHCP needed; CONFIG_IP_PNP brings up eth0 before init.
    pub fn kernel_ip_arg(&self) -> String {
        format!(
            "ip={}::{}:255.255.255.252::eth0:off",
            self.guest(),
            self.host()
        )
    }

    /// MAC for the TAP that terminates `host()` — a pure function of
    /// that address, and it MUST stay one.
    ///
    /// A restore provisions a brand-new TAP (`create_persistent_tap`),
    /// but the guest resumes with its neighbour table frozen from
    /// capture time: a COMPLETE entry mapping `host()` to whatever MAC
    /// the TAP had then. Let the kernel pick that MAC and it differs on
    /// every restore, so the guest happily frames every packet to a MAC
    /// that no longer exists and black-holes ALL egress until the
    /// neighbour entry ages out — `base_reachable_time_ms` (30s) plus
    /// the probe ladder, measured at 55-65s in prod on 2026-08-16.
    ///
    /// Deriving the MAC from the address the entry is keyed on keeps
    /// both halves of that mapping frozen in the same snapshot, so the
    /// baked entry is correct on every restore, on any host, with no
    /// flush and no window. `bake_cidr` is read back out of the
    /// snapshot sidecar on the warm leg, which is what makes this hold
    /// across a cross-host restore too.
    ///
    /// `0x02` sets the locally-administered bit and clears the
    /// multicast bit. Keying on the gateway rather than a single
    /// constant also keeps cold-create TAPs — which share the host root
    /// netns — distinct from one another.
    pub fn tap_mac(&self) -> [u8; 6] {
        let o = self.host().octets();
        [0x02, 0x00, o[0], o[1], o[2], o[3]]
    }
}

/// Carves the host-agent's engram CIDR into /30s. Sequential
/// allocator with destroy-time recycle; in-memory only because
/// sandboxes don't outlive the host-agent.
#[derive(Debug)]
pub struct NetworkAllocator {
    pool_base: u32,
    pool_size: u32,
    next: u32,
    in_use: HashSet<u32>,
    free: Vec<u32>,
}

#[derive(Debug)]
pub enum AllocError {
    /// The pool's been fully carved up. With a /16 that's 16k
    /// concurrent sandboxes — way past anything the host can host.
    PoolExhausted,
    /// `reserve()` asked for a slot that's already handed out.
    /// Cross-host cold resume can hit this when the receiving host's
    /// allocator already gave the same /30 to another sandbox.
    SlotTaken,
    /// `reserve()` asked for a /30 that doesn't fall within this
    /// allocator's pool (different /16, or alignment off). Treated as
    /// a hard error rather than skip-with-warn — the manifest must
    /// have been written by a host configured against a different
    /// pool, which is a deployment bug, not a routine collision.
    OutOfPool,
}

impl std::fmt::Display for AllocError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PoolExhausted => write!(f, "engram CIDR pool exhausted"),
            Self::SlotTaken => write!(f, "/30 slot already in use"),
            Self::OutOfPool => write!(f, "/30 outside the engram pool"),
        }
    }
}

impl std::error::Error for AllocError {}

impl NetworkAllocator {
    /// Build an allocator over `pool/16`. Lower octets must be 0
    /// (we carve exactly one /16 — `10.200.0.0/16` is the canonical
    /// default).
    ///
    /// ADR 0014 M1.16: slot 0 (the `10.200.0.0/30` at the base of
    /// the pool) is **reserved**. That slot is the bake-time CIDR
    /// every warm-restored sandbox's snapshot embeds — the host
    /// recreates a TAP at `10.200.0.1` inside the per-VM netns
    /// to match the VM's baked-in default gateway. If `alloc()`
    /// also handed slot 0 out as a SNAT slot, the veth-B inside
    /// the netns would get assigned `10.200.0.2`, colliding with
    /// the VM's eth0. Kernel sees `10.200.0.2` as locally hosted
    /// and short-circuits host-agent dials to ttyd through
    /// loopback → SHELL tab fails with EHOSTUNREACH/ECONNREFUSED.
    ///
    /// Reserving slot 0 at construction sidesteps the collision —
    /// SNAT slots start at slot 1 (`10.200.0.4/30`), guaranteed
    /// disjoint from `bake_cidr`. Cold-path sandboxes also avoid
    /// it for free (their /30 comes from the same allocator).
    pub fn new(pool: Ipv4Addr) -> Self {
        let octets = pool.octets();
        let base = u32::from_be_bytes([octets[0], octets[1], 0, 0]);
        let mut in_use = HashSet::new();
        // Reserve slot 0 (the bake CIDR). See ADR 0014 M1.16 above.
        in_use.insert(0);
        Self {
            pool_base: base,
            // 16384 /30s in a /16.
            pool_size: 1 << 14,
            // Start at slot 1; slot 0 is the bake CIDR and stays
            // permanently in `in_use`.
            next: 1,
            in_use,
            free: Vec::new(),
        }
    }

    pub fn alloc(&mut self) -> Result<VmCidr, AllocError> {
        let slot = if let Some(s) = self.free.pop() {
            s
        } else if self.next < self.pool_size {
            let s = self.next;
            self.next += 1;
            s
        } else {
            return Err(AllocError::PoolExhausted);
        };
        self.in_use.insert(slot);
        Ok(VmCidr::new(self.cidr_for_slot(slot)))
    }

    pub fn free(&mut self, cidr: VmCidr) {
        let Some(slot) = self.try_slot_for_cidr(cidr) else {
            return;
        };
        // ADR 0014 M1.16: slot 0 (the bake CIDR) is permanently
        // reserved — silently refuse to free it so a stray
        // `allocator.free(bake_cidr)` doesn't accidentally release
        // the slot back into the alloc pool and reintroduce the
        // SNAT/eth0 collision.
        if slot == 0 {
            return;
        }
        if self.in_use.remove(&slot) {
            self.free.push(slot);
        }
    }

    /// Re-allocate a specific /30 — the path restore takes after the
    /// snapshot manifest tells it which slot the original VM had. The
    /// kernel's `ip=` cmdline is baked into `state.bin`, so a restored
    /// VM has to come back on the same guest IP, which means the same
    /// /30. Cross-host: if the receiving host happens to have already
    /// handed out this slot, the caller falls back to no-egress
    /// rather than failing the restore.
    pub fn reserve(&mut self, cidr: VmCidr) -> Result<VmCidr, AllocError> {
        let slot = self.try_slot_for_cidr(cidr).ok_or(AllocError::OutOfPool)?;
        if slot >= self.pool_size {
            return Err(AllocError::OutOfPool);
        }
        if self.in_use.contains(&slot) {
            return Err(AllocError::SlotTaken);
        }
        if let Some(pos) = self.free.iter().position(|&s| s == slot) {
            self.free.swap_remove(pos);
        } else if slot >= self.next {
            // Bump `next` past the requested slot. Mark intervening
            // slots as free so a subsequent `alloc()` doesn't skip
            // them and prematurely exhaust the pool.
            for s in self.next..slot {
                self.free.push(s);
            }
            self.next = slot + 1;
        }
        self.in_use.insert(slot);
        Ok(cidr)
    }

    fn cidr_for_slot(&self, slot: u32) -> Ipv4Addr {
        let raw = self.pool_base + slot * 4;
        Ipv4Addr::from(raw.to_be_bytes())
    }

    /// Inverse of `cidr_for_slot`. Returns None when the CIDR is
    /// outside the pool or misaligned to a /30 boundary, so a stale
    /// manifest can't crash the host with subtraction underflow.
    fn try_slot_for_cidr(&self, cidr: VmCidr) -> Option<u32> {
        let raw = u32::from_be_bytes(cidr.network.octets());
        if raw < self.pool_base {
            return None;
        }
        let off = raw - self.pool_base;
        if off & 0b11 != 0 {
            return None;
        }
        Some(off / 4)
    }

    pub fn live_count(&self) -> usize {
        self.in_use.len()
    }
}

mod guest_policy;

use guest_policy::REDIRECTED;
pub use guest_policy::{
    guest_chain_rules, is_jump_to, is_owned_chain, is_owned_comment, parse_save, policy_drift,
    restore_script, sweep, Drift, Family, GuestPorts, InstalledPolicy, OwnedChain, Sweep,
    GUEST_FORWARD_CHAIN, GUEST_INPUT_CHAIN, GUEST_LOCAL_CHAIN, GUEST_NAT_CHAIN, GUEST_RAW6_CHAIN,
    GUEST_RAW_CHAIN, GUEST_TRANSIT6_CHAIN, GUEST_TRANSIT_CHAIN, OWNED_CHAINS,
};

/// Name prefix of a guest TAP: a cold-path TAP in the host root netns,
/// or the TAP inside a per-VM netns.
pub const TAP_PREFIX: &str = "tap-engr-";
/// Name prefix of the host-root side of a per-VM netns veth pair.
pub const VETH_HOST_PREFIX: &str = "vh-engr-";
/// Name prefix of the per-VM netns side of the veth pair.
pub const VETH_NS_PREFIX: &str = "vg-engr-";
/// Name prefix of a per-VM netns.
pub const NETNS_PREFIX: &str = "engr-vm-";

/// The interfaces a guest's packets enter the host root netns on: the
/// cold path's TAP and the warm path's host-side veth. Guest rules match
/// on these, not on a source address, because the guest chooses its
/// source address and cannot choose its interface.
pub const GUEST_IFACE_PREFIXES: [&str; 2] = [TAP_PREFIX, VETH_HOST_PREFIX];

/// The iptables interface pattern for a name prefix.
pub fn iface_pattern(prefix: &str) -> String {
    format!("{prefix}+")
}

/// True for an interface a guest's packets enter the host root netns on.
pub fn is_guest_iface(name: &str) -> bool {
    GUEST_IFACE_PREFIXES.iter().any(|p| name.starts_with(p))
}

/// The six hex characters of a sandbox ID that every per-sandbox
/// interface and netns name ends in. Linux's `IFNAMSIZ` is 16 with the
/// trailing NUL, so a name has at most 15 characters.
fn id_suffix(sandbox_id: SandboxId) -> String {
    sandbox_id
        .to_string()
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .take(6)
        .collect()
}

pub fn tap_name_for(sandbox_id: SandboxId) -> String {
    format!("{TAP_PREFIX}{}", id_suffix(sandbox_id))
}

/// Default port the filtering DNS proxy binds on. 5353 not 53 so
/// the host's systemd-resolved (bound on 127.0.0.53:53) can keep
/// running for the host's own name resolution.
pub const DEFAULT_DNS_PORT: u16 = 5353;

/// Per-sandbox network state stashed on `LiveSandbox` so destroy
/// can release the slot and delete the TAP. No iptables per-VM —
/// all policy is global (applied once at host_startup) or at the
/// proxy.
#[derive(Clone, Debug)]
pub struct NetSetup {
    pub vm_cidr: VmCidr,
    pub tap_name: String,
}

/// Errors from the Linux runtime layer. Distinct from `SandboxError`
/// so the caller decides whether to escalate (`create` failure) or
/// just log (`destroy` best-effort cleanup).
#[derive(Debug)]
pub enum NetError {
    Spawn(String, std::io::Error),
    /// A file-system operation (a procfs or sysfs read or write, a netns
    /// open) failed: what was done, and the error.
    Io(String, std::io::Error),
    Failed {
        cmd: String,
        status: i32,
        stderr: String,
    },
    Alloc(AllocError),
}

impl std::fmt::Display for NetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Spawn(cmd, e) => write!(f, "spawn {cmd}: {e}"),
            Self::Io(what, e) => write!(f, "{what}: {e}"),
            Self::Failed {
                cmd,
                status,
                stderr,
            } => {
                write!(f, "{cmd} exited with status {status}: {stderr}")
            }
            Self::Alloc(e) => write!(f, "alloc: {e}"),
        }
    }
}

impl std::error::Error for NetError {}

impl From<NetError> for engram_core::SandboxError {
    fn from(e: NetError) -> Self {
        engram_core::SandboxError::Vm(Box::new(StringError(e.to_string())))
    }
}

#[derive(Debug)]
struct StringError(String);
impl std::fmt::Display for StringError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for StringError {}

/// A program the network code runs. The host-agent runtime image
/// (`docker/host-agent.Dockerfile`) must carry each one; a unit test
/// checks that the image installs the package that ships it.
#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HostBin {
    Ip,
    Save(Family),
    Restore(Family),
}

#[cfg(any(target_os = "linux", test))]
impl HostBin {
    #[cfg(test)]
    const ALL: [HostBin; 5] = [
        HostBin::Ip,
        HostBin::Save(Family::V4),
        HostBin::Save(Family::V6),
        HostBin::Restore(Family::V4),
        HostBin::Restore(Family::V6),
    ];

    fn name(self) -> &'static str {
        match self {
            HostBin::Ip => "ip",
            HostBin::Save(Family::V4) => "iptables-save",
            HostBin::Save(Family::V6) => "ip6tables-save",
            HostBin::Restore(Family::V4) => "iptables-restore",
            HostBin::Restore(Family::V6) => "ip6tables-restore",
        }
    }

    /// The Debian package that ships the program.
    #[cfg(test)]
    fn package(self) -> &'static str {
        match self {
            HostBin::Ip => "iproute2",
            HostBin::Save(_) | HostBin::Restore(_) => "iptables",
        }
    }
}

/// The only way this module starts a process.
#[cfg(target_os = "linux")]
fn host_command(bin: HostBin) -> tokio::process::Command {
    tokio::process::Command::new(bin.name())
}

#[cfg(target_os = "linux")]
async fn run_cmd(bin: HostBin, args: &[&str]) -> Result<(), NetError> {
    let output = host_command(bin)
        .args(args)
        .output()
        .await
        .map_err(|e| NetError::Spawn(bin.name().to_string(), e))?;
    if !output.status.success() {
        return Err(NetError::Failed {
            cmd: format!("{} {}", bin.name(), args.join(" ")),
            status: output.status.code().unwrap_or(-1),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        });
    }
    Ok(())
}

/// How long an iptables command waits for the xtables lock that
/// kube-proxy and other agents on the node also take.
#[cfg(target_os = "linux")]
const XTABLES_WAIT_SECS: &str = "10";

/// The live `family` ruleset of the calling netns, as `iptables-save`
/// prints it.
#[cfg(target_os = "linux")]
async fn iptables_save(family: Family) -> Result<String, NetError> {
    let bin = HostBin::Save(family);
    let out = host_command(bin)
        .output()
        .await
        .map_err(|e| NetError::Spawn(bin.name().to_string(), e))?;
    if !out.status.success() {
        return Err(NetError::Failed {
            cmd: bin.name().to_string(),
            status: out.status.code().unwrap_or(-1),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(any(target_os = "linux", test))]
async fn ensure_sysctl_enabled(path: &str) -> Result<(), NetError> {
    let value = tokio::fs::read_to_string(path)
        .await
        .map_err(|e| NetError::Io(format!("read {path}"), e))?;
    if value.trim() == "1" {
        return Ok(());
    }
    tokio::fs::write(path, b"1")
        .await
        .map_err(|e| NetError::Io(format!("write {path}"), e))?;
    let value = tokio::fs::read_to_string(path)
        .await
        .map_err(|e| NetError::Io(format!("read {path}"), e))?;
    if value.trim() != "1" {
        return Err(NetError::Failed {
            cmd: format!("read {path}"),
            status: -1,
            stderr: "expected sysctl value 1 after write".into(),
        });
    }
    Ok(())
}

/// Write `1` to an interface's `disable_ipv6` in the calling thread's
/// netns. The guest-facing interfaces carry IPv4 only: with IPv6 off the
/// kernel drops every IPv6 packet a guest sends before any protocol
/// handling, so no host IPv6 listener, neighbour discovery or router
/// advertisement is reachable from a guest, and no ip6tables rule order
/// matters. `iface` may be `all`, which in a fresh netns also sets the
/// default for interfaces created later. A kernel without IPv6 has no
/// `/proc/sys/net/ipv6`; there is then nothing to disable.
#[cfg(target_os = "linux")]
fn disable_ipv6(iface: &str) -> Result<(), NetError> {
    if !std::path::Path::new("/proc/sys/net/ipv6").exists() {
        return Ok(());
    }
    let path = format!("/proc/sys/net/ipv6/conf/{iface}/disable_ipv6");
    std::fs::write(&path, b"1").map_err(|e| NetError::Io(format!("write {path}"), e))
}

/// The installed guest network policy: the ports it was built from and
/// the chains as installed. [`reassert_guest_policy`] keeps it in place.
#[cfg(target_os = "linux")]
#[derive(Debug)]
pub struct GuestPolicy {
    ports: GuestPorts,
    installed: InstalledPolicy,
}

/// FC networking is Linux-only; no policy is ever installed elsewhere.
#[cfg(not(target_os = "linux"))]
#[derive(Debug)]
pub struct GuestPolicy(());

#[cfg(target_os = "linux")]
fn has_ipv6() -> bool {
    std::path::Path::new("/proc/sys/net/ipv6").exists()
}

/// The live IPv4 ruleset and, on a kernel with IPv6, the IPv6 one.
#[cfg(target_os = "linux")]
async fn save_both() -> Result<(String, Option<String>), NetError> {
    let save4 = iptables_save(Family::V4).await?;
    let save6 = match has_ipv6() {
        true => Some(iptables_save(Family::V6).await?),
        false => None,
    };
    Ok((save4, save6))
}

/// Install the guest policy (see [`guest_chain_rules`]) over the live
/// ruleset: one `iptables-restore`, then one `ip6tables-restore` when
/// the kernel has IPv6, each built from a fresh save and applied as one
/// transaction. A failure is retried `RESTORE_ATTEMPTS` times with
/// backoff, then fails the install, with the error naming the family,
/// table and input line the restore failed on. Returns the chains as
/// installed.
#[cfg(target_os = "linux")]
async fn install_guest_policy(ports: &GuestPorts) -> Result<InstalledPolicy, NetError> {
    let rules = guest_chain_rules(ports);
    for family in [Family::V4, Family::V6] {
        if family == Family::V6 && !has_ipv6() {
            continue;
        }
        let mut attempt = 1;
        loop {
            let result = async {
                let save = iptables_save(family).await?;
                restore_iptables(
                    family,
                    &["--noflush", "-w", XTABLES_WAIT_SECS],
                    &restore_script(family, &rules, &save),
                    None,
                )
                .await
            }
            .await;
            match result {
                Ok(()) => break,
                Err(e) if attempt < RESTORE_ATTEMPTS => {
                    tracing::warn!(attempt, error = %e, "guest network policy restore failed; retrying");
                    tokio::time::sleep(std::time::Duration::from_millis(100 << (attempt - 1)))
                        .await;
                    attempt += 1;
                }
                Err(e) => return Err(name_failed_input(family, name_missing_rpfilter(e))),
            }
        }
    }
    let (save4, save6) = save_both().await?;
    Ok(InstalledPolicy::from_saves(&save4, save6.as_deref()))
}

/// The restore input line `iptables-restore` names in its error: "Error
/// occurred at line: N" (iptables-nft and recent legacy) or "line N
/// failed" (older legacy).
#[cfg(any(target_os = "linux", test))]
fn failed_line(error: &str) -> Option<usize> {
    let after = |marker: &str| {
        let i = error.find(marker)? + marker.len();
        let digits: String = error[i..]
            .trim_start()
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        digits.parse().ok()
    };
    after("Error occurred at line:").or_else(|| {
        let i = error.find(" failed")?;
        let words: Vec<&str> = error[..i].split_whitespace().collect();
        match words.as_slice() {
            [.., "line", n] => n.parse().ok(),
            _ => None,
        }
    })
}

/// Name the kernel module when `iptables-restore` fails on the rpfilter
/// match, which the raw chain needs. The error text may not name the
/// match, so the line it failed at is looked up in the echoed input.
#[cfg(any(target_os = "linux", test))]
fn name_missing_rpfilter(e: NetError) -> NetError {
    let NetError::Failed {
        cmd,
        status,
        stderr,
    } = e
    else {
        return e;
    };
    let (error, input) = stderr
        .split_once("\n--- input ---\n")
        .unwrap_or((&stderr, ""));
    let failed_on_rpfilter = error.contains("rpfilter")
        || failed_line(error)
            .and_then(|n| input.lines().nth(n.checked_sub(1)?))
            .is_some_and(|line| line.contains("-m rpfilter"));
    if !failed_on_rpfilter {
        return NetError::Failed {
            cmd,
            status,
            stderr,
        };
    }
    NetError::Failed {
        cmd,
        status,
        stderr: format!(
            "the kernel cannot load the rpfilter match: load ipt_rpfilter or \
             xt_rpfilter (CONFIG_IP_NF_MATCH_RPFILTER); under iptables-nft the \
             match also needs nft_compat. {stderr}"
        ),
    }
}

/// One line naming where a policy restore of `family` failed: the
/// table and the input line `iptables-restore` reported, or, when the
/// error names no line, that it does not.
#[cfg(any(target_os = "linux", test))]
fn restore_failure_line(family: Family, stderr: &str) -> String {
    let family = match family {
        Family::V4 => "IPv4",
        Family::V6 => "IPv6",
    };
    let (error, input) = stderr
        .split_once("\n--- input ---\n")
        .unwrap_or((stderr, ""));
    let lines: Vec<&str> = input.lines().collect();
    let Some(n) = failed_line(error) else {
        return format!(
            "{family} guest policy restore failed; the error names no input line: {}",
            error.trim()
        );
    };
    let Some(line) = n.checked_sub(1).and_then(|i| lines.get(i)) else {
        return format!(
            "{family} guest policy restore failed at input line {n}, past the input: {}",
            error.trim()
        );
    };
    let table = lines[..n - 1]
        .iter()
        .rev()
        .find_map(|l| l.strip_prefix('*'))
        .unwrap_or("?");
    format!("{family} guest policy restore failed in table {table}, input line {n}: {line}")
}

/// Put [`restore_failure_line`] first in a failed restore's error.
#[cfg(any(target_os = "linux", test))]
fn name_failed_input(family: Family, e: NetError) -> NetError {
    match e {
        NetError::Failed {
            cmd,
            status,
            stderr,
        } => NetError::Failed {
            cmd,
            status,
            stderr: format!("{}\n{stderr}", restore_failure_line(family, &stderr)),
        },
        other => other,
    }
}

/// Attempts at one policy restore before startup fails. The xtables
/// lock wait (`-w`) covers a held lock; a retry covers a restore that
/// another agent's concurrent change makes fail.
#[cfg(target_os = "linux")]
const RESTORE_ATTEMPTS: u32 = 4;

/// Apply the host-wide guest network policy. Idempotent, and declarative
/// across restarts: the owned chains are rebuilt from the current
/// arguments, and every owned rule and chain the current policy does
/// not define is removed (see [`sweep`]).
/// Returns the installed policy, which [`reassert_guest_policy`] keeps
/// in place.
#[cfg(target_os = "linux")]
pub async fn host_startup(
    proxy_port: Option<u16>,
    dns_port: Option<u16>,
    guest_gateway_port: Option<u16>,
    guest_otel_port: Option<u16>,
) -> Result<GuestPolicy, NetError> {
    // The warm path's per-VM netns forwards guest packets to its veth,
    // and a new netns copies `ip_forward` from the root netns. The root
    // FORWARD chains still drop every guest packet. REDIRECT delivers to
    // the primary address of the guest interface, so no guest packet
    // needs a 127.0.0.0/8 destination (`route_localnet`).
    ensure_sysctl_enabled("/proc/sys/net/ipv4/ip_forward").await?;
    // Guests that outlive a host-agent restart keep the interfaces an
    // earlier build made; new ones get IPv6 disabled at provision.
    disable_guest_ipv6().await?;
    let ports = GuestPorts::new(proxy_port, dns_port, guest_gateway_port, guest_otel_port);
    let installed = install_guest_policy(&ports).await?;
    Ok(GuestPolicy { ports, installed })
}

/// Disable IPv6 on every guest interface of the root netns that has it
/// enabled. Returns those interfaces.
#[cfg(target_os = "linux")]
async fn disable_guest_ipv6() -> Result<Vec<String>, NetError> {
    if !has_ipv6() {
        return Ok(Vec::new());
    }
    let mut enabled = Vec::new();
    let mut entries = tokio::fs::read_dir("/sys/class/net")
        .await
        .map_err(|e| NetError::Io("read /sys/class/net".into(), e))?;
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|e| NetError::Io("read /sys/class/net".into(), e))?
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_guest_iface(&name) {
            continue;
        }
        let path = format!("/proc/sys/net/ipv6/conf/{name}/disable_ipv6");
        let result = match tokio::fs::read_to_string(&path).await {
            Ok(v) if v.trim() == "1" => continue,
            Ok(_) => disable_ipv6(&name),
            Err(e) => Err(NetError::Io(format!("read {path}"), e)),
        };
        match result {
            Ok(()) => enabled.push(name),
            // The interface went away after the listing.
            Err(NetError::Io(_, e)) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(enabled)
}

/// Check the installed guest policy against the live rulesets and the
/// guest interfaces, and repair what changed: IPv6 is disabled again on
/// each guest interface that has it, and the whole policy is installed
/// again when a jump is no longer first in its hook or an owned chain
/// changed. Other components (a DNS cache, kube-proxy, a container
/// runtime) insert rules at the top of the hooks at any time. Returns
/// what was repaired. Costs two `*-save` spawns when nothing changed.
#[cfg(target_os = "linux")]
pub async fn reassert_guest_policy(policy: &mut GuestPolicy) -> Result<Vec<Drift>, NetError> {
    let (save4, save6) = save_both().await?;
    let mut drift = policy_drift(&policy.installed, &save4, save6.as_deref());
    if !drift.is_empty() {
        policy.installed = install_guest_policy(&policy.ports).await?;
    }
    drift.extend(
        disable_guest_ipv6()
            .await?
            .into_iter()
            .map(Drift::Ipv6Enabled),
    );
    Ok(drift)
}

/// Extract the TCP port a guest must be let through to for the
/// configured `ENGRAM_GUEST_OTEL_ENDPOINT`, for the INPUT pinhole in
/// [`guest_chain_rules`]. Accepts the `http://host:port` shapes the
/// OTLP SDKs accept; an endpoint with no explicit port defaults to
/// 4317 (OTLP/gRPC). Returns `None` only for a malformed port —
/// the caller then installs no pinhole and the guest dial fails
/// closed (DROP), never open.
pub fn otel_endpoint_port(endpoint: &str) -> Option<u16> {
    const OTLP_GRPC_DEFAULT_PORT: u16 = 4317;
    let rest = endpoint
        .split_once("://")
        .map_or(endpoint, |(_, rest)| rest);
    // Strip any path component before looking for the port.
    let authority = rest.split('/').next().unwrap_or(rest);
    match authority.rsplit_once(':') {
        Some((_, port)) => port.parse().ok(),
        None => Some(OTLP_GRPC_DEFAULT_PORT),
    }
}

/// Provision the host-side networking for a fresh sandbox: alloc
/// a /30, create the TAP, assign the gateway IP, bring it up.
/// All policy is global; this is just the wire.
#[cfg(target_os = "linux")]
pub async fn provision(
    sandbox_id: SandboxId,
    allocator: &parking_lot::Mutex<NetworkAllocator>,
) -> Result<NetSetup, NetError> {
    let vm_cidr = allocator.lock().alloc().map_err(NetError::Alloc)?;
    let tap_name = tap_name_for(sandbox_id);
    provision_with_named_tap(vm_cidr, &tap_name).await
}

/// Cold-create leg (bake / fresh sandbox), NEVER on the session-restore
/// hot path — restore routes through `provision_netns`/
/// `provision_netns_inner`'s per-VM netns instead. `provision`'s /30
/// alloc and the sandbox's own `tap_name_for`-derived name are passed
/// straight through; this only ever runs in host root, so it can call
/// `create_persistent_tap` directly (no setns dance).
#[cfg(target_os = "linux")]
async fn provision_with_named_tap(vm_cidr: VmCidr, tap_name: &str) -> Result<NetSetup, NetError> {
    let (conn, handle, _) = rtnetlink::new_connection()
        .map_err(|e| netlink_err("host netlink socket", e.to_string()))?;
    let conn_task = tokio::spawn(conn);

    // Existence-gated pre-clean (same pattern as the warm netns leg):
    // only issue a netlink delete when a leftover TAP is actually
    // there, instead of unconditionally shelling out to `ip link
    // delete`.
    if let Ok(idx) = link_index(&handle, tap_name).await {
        let _ = handle.link().del(idx).execute().await;
    }

    // `TUNSETIFF`/`TUNSETPERSIST` bind to the CALLING THREAD's netns.
    // This function only ever runs in host root (bake / cold-create —
    // see `provision`'s doc comment), so it can call
    // `create_persistent_tap` directly; contrast the warm leg's
    // netns'd call to the same helper inside a dedicated setns'd
    // thread in `provision_netns_inner`.
    create_persistent_tap(tap_name)?;
    // Before the link comes up, so it never gets an IPv6 address.
    disable_ipv6(tap_name)?;

    let tap_idx = link_index(&handle, tap_name).await?;
    handle
        .address()
        .add(tap_idx, std::net::IpAddr::V4(vm_cidr.host()), 30)
        .execute()
        .await
        .map_err(|e| netlink_err("tap addr", e.to_string()))?;
    // MAC + up in ONE message: the TAP is never briefly live carrying
    // the kernel's random address. See `VmCidr::tap_mac`.
    handle
        .link()
        .set(
            rtnetlink::LinkUnspec::new_with_index(tap_idx)
                .address(vm_cidr.tap_mac().to_vec())
                .up()
                .build(),
        )
        .execute()
        .await
        .map_err(|e| netlink_err("tap mac+up", e.to_string()))?;
    drop(handle);
    conn_task.abort();

    Ok(NetSetup {
        vm_cidr,
        tap_name: tap_name.to_string(),
    })
}

/// Tear down the host-side networking. Best-effort.
#[cfg(target_os = "linux")]
pub async fn teardown(setup: &NetSetup, allocator: &parking_lot::Mutex<NetworkAllocator>) {
    if let Err(e) = run_cmd(HostBin::Ip, &["link", "delete", &setup.tap_name]).await {
        tracing::debug!(tap = %setup.tap_name, error = %e, "tap delete failed");
    }
    allocator.lock().free(setup.vm_cidr);
}

// ============================================================================
// ADR 0014 M1.16 — per-VM network namespaces for warm slots
// ============================================================================
//
// Cold path: each VM owns a TAP in the host root netns with a /30
// from the host pool; the bake's `ip=…` kernel cmdline encodes that
// VM's specific guest IP.
//
// Warm path can't do that — the snapshot's `ip=…` is baked once at
// bake time, so every restore inherits the same guest IP
// (10.200.0.2). FC v1.10.1 forbids changing `host_dev_name` via
// PATCH, so we can't even rebind the TAP per restore. To get N
// concurrent warm slots, each VM runs in its own netns where the
// bake's TAP name + guest IP are reused collision-free. A veth
// pair plugs the netns into the host root; netns-local
// POSTROUTING SNAT rewrites the VM's source IP (10.200.0.2) to a
// unique-per-VM `snat_cidr.guest()` drawn from the same host-pool
// allocator the cold path uses. The egress proxy registry indexes
// against that unique IP, just like for cold sessions.

/// Naming for the netns hosting one warm-restored VM. Resolves under
/// `/var/run/netns/<name>`, the bind-mount `ip netns add` publishes
/// (`netns_path_for` below) and that `spawn_firecracker`'s direct exec +
/// `pre_exec` `setns(2)` closure opens to enter the namespace — the two
/// consumers of this name.
pub fn netns_name_for(sandbox_id: SandboxId) -> String {
    format!("{NETNS_PREFIX}{}", id_suffix(sandbox_id))
}

/// Bind-mount path the kernel publishes per-netns. `ip netns add`
/// creates this; opening + `setns(CLONE_NEWNET)` is how the FC
/// child enters the namespace.
pub fn netns_path_for(sandbox_id: SandboxId) -> std::path::PathBuf {
    std::path::PathBuf::from(netns_path(&netns_name_for(sandbox_id)))
}

/// `/var/run/netns/<name>`: where `ip netns add` publishes a netns.
pub fn netns_path(netns_name: &str) -> String {
    format!("/var/run/netns/{netns_name}")
}

/// veth pair names: the host side and the netns side.
pub fn veth_names_for(sandbox_id: SandboxId) -> (String, String) {
    let suffix = id_suffix(sandbox_id);
    (
        format!("{VETH_HOST_PREFIX}{suffix}"),
        format!("{VETH_NS_PREFIX}{suffix}"),
    )
}

/// Per-VM netns bookkeeping. Persisted on `LiveSandbox` so
/// `destroy()` can reverse provisioning. `host_reachable_ip()`
/// is the value the egress proxy registry uses and that
/// `guest_endpoints().egress_identity` exposes.
#[derive(Clone, Debug)]
pub struct NetnsSetup {
    /// `engr-vm-<id>` — also resolves to `/var/run/netns/engr-vm-<id>`.
    pub netns_name: String,
    /// Host-root-side veth.
    pub veth_host: String,
    /// Netns-side veth.
    pub veth_ns: String,
    /// TAP name FC opens via `host_dev_name` in state.bin. Created
    /// inside the netns so the bake's name doesn't collide globally.
    pub tap_name: String,
    /// The bake's /30 — `10.200.0.0/30` today, same in every snapshot.
    /// `vm_cidr.guest()` is the kernel-cmdline-assigned VM IP that
    /// every warm restore inherits. The netns's TAP terminates at
    /// `vm_cidr.host()` so the VM's gateway ARP succeeds.
    pub vm_cidr: VmCidr,
    /// Per-VM SNAT slot from the host-pool allocator.
    /// `snat_cidr.guest()` is the SNAT'd source the egress proxy
    /// and dashboard SHELL tab both see.
    pub snat_cidr: VmCidr,
}

impl NetnsSetup {
    /// The host-routable IP identifying this VM from outside the
    /// netns. Egress proxy registry indexes against this; the
    /// shell-tab proxy dials `ws://<this>:7681/ws`.
    pub fn host_reachable_ip(&self) -> Ipv4Addr {
        self.snat_cidr.guest()
    }
}

/// Provision a per-VM netns for a warm restore.
///
/// - Allocates a host-pool /30 for the SNAT source (released by
///   `teardown_netns`).
/// - `ip netns add` + veth pair + bring up `lo`, both veth sides.
/// - Inside the netns: create the bake's TAP, terminate at
///   `bake_cidr.host()` (the VM's expected gateway), default route
///   via the veth-A peer endpoint.
/// - Inside the netns, one `iptables-restore` installs the SNAT of
///   `bake_cidr.guest()` → `snat_cidr.guest()` and the FORWARD filter
///   (see [`netns_filter_script`]).
/// - On error, releases the SNAT slot AND best-effort deletes any
///   partially-created netns + veth so a subsequent retry doesn't
///   trip over a leftover.
#[cfg(target_os = "linux")]
pub async fn provision_netns(
    sandbox_id: SandboxId,
    bake_cidr: VmCidr,
    tap_name: &str,
    allocator: &parking_lot::Mutex<NetworkAllocator>,
) -> Result<NetnsSetup, NetError> {
    // Reserve the bake CIDR before allocating a snat slot. The bake
    // CIDR is the slot the BAKE-time VM occupied (recorded into the
    // snapshot's state.bin); every warm-restored VM from this template
    // inherits it via `ip=` cmdline. Multiple concurrent restores from
    // the same template ALL share that /30 — we must `reserve` it so
    // `alloc()` doesn't hand the same slot back to a different VM as
    // a SNAT slot (which would collide on the host-visible side).
    //
    // We `reserve` the bake CIDR so `alloc()` can't hand the slot out
    // as someone else's SNAT slot. We do NOT track whether this restore
    // was the first reserver, because that fact is useless on the
    // release side: "I reserved first" is not "I am the last holder".
    // A sibling same-template restore may go live on this exact /30
    // while we are still inside `provision_netns_inner`, so neither the
    // error path below nor `teardown_netns` may EVER free the bake CIDR
    // (doing so reintroduces the collision — observed in prod 2026-05-21
    // where a freed shared bake slot was reclaimed by a later alloc,
    // the kernel's route table double-bound the /30, the SHELL tab's
    // host→VM dial reached the wrong VM, and ttyd answered with
    // Connection refused). See `teardown_netns` for the leak-rather-
    // than-collide rationale; the leaked /30 is reclaimed when the
    // allocator restarts with the host-agent.
    let _ = allocator.lock().reserve(bake_cidr);
    let snat_cidr = allocator.lock().alloc().map_err(NetError::Alloc)?;
    let t_provision = std::time::Instant::now();
    let res = provision_netns_inner(sandbox_id, bake_cidr, snat_cidr, tap_name).await;
    // This leg is in every restore and the teleport dest pipeline.
    tracing::info!(
        sandbox_id = %sandbox_id,
        netns_provision_ms = t_provision.elapsed().as_millis() as u64,
        ok = res.is_ok(),
        "netns provisioned (netlink-first)",
    );
    if let Err(ref e) = res {
        tracing::debug!(error = %e, "provision_netns failed; releasing snat slot");
        let (veth_host, _) = veth_names_for(sandbox_id);
        let netns = netns_name_for(sandbox_id);
        let _ = run_cmd(HostBin::Ip, &["netns", "delete", &netns]).await;
        let _ = run_cmd(HostBin::Ip, &["link", "delete", &veth_host]).await;
        // Free ONLY the snat slot we allocated above. We must NOT free
        // the bake CIDR even though we may have been its first reserver:
        // a sibling same-template restore may already be live on it (its
        // `reserve` got SlotTaken but its provision succeeded), and
        // releasing a shared /30 still in use re-arms the 2026-05-21
        // cross-VM routing collision. This mirrors `teardown_netns`,
        // which deliberately leaks the bake CIDR for the same reason.
        allocator.lock().free(snat_cidr);
    }
    res
}

#[cfg(target_os = "linux")]
async fn provision_netns_inner(
    sandbox_id: SandboxId,
    bake_cidr: VmCidr,
    snat_cidr: VmCidr,
    tap_name: &str,
) -> Result<NetnsSetup, NetError> {
    let netns_name = netns_name_for(sandbox_id);
    let (veth_host, veth_ns) = veth_names_for(sandbox_id);

    // Host-root netlink handle, created up front so the idempotency
    // pre-clean below can use it instead of shelling out.
    let (conn, handle, _) = rtnetlink::new_connection()
        .map_err(|e| netlink_err("host netlink socket", e.to_string()))?;
    let conn_task = tokio::spawn(conn);

    // Idempotency: a leftover netns or veth from a prior failed
    // provision would block the additive commands below. On the
    // happy path neither exists, so both legs are existence-gated
    // rather than unconditional spawns:
    //   - the netns bind-mount is a `Path::exists` stat (no syscall
    //     equivalent — `ip netns add`'s bookkeeping is filesystem,
    //     not netlink); only shell out to `ip netns delete` when a
    //     leftover is actually there.
    //   - the host-side veth is a `link_index` netlink lookup; only
    //     issue a netlink `link().del()` when it's found.
    if netns_path_for(sandbox_id).exists() {
        let _ = run_cmd(HostBin::Ip, &["netns", "delete", &netns_name]).await;
    }
    if let Ok(idx) = link_index(&handle, &veth_host).await {
        let _ = handle.link().del(idx).execute().await;
    }

    // `ip netns add` is a subprocess: it owns the /var/run/netns/<name>
    // bind-mount that the teardown (`ip netns delete`) and the reattach
    // (`ip netns attach`) both key on. Everything else here is
    // netlink/ioctl, except the in-ns `iptables-restore` below.
    run_cmd(HostBin::Ip, &["netns", "add", &netns_name]).await?;

    // veth pair: A in host root (gets the SNAT-slot host octet),
    // B moved into the netns.
    handle
        .link()
        .add(rtnetlink::LinkVeth::new(&veth_host, &veth_ns).build())
        .execute()
        .await
        .map_err(|e| netlink_err("veth add", e.to_string()))?;
    disable_ipv6(&veth_host)?;
    let host_idx = link_index(&handle, &veth_host).await?;
    let ns_idx = link_index(&handle, &veth_ns).await?;

    let ns_path = netns_path(&netns_name);
    let ns_file = std::fs::File::open(&ns_path)
        .map_err(|e| NetError::Io(format!("open netns {ns_path}"), e))?;
    {
        use std::os::unix::io::AsRawFd;
        handle
            .link()
            .set(
                rtnetlink::LinkUnspec::new_with_index(ns_idx)
                    .setns_by_fd(ns_file.as_raw_fd())
                    .build(),
            )
            .execute()
            .await
            .map_err(|e| netlink_err("veth move to netns", e.to_string()))?;
    }
    handle
        .address()
        .add(host_idx, std::net::IpAddr::V4(snat_cidr.host()), 30)
        .execute()
        .await
        .map_err(|e| netlink_err("veth host addr", e.to_string()))?;
    handle
        .link()
        .set(rtnetlink::LinkUnspec::new_with_index(host_idx).up().build())
        .execute()
        .await
        .map_err(|e| netlink_err("veth host up", e.to_string()))?;
    // The host-root connection task ends when its handle drops; abort
    // explicitly so a long-lived runtime doesn't accumulate them.
    drop(handle);
    conn_task.abort();

    // Inside the netns: loopback up, veth-B up + addressed at
    // snat_cidr.guest, TAP created + addressed at bake_cidr.host
    // (the VM's gateway), default route via veth-A peer. The netlink
    // socket AND the tun fd must be created in the target ns.
    let tap = tap_name.to_string();
    // netlink-sys wraps the socket in tokio's AsyncFd at creation, so
    // the thread needs an ENTERED runtime handle — the fd is still
    // created inside the ns (that's thread state); only the reactor
    // registration rides the main runtime.
    let rt = tokio::runtime::Handle::current();
    let (ns_conn, ns_handle) = in_netns(ns_file, move || {
        // Covers lo, the veth already moved in, and the TAP.
        disable_ipv6("all")?;
        create_persistent_tap(&tap)?;
        let _rt = rt.enter();
        rtnetlink::new_connection()
            .map(|(c, h, _)| (c, h))
            .map_err(|e| netlink_err("netns netlink socket", e.to_string()))
    })
    .await?;
    let ns_conn_task = tokio::spawn(ns_conn);
    let ns_setup = async {
        let lo_idx = link_index(&ns_handle, "lo").await?;
        ns_handle
            .link()
            .set(rtnetlink::LinkUnspec::new_with_index(lo_idx).up().build())
            .execute()
            .await
            .map_err(|e| netlink_err("lo up", e.to_string()))?;
        let veth_ns_idx = link_index(&ns_handle, &veth_ns).await?;
        ns_handle
            .address()
            .add(veth_ns_idx, std::net::IpAddr::V4(snat_cidr.guest()), 30)
            .execute()
            .await
            .map_err(|e| netlink_err("veth ns addr", e.to_string()))?;
        ns_handle
            .link()
            .set(
                rtnetlink::LinkUnspec::new_with_index(veth_ns_idx)
                    .up()
                    .build(),
            )
            .execute()
            .await
            .map_err(|e| netlink_err("veth ns up", e.to_string()))?;
        let tap_idx = link_index(&ns_handle, tap_name).await?;
        ns_handle
            .address()
            .add(tap_idx, std::net::IpAddr::V4(bake_cidr.host()), 30)
            .execute()
            .await
            .map_err(|e| netlink_err("tap addr", e.to_string()))?;
        // MAC + up in ONE message. `bake_cidr` comes from the snapshot
        // sidecar, so this reproduces the exact MAC the guest's frozen
        // neighbour entry already points at. See `VmCidr::tap_mac`.
        ns_handle
            .link()
            .set(
                rtnetlink::LinkUnspec::new_with_index(tap_idx)
                    .address(bake_cidr.tap_mac().to_vec())
                    .up()
                    .build(),
            )
            .execute()
            .await
            .map_err(|e| netlink_err("tap mac+up", e.to_string()))?;
        let route = rtnetlink::RouteMessageBuilder::<std::net::Ipv4Addr>::new()
            .destination_prefix(std::net::Ipv4Addr::UNSPECIFIED, 0)
            .gateway(snat_cidr.host())
            .build();
        ns_handle
            .route()
            .add(route)
            .execute()
            .await
            .map_err(|e| netlink_err("default route", e.to_string()))?;
        Ok::<(), NetError>(())
    }
    .await;
    drop(ns_handle);
    ns_conn_task.abort();
    ns_setup?;

    restore_iptables(
        Family::V4,
        &["-w", XTABLES_WAIT_SECS],
        &format!(
            "{}{}",
            netns_nat_script(&veth_ns, snat_cidr.guest()),
            netns_filter_script(tap_name, bake_cidr.guest())
        ),
        Some(&ns_path),
    )
    .await?;

    Ok(NetnsSetup {
        netns_name,
        veth_host,
        veth_ns,
        tap_name: tap_name.to_string(),
        vm_cidr: bake_cidr,
        snat_cidr,
    })
}

/// Reverse `provision_netns`. Best-effort — log + continue on each
/// step's failure so a partially-broken state doesn't strand the
/// snat slot.
#[cfg(target_os = "linux")]
pub async fn teardown_netns(setup: &NetnsSetup, allocator: &parking_lot::Mutex<NetworkAllocator>) {
    // `ip netns delete` cascades: it removes the TAP, veth-B, and the
    // netns's iptables tables in one shot. But netns destruction
    // itself is ASYNCHRONOUS — the kernel defers the actual teardown
    // to the `cleanup_net` workqueue after the last reference drops,
    // so veth-A in host root (and the /30 it holds) can still be
    // visible for a nondeterministic window after `ip netns delete`
    // returns Ok. We can't rely on that cascade before `free()`ing
    // the snat slot below (issue #536 review, finding 1): a
    // concurrent provision could get the freed slot while veth-A
    // still pins it, reopening the exact double-bound-/30 shape of
    // the prod 2026-05-21 incident documented below. So veth-A gets
    // an unconditional, SYNCHRONOUS netlink delete first — a
    // syscall, not a subprocess, so the two-spawn invariant survives.
    if let Err(e) = run_cmd(HostBin::Ip, &["netns", "delete", &setup.netns_name]).await {
        tracing::debug!(netns = %setup.netns_name, error = %e, "netns delete failed");
    }
    match rtnetlink::new_connection() {
        Ok((conn, handle, _)) => {
            let conn_task = tokio::spawn(conn);
            if let Ok(idx) = link_index(&handle, &setup.veth_host).await {
                if let Err(e) = handle.link().del(idx).execute().await {
                    tracing::debug!(veth = %setup.veth_host, error = %e, "veth-A delete failed");
                }
            }
            drop(handle);
            conn_task.abort();
        }
        Err(e) => {
            tracing::debug!(error = %e, "host netlink socket failed; veth-A cleanup skipped");
        }
    }
    allocator.lock().free(setup.snat_cidr);
    // Deliberately do NOT free the bake CIDR (`setup.vm_cidr`).
    // Multiple concurrent warm restores from the same template share
    // the SAME bake_cidr — releasing it here is correct only if WE
    // were the last holder, and we don't track that. The conservative
    // choice is to leak the slot: with a /16 pool (16K /30s) and a
    // bake_cidr per unique template ever seen on this host, the leak
    // is bounded far below pool exhaustion within any realistic host
    // lifetime. Prod 2026-05-21 observed: when one teardown freed
    // slot 1 (a shared bake_cidr), a subsequent cold-create alloc
    // returned slot 1 again and bound a TAP at 10.200.0.5 — same /30
    // as a still-live netns's veth-A — and `ip route` ambiguously
    // dispatched host→VM traffic between the two. The SHELL tab's
    // host→VM dial reached the WRONG VM (no ttyd), got Connection
    // refused, and the dashboard surfaced a `proxy_shell: connect to
    // ttyd: IO error: Connection refused` 503.
}

/// Netlink-leg failures reuse `NetError::Failed` (status `-1`) so every
/// existing caller/teardown arm keeps working — the `cmd` names the leg.
#[cfg(target_os = "linux")]
fn netlink_err(leg: &str, detail: String) -> NetError {
    NetError::Failed {
        cmd: format!("netlink:{leg}"),
        status: -1,
        stderr: detail,
    }
}

/// Resolve an interface index by name on `handle`'s netns.
#[cfg(target_os = "linux")]
async fn link_index(handle: &rtnetlink::Handle, name: &str) -> Result<u32, NetError> {
    use futures_util::stream::TryStreamExt;
    let mut links = handle.link().get().match_name(name.to_string()).execute();
    match links.try_next().await {
        Ok(Some(link)) => Ok(link.header.index),
        Ok(None) => Err(netlink_err("link_index", format!("no link named {name}"))),
        Err(e) => Err(netlink_err("link_index", format!("{name}: {e}"))),
    }
}

/// Create a persistent TAP device named `tap` in the CALLING THREAD's
/// netns (`TUNSETIFF` binds the device to the creator's ns) — the
/// netlink replacement for `ip tuntap add <tap> mode tap`. The fd is
/// closed on return; `TUNSETPERSIST` keeps the device alive for FC to
/// open, and the netns teardown cascade destroys it.
#[cfg(target_os = "linux")]
fn create_persistent_tap(tap: &str) -> Result<(), NetError> {
    use std::os::unix::io::AsRawFd;
    let f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/net/tun")
        .map_err(|e| netlink_err("open /dev/net/tun", e.to_string()))?;
    // SAFETY: zeroed ifreq + a NUL-bounded name copy; both ioctls take
    // the struct/int the kernel ABI specifies.
    unsafe {
        let mut ifr: libc::ifreq = std::mem::zeroed();
        let name = tap.as_bytes();
        if name.len() >= libc::IFNAMSIZ {
            return Err(netlink_err("tap name", format!("{tap} >= IFNAMSIZ")));
        }
        for (i, b) in name.iter().enumerate() {
            ifr.ifr_name[i] = *b as libc::c_char;
        }
        ifr.ifr_ifru.ifru_flags = (libc::IFF_TAP | libc::IFF_NO_PI) as libc::c_short;
        if libc::ioctl(f.as_raw_fd(), libc::TUNSETIFF, &ifr) != 0 {
            return Err(netlink_err(
                "TUNSETIFF",
                std::io::Error::last_os_error().to_string(),
            ));
        }
        if libc::ioctl(f.as_raw_fd(), libc::TUNSETPERSIST, 1) != 0 {
            return Err(netlink_err(
                "TUNSETPERSIST",
                std::io::Error::last_os_error().to_string(),
            ));
        }
    }
    Ok(())
}

/// Run `iptables-restore args…` with `script` on stdin, in the netns at
/// `netns` (a `/var/run/netns/<name>` path) or in the root netns. The
/// child enters the netns itself between fork and exec, as the
/// Firecracker spawn does, so no `ip netns exec` process runs.
#[cfg(target_os = "linux")]
async fn restore_iptables(
    family: Family,
    args: &[&str],
    script: &str,
    netns: Option<&str>,
) -> Result<(), NetError> {
    use tokio::io::AsyncWriteExt;

    let bin = HostBin::Restore(family);
    let cmd = match netns {
        Some(ns) => format!("{} {} (in {ns})", bin.name(), args.join(" ")),
        None => format!("{} {}", bin.name(), args.join(" ")),
    };
    let mut command = host_command(bin);
    command
        .args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    // Held open until `spawn` returns: the child's copy of the fd is
    // valid only while the parent's is.
    let _ns_file = match netns {
        Some(ns) => {
            use std::os::unix::io::AsRawFd;
            let file =
                std::fs::File::open(ns).map_err(|e| NetError::Io(format!("open netns {ns}"), e))?;
            let fd = file.as_raw_fd();
            // SAFETY: the closure runs in the child between fork and exec,
            // where only async-signal-safe calls are allowed; `setns(2)` is
            // one. `fd` stays valid because `file` outlives `spawn`.
            unsafe {
                command.pre_exec(move || {
                    if libc::setns(fd, libc::CLONE_NEWNET) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            Some(file)
        }
        None => None,
    };
    let mut child = command
        .spawn()
        .map_err(|e| NetError::Spawn(cmd.clone(), e))?;
    let mut stdin = child.stdin.take().expect("stdin is piped");
    stdin
        .write_all(script.as_bytes())
        .await
        .map_err(|e| NetError::Spawn(cmd.clone(), e))?;
    drop(stdin);
    let output = child
        .wait_with_output()
        .await
        .map_err(|e| NetError::Spawn(cmd.clone(), e))?;
    if !output.status.success() {
        return Err(NetError::Failed {
            cmd,
            status: output.status.code().unwrap_or(-1),
            stderr: format!(
                "{}\n--- input ---\n{script}",
                String::from_utf8_lossy(&output.stderr)
            ),
        });
    }
    Ok(())
}

/// Run `f` on a new thread that has entered the netns `ns_file` is open
/// on. `setns` changes only the calling thread, so the thread is a
/// throwaway one, never a tokio pool thread. This is for in-process work
/// (procfs writes, the TAP ioctl, a netlink socket); a child process
/// enters a netns with `setns` in `pre_exec` instead, as
/// [`restore_iptables`] and the Firecracker spawn do, which needs no
/// extra thread.
#[cfg(target_os = "linux")]
async fn in_netns<T, F>(ns_file: std::fs::File, f: F) -> Result<T, NetError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, NetError> + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        std::thread::scope(|s| {
            s.spawn(move || {
                use std::os::unix::io::AsRawFd;
                // SAFETY: a valid netns fd; only this thread changes netns.
                if unsafe { libc::setns(ns_file.as_raw_fd(), libc::CLONE_NEWNET) } != 0 {
                    return Err(NetError::Io(
                        "setns".into(),
                        std::io::Error::last_os_error(),
                    ));
                }
                f()
            })
            .join()
            .expect("netns thread panicked")
        })
    })
    .await
    .map_err(|e| netlink_err("netns thread join", e.to_string()))?
}

/// The nat half of the `iptables-restore` input for a fresh per-VM
/// netns: SNAT every packet leaving through the veth from the guest's
/// baked-in address to this netns's unique pool slot, which the egress
/// proxy registry keys on.
pub fn netns_nat_script(veth_ns: &str, snat_guest: Ipv4Addr) -> String {
    format!(
        "*nat\n\
         -A POSTROUTING -o {veth_ns} -j SNAT --to-source {snat_guest}\n\
         COMMIT\n"
    )
}

/// The filter half of the per-VM netns `iptables-restore` input. The
/// netns forwards from the TAP only what the root REDIRECTs deliver to
/// the host's proxy, DNS and gateway listeners, from the guest's own
/// address, and drops the rest. No other agent writes rules in this
/// netns, so this deny holds whatever the root netns holds. Nothing
/// listens in the netns, so its INPUT needs no rule. A restore of this
/// script alone replaces the netns filter table and leaves its nat
/// table as it is.
pub fn netns_filter_script(tap: &str, guest: Ipv4Addr) -> String {
    let mut s = format!(
        "*filter\n\
         -A FORWARD -i {tap} ! -s {guest} -j DROP\n\
         -A FORWARD -i {tap} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n"
    );
    for service in REDIRECTED {
        s.push_str(&format!(
            "-A FORWARD -i {tap} {} -j ACCEPT\n",
            service.guest_match()
        ));
    }
    s.push_str(&format!("-A FORWARD -i {tap} -j DROP\nCOMMIT\n"));
    s
}

/// Bring the netns of a VM that outlived a host-agent restart to the
/// current per-VM policy: the FORWARD filter and no IPv6. The netns may
/// come from an earlier build that installed neither. Both steps are
/// idempotent, and the filter goes in even when the IPv6 step fails.
/// Flows the filter allows keep their conntrack entries.
#[cfg(target_os = "linux")]
pub async fn harden_reattached_netns(setup: &NetnsSetup) -> Result<(), NetError> {
    let ns_path = netns_path(&setup.netns_name);
    let ipv6 = match std::fs::File::open(&ns_path) {
        // Writing `all` also sets every interface that exists in the netns.
        Ok(file) => in_netns(file, || disable_ipv6("all")).await,
        Err(e) => Err(NetError::Io(format!("open netns {ns_path}"), e)),
    };
    let filter = restore_iptables(
        Family::V4,
        &["-w", XTABLES_WAIT_SECS],
        &netns_filter_script(&setup.tap_name, setup.vm_cidr.guest()),
        Some(&ns_path),
    )
    .await;
    filter.and(ipv6)
}

/// ADR 0044 K2: re-create the `/var/run/netns/<name>` NAME for an already-
/// running VM after a host-agent pod restart. The netns *kernel object*
/// survives the pod (the FC process holds it open via its own
/// `/proc/<pid>/ns/net`), but the named bind-mount lived in the dead pod's
/// mount namespace and is gone — so reattach can no longer resolve it by name.
/// `ip netns attach` re-binds the FC's live netns under the name, the network
/// analog of the cgroup escape. Assumes the name is currently absent (caller
/// checks); the veth and the in-netns rules survive with the netns.
#[cfg(target_os = "linux")]
pub async fn reattach_netns_name(netns_name: &str, fc_pid: u32) -> Result<(), NetError> {
    run_cmd(
        HostBin::Ip,
        &["netns", "attach", netns_name, &fc_pid.to_string()],
    )
    .await
}

// Non-Linux stubs: the backend compiles on macOS, where FC networking
// is never called.
#[cfg(not(target_os = "linux"))]
pub async fn teardown_netns(
    _setup: &NetnsSetup,
    _allocator: &parking_lot::Mutex<NetworkAllocator>,
) {
}

#[cfg(not(target_os = "linux"))]
pub async fn reattach_netns_name(_netns_name: &str, _fc_pid: u32) -> Result<(), NetError> {
    Err(NetError::Spawn(
        "reattach_netns_name".into(),
        std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "FC networking is Linux-only",
        ),
    ))
}

#[cfg(not(target_os = "linux"))]
pub async fn harden_reattached_netns(_setup: &NetnsSetup) -> Result<(), NetError> {
    Err(NetError::Spawn(
        "harden_reattached_netns".into(),
        std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "FC networking is Linux-only",
        ),
    ))
}

#[cfg(not(target_os = "linux"))]
pub async fn host_startup(
    _proxy_port: Option<u16>,
    _dns_port: Option<u16>,
    _guest_gateway_port: Option<u16>,
    _guest_otel_port: Option<u16>,
) -> Result<GuestPolicy, NetError> {
    Err(NetError::Spawn(
        "host_startup".into(),
        std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "FC networking is Linux-only",
        ),
    ))
}

#[cfg(not(target_os = "linux"))]
pub async fn reassert_guest_policy(_policy: &mut GuestPolicy) -> Result<Vec<Drift>, NetError> {
    Err(NetError::Spawn(
        "reassert_guest_policy".into(),
        std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "FC networking is Linux-only",
        ),
    ))
}

#[cfg(not(target_os = "linux"))]
pub async fn provision(
    _sandbox_id: SandboxId,
    _allocator: &parking_lot::Mutex<NetworkAllocator>,
) -> Result<NetSetup, NetError> {
    Err(NetError::Spawn(
        "provision".into(),
        std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "FC networking is Linux-only",
        ),
    ))
}

#[cfg(not(target_os = "linux"))]
pub async fn teardown(_setup: &NetSetup, _allocator: &parking_lot::Mutex<NetworkAllocator>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    #[tokio::test]
    async fn sysctl_accepts_preconfigured_read_only_value_without_write() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let file = tempfile::NamedTempFile::new().unwrap();
        let path = file.path().to_str().unwrap();
        std::fs::write(path, b" \t1\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o444)).unwrap();
        if std::fs::OpenOptions::new().write(true).open(path).is_ok() {
            eprintln!("skipped permission assertions: this user can write read-only files");
            return;
        }
        let before = std::fs::metadata(path).unwrap();
        assert_eq!(
            std::fs::write(path, b"1").unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied,
            "this regression test needs a user that cannot write the read-only fixture"
        );

        ensure_sysctl_enabled(path).await.unwrap();

        assert_eq!(std::fs::read(path).unwrap(), b" \t1\n");
        let after = std::fs::metadata(path).unwrap();
        assert_eq!(after.mode(), before.mode());
        assert_eq!(after.len(), before.len());
        assert_eq!(after.modified().unwrap(), before.modified().unwrap());
        assert_eq!(
            (after.ctime(), after.ctime_nsec()),
            (before.ctime(), before.ctime_nsec())
        );
    }

    #[tokio::test]
    async fn sysctl_repairs_disabled_and_malformed_values() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let path = file.path().to_str().unwrap();
        for value in ["0\n", "01\n", "true\n", "", "11\n"] {
            std::fs::write(path, value).unwrap();
            ensure_sysctl_enabled(path).await.unwrap();
            assert_eq!(std::fs::read(path).unwrap(), b"1", "input: {value:?}");
        }
    }

    #[tokio::test]
    async fn sysctl_rejects_read_only_values_that_are_not_exactly_one() {
        use std::os::unix::fs::PermissionsExt;

        for value in ["0\n", "01\n", "true\n", "", "11\n"] {
            let file = tempfile::NamedTempFile::new().unwrap();
            let path = file.path().to_str().unwrap();
            std::fs::write(path, value).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o444)).unwrap();
            if std::fs::OpenOptions::new().write(true).open(path).is_ok() {
                eprintln!("skipped permission assertions: this user can write read-only files");
                return;
            }
            assert!(matches!(
                ensure_sysctl_enabled(path).await,
                Err(NetError::Io(op, e))
                    if op == format!("write {path}")
                        && e.kind() == std::io::ErrorKind::PermissionDenied
            ));
            assert_eq!(std::fs::read_to_string(path).unwrap(), value);
        }
    }

    #[tokio::test]
    async fn sysctl_rejects_missing_and_unreadable_files() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        let path = missing.to_str().unwrap();
        assert!(matches!(
            ensure_sysctl_enabled(path).await,
            Err(NetError::Io(op, e))
                if op == format!("read {path}") && e.kind() == std::io::ErrorKind::NotFound
        ));
        assert!(!missing.exists());

        let file = tempfile::NamedTempFile::new().unwrap();
        let path = file.path().to_str().unwrap();
        std::fs::write(path, b"1\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read(path).is_ok() {
            eprintln!("skipped permission assertions: this user can read unreadable files");
            return;
        }
        assert!(matches!(
            ensure_sysctl_enabled(path).await,
            Err(NetError::Io(op, e))
                if op == format!("read {path}")
                    && e.kind() == std::io::ErrorKind::PermissionDenied
        ));
    }

    fn id() -> SandboxId {
        SandboxId::new()
    }

    /// The packages the host-agent runtime image installs: the words of
    /// the `apt-get install` in its last stage.
    fn runtime_image_packages() -> Vec<&'static str> {
        let dockerfile = include_str!("../../../docker/host-agent.Dockerfile");
        let runtime = dockerfile
            .rsplit_once("\nFROM ")
            .expect("a runtime stage")
            .1;
        let install = runtime
            .split_once("apt-get install")
            .expect("an apt-get install in the runtime stage")
            .1;
        install
            .split("&&")
            .next()
            .unwrap()
            .split_whitespace()
            .filter(|w| !w.starts_with('-') && *w != "\\")
            .collect()
    }

    /// Every program this module runs ships in a package the runtime
    /// image installs.
    #[test]
    fn every_host_program_is_in_the_runtime_image() {
        let packages = runtime_image_packages();
        for bin in HostBin::ALL {
            assert!(
                packages.contains(&bin.package()),
                "`{}` needs package `{}`, which the host-agent image does not install: {packages:?}",
                bin.name(),
                bin.package(),
            );
        }
    }

    /// No code path starts a process except through `host_command`, so
    /// `HostBin` is the whole list of programs this module runs.
    #[test]
    fn processes_start_only_through_host_command() {
        let source = include_str!("net.rs");
        let spawn_sites = source.matches(concat!("Command", "::new(")).count();
        assert_eq!(spawn_sites, 1, "a process spawn outside `host_command`");
    }

    #[test]
    fn vm_cidr_host_and_guest_are_consecutive() {
        let c = VmCidr::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        assert_eq!(c.host(), Ipv4Addr::from_str("10.200.0.1").unwrap());
        assert_eq!(c.guest(), Ipv4Addr::from_str("10.200.0.2").unwrap());
        assert_eq!(c.cidr_str(), "10.200.0.0/30");
    }

    /// The TAP MAC is what a restored guest's frozen neighbour entry
    /// already points at, so it must be a pure function of the gateway
    /// address and nothing else. If this test ever needs relaxing, the
    /// 60s black-hole in `VmCidr::tap_mac`'s doc comment is back.
    #[test]
    fn tap_mac_is_derived_from_the_gateway_address() {
        let c = VmCidr::new(Ipv4Addr::from_str("10.200.0.4").unwrap());
        assert_eq!(c.host(), Ipv4Addr::from_str("10.200.0.5").unwrap());
        assert_eq!(c.tap_mac(), [0x02, 0x00, 10, 200, 0, 5]);

        // Same /30 -> same MAC, every time. This is the whole property:
        // a restore on any host reproduces the captured MAC exactly.
        let again = VmCidr::new(Ipv4Addr::from_str("10.200.0.4").unwrap());
        assert_eq!(c.tap_mac(), again.tap_mac());
    }

    #[test]
    fn tap_mac_is_locally_administered_unicast() {
        for net in ["10.200.0.0", "10.200.0.4", "10.200.255.252"] {
            let mac = VmCidr::new(Ipv4Addr::from_str(net).unwrap()).tap_mac();
            // Bit 1 of octet 0 set = locally administered (no OUI
            // collision with real hardware).
            assert_eq!(mac[0] & 0b10, 0b10, "{net}: not locally administered");
            // Bit 0 clear = unicast. A multicast source MAC is
            // discarded by the peer.
            assert_eq!(mac[0] & 0b01, 0, "{net}: multicast bit set");
        }
    }

    /// Cold-create TAPs share the host root netns, so distinct /30s
    /// must not collide on a MAC there.
    #[test]
    fn tap_mac_is_distinct_per_slot() {
        let mut seen = HashSet::new();
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        for _ in 0..64 {
            let cidr = a.alloc().expect("pool exhausted");
            assert!(
                seen.insert(cidr.tap_mac()),
                "duplicate TAP MAC for {}",
                cidr.cidr_str()
            );
        }
    }

    #[test]
    fn kernel_ip_arg_is_the_static_form() {
        let c = VmCidr::new(Ipv4Addr::from_str("10.200.0.4").unwrap());
        assert_eq!(
            c.kernel_ip_arg(),
            "ip=10.200.0.6::10.200.0.5:255.255.255.252::eth0:off",
        );
    }

    #[test]
    fn allocator_carves_unique_30s_in_order() {
        // ADR 0014 M1.16: slot 0 (10.200.0.0/30) is permanently
        // reserved as the bake CIDR, so the first alloc returns
        // slot 1 (10.200.0.4/30). See `NetworkAllocator::new`.
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        let c0 = a.alloc().unwrap();
        let c1 = a.alloc().unwrap();
        let c2 = a.alloc().unwrap();
        assert_eq!(c0.cidr_str(), "10.200.0.4/30");
        assert_eq!(c1.cidr_str(), "10.200.0.8/30");
        assert_eq!(c2.cidr_str(), "10.200.0.12/30");
        // live_count includes the permanently-reserved bake slot
        // plus the 3 just-allocated slots.
        assert_eq!(a.live_count(), 4);
    }

    #[test]
    fn allocator_recycles_freed_slots() {
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        let c0 = a.alloc().unwrap();
        let _c1 = a.alloc().unwrap();
        a.free(c0);
        let reused = a.alloc().unwrap();
        // First non-bake slot is 10.200.0.4/30; freeing then
        // re-allocating returns it.
        assert_eq!(reused.cidr_str(), "10.200.0.4/30");
    }

    #[test]
    fn reserve_holds_specific_slot_then_rejects_dupes() {
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        let target = VmCidr::new(Ipv4Addr::from_str("10.200.0.8").unwrap());
        a.reserve(target).unwrap();
        // Same slot is now taken.
        assert!(matches!(a.reserve(target), Err(AllocError::SlotTaken)));
        // Subsequent alloc returns the lowest available non-reserved
        // slot. Slot 0 is the bake CIDR (perma-reserved); slot 1
        // (10.200.0.4/30) is free; slot 2 (10.200.0.8/30) is our
        // explicit reservation.
        let c0 = a.alloc().unwrap();
        assert_eq!(c0.cidr_str(), "10.200.0.4/30");
        let c2 = a.alloc().unwrap();
        // 10.200.0.8 is reserved; next alloc should skip past it.
        assert_eq!(c2.cidr_str(), "10.200.0.12/30");
    }

    #[test]
    fn reserve_round_trips_through_free() {
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        // The bake CIDR (slot 0) is permanently reserved and not
        // reservable; use slot 1 instead for the recycle round-trip.
        let target = VmCidr::new(Ipv4Addr::from_str("10.200.0.4").unwrap());
        a.reserve(target).unwrap();
        a.free(target);
        // After free, the slot is reservable again.
        a.reserve(target).unwrap();
    }

    /// ADR 0014 M1.16: the bake CIDR (slot 0, `10.200.0.0/30`)
    /// is permanently reserved by [`NetworkAllocator::new`]. Both
    /// `alloc` and `reserve` must refuse to hand it out — otherwise
    /// a netns SNAT slot collides with the bake's eth0 IP and the
    /// SHELL tab fails.
    #[test]
    fn bake_cidr_slot_0_is_permanently_reserved() {
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        let bake = VmCidr::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        // `reserve(bake)` must fail — slot 0 is already in_use.
        assert!(matches!(a.reserve(bake), Err(AllocError::SlotTaken)));
        // 1000 sequential allocs never produce slot 0.
        for _ in 0..1000 {
            let c = a.alloc().unwrap();
            assert_ne!(
                c.cidr_str(),
                "10.200.0.0/30",
                "alloc must never hand out the bake CIDR"
            );
        }
        // Even after recycling: `free(bake)` is a no-op (slot 0
        // doesn't go onto the free list because it was never
        // alloc()'d in the first place), and a subsequent reserve
        // still fails.
        a.free(bake);
        assert!(matches!(a.reserve(bake), Err(AllocError::SlotTaken)));
    }

    #[test]
    fn reserve_rejects_out_of_pool() {
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        // Different /16 → not in this allocator's pool.
        let foreign = VmCidr::new(Ipv4Addr::from_str("10.201.0.0").unwrap());
        assert!(matches!(a.reserve(foreign), Err(AllocError::OutOfPool)));
        // Misaligned /30 (lowest two bits set) → not a valid network.
        let misaligned = VmCidr::new(Ipv4Addr::from_str("10.200.0.5").unwrap());
        assert!(matches!(a.reserve(misaligned), Err(AllocError::OutOfPool)));
    }

    /// Regression test for prod 2026-05-21 SHELL-tab failure.
    ///
    /// Two warm restores from the same template share one bake_cidr.
    /// The pre-fix `teardown_netns` released the bake_cidr after the
    /// second restore tore down, even though the FIRST restore was
    /// still alive and still claiming that /30 as its netns's TAP.
    /// A subsequent cold-create's `alloc()` then returned that slot
    /// again and bound a TAP on the host at the same /30 — so
    /// `ip route` reported two devices for the same network and
    /// host→VM dials reached the wrong VM.
    ///
    /// The fix: teardown_netns never frees `vm_cidr` (bake_cidr).
    /// This test models the call sequence (reserve, alloc, alloc,
    /// free the second snat only) and asserts the bake slot stays
    /// in_use across the cold alloc that follows.
    #[test]
    fn bake_cidr_stays_reserved_across_concurrent_restore_teardown() {
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        // Pretend the bake's slot is 1 (10.200.0.4/30) — older bakes
        // pre-M1.16 slot-0 fix land here.
        let bake = VmCidr::new(Ipv4Addr::from_str("10.200.0.4").unwrap());

        // Warm restore A: reserve(bake) Ok, alloc snat → slot 2.
        a.reserve(bake).unwrap();
        let snat_a = a.alloc().unwrap();
        assert_eq!(snat_a.cidr_str(), "10.200.0.8/30");

        // Warm restore B (same template): reserve(bake) → SlotTaken
        // (caller in `provision_netns` ignores this), alloc snat →
        // slot 3.
        assert!(matches!(a.reserve(bake), Err(AllocError::SlotTaken)));
        let snat_b = a.alloc().unwrap();
        assert_eq!(snat_b.cidr_str(), "10.200.0.12/30");

        // Restore B tears down: free its snat. The fix is that
        // teardown_netns does NOT also `free(bake)` — so the bake
        // slot stays in_use.
        a.free(snat_b);

        // A cold-create's first alloc after this teardown must NOT
        // hand back the bake slot (which restore A still relies on
        // for its netns's TAP). Pre-fix this returned slot 1
        // (10.200.0.4/30) and the collision broke the SHELL tab.
        let cold = a.alloc().unwrap();
        assert_ne!(
            cold.cidr_str(),
            "10.200.0.4/30",
            "cold-create must not reclaim a bake_cidr still held by a live warm restore",
        );
        // It picks up the recently-freed snat_b slot 3 first (LIFO
        // free-list), which is correct.
        assert_eq!(cold.cidr_str(), "10.200.0.12/30");
    }

    /// Regression test for the `provision_netns` ERROR-PATH variant of
    /// the prod 2026-05-21 SHELL-tab collision (issue #201).
    ///
    /// The teardown path was fixed (test above), but `provision_netns`'s
    /// error arm still freed the shared bake_cidr when it had been the
    /// FIRST reserver — "I reserved first" is not "I am the last holder".
    /// If a sibling same-template restore goes live on that /30 while the
    /// first restore is mid-provision, and the first restore's inner then
    /// fails, the error arm released the slot the sibling is alive on. A
    /// later `alloc()` reclaimed it and re-armed the cross-VM collision.
    ///
    /// The fix: the error arm frees ONLY the snat slot, never the bake
    /// CIDR. This test models the call sequence the handler performs
    /// (restore A reserve(bake)=Ok + alloc snat; restore B
    /// reserve(bake)=SlotTaken + alloc snat, B live; A's inner fails so
    /// A frees only snat_a) and asserts a subsequent `alloc()` never
    /// returns the still-held bake CIDR.
    #[test]
    fn bake_cidr_stays_reserved_when_first_reserver_provision_fails() {
        let mut a = NetworkAllocator::new(Ipv4Addr::from_str("10.200.0.0").unwrap());
        // Bake slot 1 (10.200.0.4/30) — older cold-created bakes record
        // non-zero slots, for which `free()` is NOT a slot-0 no-op, so
        // the bug is reachable.
        let bake = VmCidr::new(Ipv4Addr::from_str("10.200.0.4").unwrap());

        // Warm restore A enters provision_netns: reserve(bake) Ok (A is
        // the first reserver on this host), alloc snat → slot 2.
        a.reserve(bake).unwrap();
        let snat_a = a.alloc().unwrap();
        assert_eq!(snat_a.cidr_str(), "10.200.0.8/30");

        // Warm restore B (same template) enters provision_netns while A
        // is still inside provision_netns_inner: reserve(bake) →
        // SlotTaken, alloc snat → slot 3. B's inner SUCCEEDS — B is now
        // live and depends on the bake slot staying in_use.
        assert!(matches!(a.reserve(bake), Err(AllocError::SlotTaken)));
        let snat_b = a.alloc().unwrap();
        assert_eq!(snat_b.cidr_str(), "10.200.0.12/30");

        // A's provision_netns_inner fails on a transient ip/iptables
        // error. The fixed error arm frees ONLY snat_a, NOT bake — even
        // though A was the first reserver. (Pre-fix this also freed bake,
        // releasing the slot B is alive on.)
        a.free(snat_a);

        // A later alloc() (a cold-create, or another restore's snat)
        // must NOT reclaim the bake slot B still relies on.
        let next = a.alloc().unwrap();
        assert_ne!(
            next.cidr_str(),
            "10.200.0.4/30",
            "error path must not reclaim a bake_cidr still held by a live sibling restore",
        );
        // It picks up the recently-freed snat_a slot 2 (LIFO free-list).
        assert_eq!(next.cidr_str(), "10.200.0.8/30");
    }

    #[test]
    fn tap_name_fits_in_ifnamsiz() {
        let n = tap_name_for(id());
        assert!(n.len() <= 15, "tap name {n} too long for IFNAMSIZ");
        assert!(n.starts_with("tap-engr-"));
    }

    #[test]
    fn netns_and_veth_names_are_well_formed() {
        let sid = id();
        let ns = netns_name_for(sid);
        let (vh, vg) = veth_names_for(sid);
        assert!(ns.starts_with("engr-vm-"));
        // netns path is what `ip netns add` publishes under.
        assert_eq!(
            netns_path_for(sid),
            std::path::PathBuf::from(format!("/var/run/netns/{ns}")),
        );
        // Both veth names must fit IFNAMSIZ-1 (15) so the kernel
        // accepts them; verified empirically when veth-pair create
        // calls return EINVAL on too-long names.
        assert!(vh.len() <= 15, "veth host {vh} too long for IFNAMSIZ");
        assert!(vg.len() <= 15, "veth ns {vg} too long for IFNAMSIZ");
        assert!(vh.starts_with("vh-engr-"));
        assert!(vg.starts_with("vg-engr-"));
        // Same sandbox_id must yield the same six-hex-char suffix on
        // all three names so destroy can derive netns/veth names from
        // sandbox_id alone (mirrors `tap_name_for`'s contract).
        let tap = tap_name_for(sid);
        let tap_suffix = &tap["tap-engr-".len()..];
        let vh_suffix = &vh["vh-engr-".len()..];
        let vg_suffix = &vg["vg-engr-".len()..];
        let ns_suffix = &ns["engr-vm-".len()..];
        assert_eq!(tap_suffix, vh_suffix);
        assert_eq!(tap_suffix, vg_suffix);
        assert_eq!(tap_suffix, ns_suffix);
    }

    /// The rules match guest interfaces by prefix; every name the code
    /// generates for one must carry that prefix, and the netns side of
    /// the veth must not.
    #[test]
    fn generated_names_match_the_guest_interface_patterns() {
        let sid = id();
        let (vh, vg) = veth_names_for(sid);
        assert!(is_guest_iface(&tap_name_for(sid)));
        assert!(is_guest_iface(&vh));
        assert!(!is_guest_iface(&vg));
        assert!(!is_guest_iface(&netns_name_for(sid)));
        for prefix in GUEST_IFACE_PREFIXES {
            let pattern = iface_pattern(prefix);
            assert_eq!(pattern.strip_suffix('+'), Some(prefix));
        }
    }

    #[test]
    fn netns_setup_host_reachable_ip_is_snat_guest() {
        let setup = NetnsSetup {
            netns_name: "engr-vm-abc123".into(),
            veth_host: "vh-engr-abc123".into(),
            veth_ns: "vg-engr-abc123".into(),
            tap_name: "tap-engr-abc123".into(),
            vm_cidr: VmCidr::new(Ipv4Addr::from_str("10.200.0.0").unwrap()),
            snat_cidr: VmCidr::new(Ipv4Addr::from_str("10.200.0.4").unwrap()),
        };
        // Egress proxy registry indexes here; the dashboard SHELL
        // tab dials `ws://<this>:7681/ws`. Every warm VM has the
        // same `vm_cidr.guest()` (10.200.0.2) inside, but a
        // unique `snat_cidr.guest()` on the host-visible side.
        assert_eq!(
            setup.host_reachable_ip(),
            Ipv4Addr::from_str("10.200.0.6").unwrap()
        );
    }

    /// A restore that fails on the rpfilter match names the modules, for
    /// the error text of both backends with the module blocked, and for
    /// an error that names only the line. A failure on another line of
    /// the echoed input does not.
    #[test]
    fn missing_rpfilter_names_the_module() {
        let failed = |stderr: &str| NetError::Failed {
            cmd: "iptables-restore".into(),
            status: 2,
            stderr: stderr.into(),
        };
        let input = "\n--- input ---\n*raw\n:ENGRAM-GUEST-RAW - [0:0]\n\
                     -A ENGRAM-GUEST-RAW -i tap-engr-+ -d 127.0.0.0/8 -j DROP\n\
                     -A ENGRAM-GUEST-RAW -i tap-engr-+ -m rpfilter --invert -j DROP\nCOMMIT\n";
        for error in [
            "iptables-nft-restore v1.8.7 (nf_tables): Couldn't load match \
             `rpfilter':No such file or directory\n\nError occurred at line: 4",
            "iptables-restore v1.8.7 (legacy): Couldn't load match \
             `rpfilter':No such file or directory\n\nError occurred at line: 4",
            "iptables-restore: line 4 failed",
            "Error occurred at line: 4",
        ] {
            let named = name_missing_rpfilter(failed(&format!("{error}{input}")));
            let text = named.to_string();
            assert!(
                text.contains("ipt_rpfilter") && text.contains("nft_compat"),
                "{error}: {text}"
            );
        }
        for error in [
            "iptables-restore: line 3 failed",
            "Error occurred at line: 5",
            "Bad rule",
        ] {
            let other = name_missing_rpfilter(failed(&format!("{error}{input}")));
            assert!(
                !other.to_string().contains("ipt_rpfilter"),
                "{error}: {other}"
            );
        }
    }

    /// The error that stops startup names the family, the table and the
    /// input line, for a deletion, a chain delete, a line of the current
    /// policy and an error that names no line.
    #[test]
    fn a_failed_restore_names_its_input_line() {
        let input = "\n--- input ---\n*nat\n-D POSTROUTING -m comment --comment engram-masq -j MASQUERADE\n\
                     COMMIT\n*filter\n:ENGRAM-GUEST-INPUT - [0:0]\n-A ENGRAM-GUEST-INPUT -i tap-engr-+ -j DROP\n\
                     -X engram-sb-0123456789ab\nCOMMIT\n";
        let at = |n: usize| {
            restore_failure_line(Family::V4, &format!("Error occurred at line: {n}{input}"))
        };
        assert_eq!(
            at(2),
            "IPv4 guest policy restore failed in table nat, input line 2: \
             -D POSTROUTING -m comment --comment engram-masq -j MASQUERADE"
        );
        assert_eq!(
            at(7),
            "IPv4 guest policy restore failed in table filter, input line 7: \
             -X engram-sb-0123456789ab"
        );
        assert_eq!(
            at(6),
            "IPv4 guest policy restore failed in table filter, input line 6: \
             -A ENGRAM-GUEST-INPUT -i tap-engr-+ -j DROP"
        );
        let none = restore_failure_line(Family::V6, &format!("Bad argument `x'{input}"));
        assert_eq!(
            none,
            "IPv6 guest policy restore failed; the error names no input line: Bad argument `x'"
        );
        let named = name_failed_input(
            Family::V4,
            NetError::Failed {
                cmd: "iptables-restore".into(),
                status: 1,
                stderr: format!("iptables-restore: line 2 failed{input}"),
            },
        );
        let text = named.to_string();
        let first = text.find("table nat, input line 2").unwrap();
        assert!(first < text.find("--- input ---").unwrap(), "{text}");
    }

    #[test]
    fn failed_line_reads_both_error_shapes() {
        assert_eq!(failed_line("x\n\nError occurred at line: 12\n"), Some(12));
        assert_eq!(failed_line("iptables-restore: line 7 failed"), Some(7));
        assert_eq!(failed_line("Couldn't load target"), None);
    }

    /// Inside the per-VM netns, the guest may send only what the root
    /// REDIRECTs capture, and only from its own address; the DROP ends
    /// the TAP's FORWARD rules.
    #[test]
    fn netns_forwards_only_redirected_traffic_from_the_guest() {
        let script = format!(
            "{}{}",
            netns_nat_script("vg-engr-abc123", Ipv4Addr::new(10, 200, 0, 6)),
            netns_filter_script("tap-engr-abc123", Ipv4Addr::new(10, 200, 0, 2)),
        );
        assert_eq!(
            script,
            "*nat\n\
             -A POSTROUTING -o vg-engr-abc123 -j SNAT --to-source 10.200.0.6\n\
             COMMIT\n\
             *filter\n\
             -A FORWARD -i tap-engr-abc123 ! -s 10.200.0.2 -j DROP\n\
             -A FORWARD -i tap-engr-abc123 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n\
             -A FORWARD -i tap-engr-abc123 -p tcp --dport 443 -j ACCEPT\n\
             -A FORWARD -i tap-engr-abc123 -p udp --dport 53 -j ACCEPT\n\
             -A FORWARD -i tap-engr-abc123 -p tcp --dport 53 -j ACCEPT\n\
             -A FORWARD -i tap-engr-abc123 -p tcp -d 169.254.169.254 --dport 80 -j ACCEPT\n\
             -A FORWARD -i tap-engr-abc123 -j DROP\n\
             COMMIT\n"
        );
    }

    #[test]
    fn otel_endpoint_port_parses_sdk_shapes_and_fails_closed() {
        assert_eq!(otel_endpoint_port("http://10.200.0.1:4317"), Some(4317));
        assert_eq!(
            otel_endpoint_port("http://10.200.0.1:4318/v1/traces"),
            Some(4318)
        );
        assert_eq!(otel_endpoint_port("10.200.0.1:4317"), Some(4317));
        // No explicit port → the OTLP/gRPC default.
        assert_eq!(otel_endpoint_port("http://10.200.0.1"), Some(4317));
        // Malformed port → None → the caller installs no pinhole.
        assert_eq!(otel_endpoint_port("http://10.200.0.1:port"), None);
        assert_eq!(otel_endpoint_port("http://10.200.0.1:99999"), None);
    }
}
