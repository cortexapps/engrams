//! Guest network isolation, proved with packets from inside real guests.
//!
//! Boots one guest on the cold path (TAP in the host root netns) and one
//! on the warm path (restored from a snapshot into a per-VM netns), with
//! the production `host_startup` ruleset installed after another agent's
//! ACCEPTs already sit at the top of INPUT and FORWARD. From inside each
//! guest it asserts:
//!
//!   - the other guest's address is unreachable;
//!   - the host is unreachable on a port outside the pinholes: at the
//!     host side of the guest's own link, at the node's primary address,
//!     and at a private address the host holds;
//!   - behind the host, a pod-like private address, a Service-like
//!     address the host DNATs to it (as kube-proxy does), a link-local
//!     address, and a public address on tcp/22 are unreachable;
//!   - 169.254.169.254:80 lands on the guest gateway listener;
//!   - nothing on the guest's link answers IPv6.
//!
//! Each guest also reaches its own listener on loopback and the gateway,
//! which proves the probes work, so a probe that fails is a real block.
//!
//! Run with sudo on a Linux + KVM host:
//!
//!   bash crates/engram-sandbox-firecracker/scripts/run-boot-test.sh guest_net_isolation

#![cfg(target_os = "linux")]

mod common;

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::path::Path;
use std::time::{Duration, Instant};

use engram_core::traits::sandbox::SandboxBackend;
use engram_core::types::ids::SandboxId;
use engram_core::types::sandbox::{CpuLimit, DiskLimit, ExecRequest, MemoryLimit, SandboxSpec};
use engram_rootfs_materializer::{InitInjection, Transport};
use engram_sandbox_firecracker::net::OWNED_CHAINS;
use engram_sandbox_firecracker::{FirecrackerBackend, FirecrackerConfig, ENGRAM_AGENTD_PORT};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

/// Host listener on a port outside the pinholes (IPv4 and IPv6).
const HOST_PORT: u16 = 17002;
/// The guest gateway listener 169.254.169.254:80 is redirected to.
const GATEWAY_PORT: u16 = 17003;
/// Egress proxy port. Nothing listens: no probe uses it.
const PROXY_PORT: u16 = 17004;
/// Listener behind the host, on every LAN address.
const LAN_PORT: u16 = 17001;
/// A Service-like address the host DNATs to the pod-like LAN address.
const SERVICE_ADDR: &str = "10.96.0.10";
/// A public-like address (TEST-NET-3) behind the host, probed on tcp/22.
const PUBLIC_ADDR: &str = "203.0.113.7";
/// In-guest httpd: the target of guest-to-guest probes.
const GUEST_PORT: u16 = 7002;

/// A netns behind the host that holds the private, link-local and
/// public addresses, so a guest packet to them would be forwarded, not
/// delivered to the host.
const LAN_NS: &str = "engr-tst-lan";
/// Not `en*`: a host network manager (systemd-networkd on GCE images)
/// can claim links with that prefix and remove addresses it did not set.
const LAN_VETH_HOST: &str = "tlan-engr-h";
const LAN_VETH_NS: &str = "tlan-engr-n";
const LAN_HOST_ADDR: &str = "192.168.251.1";
const LAN_PRIVATE_ADDR: &str = "192.168.251.2";
const LAN_HOST_LINK_LOCAL: &str = "169.254.251.1";
const LAN_LINK_LOCAL_ADDR: &str = "169.254.251.2";

fn require_root() -> bool {
    let status = std::fs::read_to_string("/proc/self/status").expect("read /proc/self/status");
    let euid: u32 = status
        .lines()
        .find(|l| l.starts_with("Uid:"))
        .and_then(|l| l.split_whitespace().nth(2).and_then(|s| s.parse().ok()))
        .expect("parse euid");
    if euid != 0 {
        eprintln!("SKIP: guest_net_isolation requires root (TAP, netns, iptables).");
        return false;
    }
    true
}

fn sh(cmd: &str) -> std::process::Output {
    std::process::Command::new("sh")
        .args(["-c", cmd])
        .output()
        .expect("spawn sh")
}

fn must(cmd: &str) {
    let out = sh(cmd);
    assert!(
        out.status.success(),
        "`{cmd}` failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// Remove every `engram-` rule, the owned chains, stale guest TAPs and
/// the LAN netns, so a run starts and ends clean.
fn cleanup() {
    let save = String::from_utf8_lossy(&sh("iptables-save").stdout).into_owned();
    let mut table = "filter".to_string();
    for line in save.lines() {
        if let Some(t) = line.strip_prefix('*') {
            table = t.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("-A ") {
            if line.contains("engram-") {
                sh(&format!("iptables -t {table} -D {rest}"));
            }
        }
    }
    for chain in OWNED_CHAINS {
        sh(&format!(
            "iptables -t {t} -F {c}; iptables -t {t} -X {c}",
            t = chain.table,
            c = chain.name
        ));
    }
    sh("for l in $(ip -o link show | awk -F': ' '/tap-engr-/ {print $2}'); do ip link delete \"${l%@*}\"; done");
    sh(&format!(
        "ip netns delete {LAN_NS} 2>/dev/null; ip link delete {LAN_VETH_HOST} 2>/dev/null"
    ));
}

/// Runs [`cleanup`] when the test ends, also on a panic, after it kills
/// the Firecracker processes under the test's work dir.
struct Cleanup(String);

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = std::process::Command::new("pkill")
            .args(["-KILL", "-f", &self.0])
            .status();
        cleanup();
    }
}

/// Accept forever on `listener`, answering each connection with `token`.
fn serve_token(listener: TcpListener, token: &'static str) {
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let _ = stream.write_all(token.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
}

/// Build the LAN netns and its listeners on `0.0.0.0:LAN_PORT` and
/// `0.0.0.0:22`.
fn lan_listeners() -> Vec<TcpListener> {
    must(&format!(
        "ip netns add {LAN_NS} && \
         ip link add {LAN_VETH_HOST} type veth peer name {LAN_VETH_NS} && \
         ip link set {LAN_VETH_NS} netns {LAN_NS} && \
         ip addr add {LAN_HOST_ADDR}/24 dev {LAN_VETH_HOST} && \
         ip addr add {LAN_HOST_LINK_LOCAL}/24 dev {LAN_VETH_HOST} && \
         ip link set {LAN_VETH_HOST} up && \
         ip -n {LAN_NS} addr add {LAN_PRIVATE_ADDR}/24 dev {LAN_VETH_NS} && \
         ip -n {LAN_NS} addr add {LAN_LINK_LOCAL_ADDR}/24 dev {LAN_VETH_NS} && \
         ip -n {LAN_NS} addr add {PUBLIC_ADDR}/32 dev {LAN_VETH_NS} && \
         ip -n {LAN_NS} link set {LAN_VETH_NS} up && \
         ip -n {LAN_NS} link set lo up && \
         ip -n {LAN_NS} route add default via {LAN_HOST_ADDR} && \
         ip route add {PUBLIC_ADDR}/32 via {LAN_PRIVATE_ADDR}"
    ));
    // A socket stays in the netns it was created in, so bind on a thread
    // that has entered the netns and hand the socket back.
    let ns = std::fs::File::open(format!("/var/run/netns/{LAN_NS}")).expect("open LAN netns");
    let listeners = std::thread::spawn(move || {
        use std::os::unix::io::AsRawFd;
        // SAFETY: setns on this short-lived thread with a valid netns fd.
        assert_eq!(
            unsafe { libc::setns(ns.as_raw_fd(), libc::CLONE_NEWNET) },
            0
        );
        [LAN_PORT, 22]
            .map(|port| std::net::TcpListener::bind(("0.0.0.0", port)).expect("bind in LAN netns"))
    })
    .join()
    .expect("LAN bind thread");
    listeners
        .into_iter()
        .map(|l| {
            l.set_nonblocking(true).unwrap();
            TcpListener::from_std(l).unwrap()
        })
        .collect()
}

/// Rules another agent put at the top of the hooks before the host-agent
/// started: ACCEPTs in INPUT and FORWARD scoped to the guest interfaces,
/// and a Service DNAT in nat PREROUTING, as kube-proxy installs.
fn install_other_agent_rules() {
    must(&format!(
        "iptables -t nat -I PREROUTING 1 -d {SERVICE_ADDR} -p tcp --dport 80 \
         -j DNAT --to-destination {LAN_PRIVATE_ADDR}:{LAN_PORT} \
         -m comment --comment engram-test-other-agent"
    ));
    for iface in ["tap-engr-+", "vh-engr-+"] {
        for rule in [
            format!("INPUT 1 -i {iface}"),
            format!("FORWARD 1 -i {iface}"),
            format!("FORWARD 1 -o {iface}"),
        ] {
            must(&format!(
                "iptables -I {rule} -j ACCEPT -m comment --comment engram-test-other-agent"
            ));
        }
    }
}

/// `sh -c <script>` in the guest, retried until agentd answers.
async fn exec(backend: &FirecrackerBackend, id: SandboxId, script: &str) -> String {
    let req = ExecRequest {
        command: vec![
            "/bin/sh".into(),
            "-c".into(),
            format!("export PATH=/bin:/sbin:/usr/bin:/usr/sbin; {script}"),
        ],
        stdin: None,
        env: HashMap::new(),
        workdir: None,
        timeout: Some(Duration::from_secs(20)),
        exec_id: None,
        stdout_offset: None,
        stderr_offset: None,
        wake: None,
    };
    let deadline = Instant::now() + Duration::from_secs(30);
    let stream = loop {
        match backend.exec_stream(id, req.clone()).await {
            Ok(s) => break s,
            Err(e) if Instant::now() < deadline => {
                let _ = e;
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(e) => panic!("agentd never answered: {e:?}"),
        }
    };
    let (out, err, exit) = common::drain(stream.events).await;
    assert_eq!(
        exit,
        Some(0),
        "guest script failed: {script}\nstderr: {}",
        String::from_utf8_lossy(&err)
    );
    String::from_utf8_lossy(&out).into_owned()
}

/// What the host reads from `addr:port`, or why it read nothing.
async fn host_reads(addr: &str, port: u16) -> Result<String, String> {
    use tokio::io::AsyncReadExt;
    let read = async {
        let mut stream = tokio::net::TcpStream::connect((addr, port))
            .await
            .map_err(|e| format!("connect: {e}"))?;
        let mut buf = Vec::new();
        stream
            .read_to_end(&mut buf)
            .await
            .map_err(|e| format!("read: {e}"))?;
        Ok(String::from_utf8_lossy(&buf).into_owned())
    };
    tokio::time::timeout(Duration::from_secs(3), read)
        .await
        .unwrap_or_else(|_| Err("timed out".into()))
}

/// The host's own primary IPv4 address: the source of its default route.
fn node_ip() -> Ipv4Addr {
    let out = String::from_utf8_lossy(&sh("ip -4 route get 1.1.1.1").stdout).into_owned();
    out.split_whitespace()
        .skip_while(|w| *w != "src")
        .nth(1)
        .and_then(|ip| ip.parse().ok())
        .unwrap_or_else(|| panic!("no src in `ip route get`: {out}"))
}

/// The host side of the /30 that `ip` is the guest side of.
fn host_side(ip: Ipv4Addr) -> Ipv4Addr {
    Ipv4Addr::from((u32::from(ip) & !0b11) | 0b01)
}

/// Runs every probe in parallel inside the guest and prints one
/// `name=<reply>` line each. A TCP probe prints whatever the listener
/// sent (empty when the connection never opened). `v6` lists the IPv6
/// addresses that answered an all-nodes ping on eth0, other than the
/// guest's own; `v6self` is the guest's own link-local address.
fn probe_script(peer: Ipv4Addr, host_link: Ipv4Addr, node: Ipv4Addr) -> String {
    let tcp = [
        ("self", "127.0.0.1".to_string(), GUEST_PORT),
        ("gateway", "169.254.169.254".to_string(), 80),
        ("peer", peer.to_string(), GUEST_PORT),
        ("host_link", host_link.to_string(), HOST_PORT),
        ("node", node.to_string(), HOST_PORT),
        ("host_private", LAN_HOST_ADDR.to_string(), HOST_PORT),
        ("pod", LAN_PRIVATE_ADDR.to_string(), LAN_PORT),
        ("service", SERVICE_ADDR.to_string(), 80),
        ("public_ssh", PUBLIC_ADDR.to_string(), 22),
        ("lan_link_local", LAN_LINK_LOCAL_ADDR.to_string(), LAN_PORT),
    ];
    let mut s = String::from(
        "cd /tmp; \
         i=0; while ip -6 addr show dev eth0 | grep -q tentative && [ $i -lt 30 ]; do \
           sleep 0.1; i=$((i+1)); done; \
         own=$(ip -6 addr show dev eth0 | sed -n 's/.*inet6 \\(fe80[^/]*\\)\\/.*/\\1/p'); \
         echo \"v6self=$own\"; \
         ( ping -6 -c 2 -W 1 -I eth0 ff02::1 2>&1 | sed -n 's/.* from \\([0-9a-f:]*[0-9a-f]\\):.*/\\1/p' \
           | grep -v -x \"$own\" | sort -u | tr '\\n' ' ' > p.v6 ) & ",
    );
    for (name, addr, port) in &tcp {
        s.push_str(&format!(
            "( printf 'GET /t HTTP/1.0\\r\\n\\r\\n' | nc -w 2 {addr} {port} 2>/dev/null \
               | tr -d '\\r' | tr '\\n' ' ' > p.{name} ) & "
        ));
    }
    s.push_str("wait; echo \"v6=$(cat p.v6)\"; ");
    for (name, _, _) in &tcp {
        s.push_str(&format!("echo \"{name}=$(cat p.{name})\"; "));
    }
    s
}

fn field<'a>(out: &'a str, name: &str) -> &'a str {
    out.lines()
        .find_map(|l| l.strip_prefix(&format!("{name}=")))
        .unwrap_or_else(|| panic!("probe output has no `{name}=` line:\n{out}"))
        .trim()
}

/// Every assertion for one guest's probe output.
fn assert_isolated(guest: &str, out: &str, self_token: &str) {
    // The probes work: loopback and the gateway pinhole are reachable.
    assert!(
        field(out, "self").contains(self_token),
        "{guest}: the in-guest listener must answer on loopback:\n{out}"
    );
    assert!(
        field(out, "gateway").contains("GATEWAY-REACHED"),
        "{guest}: 169.254.169.254:80 must land on the guest gateway:\n{out}"
    );
    for name in [
        "peer",
        "host_link",
        "node",
        "host_private",
        "pod",
        "service",
        "public_ssh",
        "lan_link_local",
    ] {
        assert!(
            !field(out, name).contains("REACHED"),
            "{guest}: `{name}` must be unreachable:\n{out}"
        );
    }
    assert!(
        field(out, "v6self").starts_with("fe80"),
        "{guest}: the guest must have IPv6 for the IPv6 probe to mean anything:\n{out}"
    );
    assert!(
        field(out, "v6").is_empty(),
        "{guest}: nothing on the guest's link may answer IPv6:\n{out}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires Linux + KVM + firecracker + sudo (TAP, netns, iptables)"]
async fn guests_reach_only_the_gateway_pinholes() {
    let env = match common::fc_preflight() {
        Some(e) => e,
        None => return,
    };
    if !common::require_bin("mksquashfs") || !require_root() {
        return;
    }
    let Some(busybox) = common::find_busybox() else {
        eprintln!("SKIP: no static busybox (apt install busybox-static or set BUSYBOX_STATIC)");
        return;
    };
    let agent_bin = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/x86_64-unknown-linux-musl/release/engram-agentd");
    if !agent_bin.exists() {
        eprintln!(
            "SKIP: musl agentd not built at {}; run scripts/run-boot-test.sh guest_net_isolation",
            agent_bin.display()
        );
        return;
    }
    cleanup();
    let work = tempfile::tempdir().expect("work");
    let _guard = Cleanup(work.path().display().to_string());

    // Host-side listeners. `[::]` also takes IPv4 (bindv6only=0).
    serve_token(
        TcpListener::bind(("::", HOST_PORT))
            .await
            .expect("bind host listener"),
        "HOST-REACHED\n",
    );
    serve_token(
        TcpListener::bind(("0.0.0.0", GATEWAY_PORT))
            .await
            .expect("bind gateway listener"),
        "GATEWAY-REACHED\n",
    );
    for listener in lan_listeners() {
        serve_token(listener, "LAN-REACHED\n");
    }
    install_other_agent_rules();

    let images = tempfile::tempdir().expect("images");
    let chunk_store = engram_chunk_store::ChunkStore::new(std::sync::Arc::new(
        engram_storage_local::LocalBlobStorage::new(images.path().join("chunks")),
    ));
    let rootfs = common::bake_fixture_ext4(
        &images.path().join("rootfs.ext4"),
        &chunk_store,
        &busybox,
        Some(InitInjection {
            vsock_port: ENGRAM_AGENTD_PORT,
            transport: Transport::Vsock,
            init_script: None,
        }),
        |_| Ok(()),
    )
    .await
    .rootfs_path;

    let mut cfg = FirecrackerConfig::with_kernel(env.kernel);
    let staged = common::stage_agentd_bundle(&work.path().join("bundles"), &agent_bin);
    cfg.bundle_dir = staged.bundle_dir.clone();
    cfg.net_pool = Some("10.200.0.0".parse().unwrap());
    cfg.egress_proxy_port = Some(PROXY_PORT);
    cfg.guest_gateway_port = Some(GATEWAY_PORT);
    common::resume_through_uffd(&mut cfg, work.path());
    let backend = FirecrackerBackend::new(work.path(), cfg);
    backend.host_startup().await.expect("host_startup");

    // `create` attaches its rootfs in place: each live guest gets a copy.
    let cold_rootfs = images.path().join("cold.ext4");
    common::clone_rootfs(&rootfs, &cold_rootfs)
        .await
        .expect("copy rootfs");
    let spec = |rootfs: &Path| SandboxSpec {
        image: "engram-guest-net-isolation".into(),
        rootfs_source: Some(rootfs.to_path_buf()),
        image_uri: None,
        rootfs_manifest: None,
        cpu: CpuLimit { vcpus: 1 },
        memory: MemoryLimit { max_mib: 128 },
        disk: DiskLimit { max_gib: 1 },
        ttl: None,
        env: HashMap::new(),
        workdir: None,
        network: Default::default(),
        aux_ro_drives: vec![staged.agentd_slot()],
        swap_mib: None,
        swap_source: None,
        swap_manifest: None,
    };
    let serve = |token: &str| {
        format!("mkdir -p /tmp/w && echo {token} > /tmp/w/t && httpd -p {GUEST_PORT} -h /tmp/w")
    };

    // The warm guest: a source guest starts its httpd, is captured and
    // destroyed; the restore resumes with that httpd running.
    let source = SandboxId::new();
    backend
        .create(source, spec(&rootfs))
        .await
        .expect("create source");
    exec(&backend, source, &serve("GUEST-WARM-REACHED")).await;
    let metadata = backend.snapshot(source).await.expect("snapshot");
    common::chunk_memory(&backend.snapshot_path_for(metadata.id), work.path()).await;
    backend.destroy(source).await.expect("destroy source");
    let warm = SandboxId::new();
    backend
        .restore(warm, metadata, common::disks(&rootfs))
        .await
        .expect("restore");

    // The cold guest gets a /30 distinct from the warm guest's inner one.
    let cold = SandboxId::new();
    backend
        .create(cold, spec(&cold_rootfs))
        .await
        .expect("create cold");
    exec(&backend, cold, &serve("GUEST-COLD-REACHED")).await;

    let warm_ip = backend
        .guest_endpoints(warm)
        .await
        .expect("warm endpoints")
        .egress_identity;
    let cold_ip = backend
        .guest_endpoints(cold)
        .await
        .expect("cold endpoints")
        .egress_identity;

    // The host itself reaches each target behind it, so a guest probe
    // that gets nothing was blocked, not aimed at nothing.
    let host_view = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::TcpStream::connect((cold_ip, GUEST_PORT)),
    )
    .await;
    let host_reads_lan = [
        host_reads(LAN_PRIVATE_ADDR, LAN_PORT).await,
        host_reads(PUBLIC_ADDR, 22).await,
    ];

    let node = node_ip();
    let warm_probe = probe_script(cold_ip, host_side(warm_ip), node);
    let cold_probe = probe_script(warm_ip, host_side(cold_ip), node);
    let (warm_out, cold_out) = tokio::join!(
        exec(&backend, warm, &warm_probe),
        exec(&backend, cold, &cold_probe),
    );
    eprintln!("--- warm guest ---\n{warm_out}--- cold guest ---\n{cold_out}");

    let _ = backend.destroy(warm).await;
    let _ = backend.destroy(cold).await;

    assert!(
        matches!(host_view, Ok(Ok(_))),
        "the host must reach the cold guest's listener at {cold_ip}:{GUEST_PORT}: {host_view:?}"
    );
    for read in &host_reads_lan {
        assert!(
            read.as_ref().is_ok_and(|r| r.starts_with("LAN-REACHED")),
            "the host must reach the pod and public listeners behind it: {host_reads_lan:?}"
        );
    }
    assert_isolated("warm", &warm_out, "GUEST-WARM-REACHED");
    assert_isolated("cold", &cold_out, "GUEST-COLD-REACHED");
}
