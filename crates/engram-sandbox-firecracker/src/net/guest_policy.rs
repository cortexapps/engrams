//! The host-wide guest network policy: the iptables chains the host-agent
//! owns, the rules in them, and the `iptables-restore` input that
//! installs them with one transaction per table.

use std::collections::BTreeMap;

use super::{iface_pattern, DEFAULT_DNS_PORT, GUEST_IFACE_PREFIXES};

/// A host listener a redirected guest service goes to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Listener {
    Proxy,
    Dns,
    Gateway,
}

/// A guest service the host takes by REDIRECT to one of its listeners.
#[derive(Clone, Copy, Debug)]
pub(super) struct Redirected {
    pub proto: &'static str,
    pub dst: Option<&'static str>,
    pub dport: u16,
    pub listener: Listener,
}

impl Redirected {
    /// The match on the packet as the guest sent it.
    pub(super) fn guest_match(&self) -> String {
        match self.dst {
            Some(dst) => format!("-p {} -d {dst} --dport {}", self.proto, self.dport),
            None => format!("-p {} --dport {}", self.proto, self.dport),
        }
    }
}

/// Everything a guest may open a connection to: tcp/443 to the egress
/// proxy, DNS on either transport to the filtering DNS, and the metadata
/// address to the guest gateway. The root netns REDIRECTs these and the
/// per-VM netns forwards only these.
pub(super) const REDIRECTED: [Redirected; 4] = [
    Redirected {
        proto: "tcp",
        dst: None,
        dport: 443,
        listener: Listener::Proxy,
    },
    Redirected {
        proto: "udp",
        dst: None,
        dport: 53,
        listener: Listener::Dns,
    },
    Redirected {
        proto: "tcp",
        dst: None,
        dport: 53,
        listener: Listener::Dns,
    },
    Redirected {
        proto: "tcp",
        dst: Some("169.254.169.254"),
        dport: 80,
        listener: Listener::Gateway,
    },
];

/// The host ports the guest policy sends guest traffic to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuestPorts {
    /// The egress proxy. Production always sets it; with `None` (tests
    /// only) no service is redirected, and guests reach no listener.
    pub proxy: Option<u16>,
    /// The filtering DNS.
    pub dns: u16,
    /// The guest gateway, for the metadata address.
    pub gateway: Option<u16>,
    /// The OTLP collector a guest dials at its own gateway address.
    pub otel: Option<u16>,
}

impl GuestPorts {
    pub fn new(
        proxy: Option<u16>,
        dns: Option<u16>,
        gateway: Option<u16>,
        otel: Option<u16>,
    ) -> Self {
        Self {
            proxy,
            dns: dns.unwrap_or(DEFAULT_DNS_PORT),
            gateway,
            otel,
        }
    }

    /// Each redirected service that has a listener, with its port.
    pub(super) fn redirects(&self) -> Vec<(Redirected, u16)> {
        let Some(proxy) = self.proxy else {
            return Vec::new();
        };
        REDIRECTED
            .iter()
            .filter_map(|r| {
                let port = match r.listener {
                    Listener::Proxy => Some(proxy),
                    Listener::Dns => Some(self.dns),
                    Listener::Gateway => self.gateway,
                };
                port.map(|p| (*r, p))
            })
            .collect()
    }
}

/// The address family of a ruleset: `iptables` or `ip6tables`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Family {
    V4,
    V6,
}

/// A chain the host-agent owns, jumped to from position 1 of `hook`.
#[derive(Debug, PartialEq, Eq)]
pub struct OwnedChain {
    pub family: Family,
    pub table: &'static str,
    pub hook: &'static str,
    pub name: &'static str,
}

/// Drops, before connection tracking and NAT, a guest packet to a
/// loopback, broadcast or multicast address, and a packet whose source
/// address does not route back out the interface it came in on: a guest
/// cannot use another guest's address, or any address it does not own.
pub const GUEST_RAW_CHAIN: OwnedChain = OwnedChain {
    family: Family::V4,
    table: "raw",
    hook: "PREROUTING",
    name: "ENGRAM-GUEST-RAW",
};

/// The REDIRECTs of the guest services to the host listeners.
pub const GUEST_NAT_CHAIN: OwnedChain = OwnedChain {
    family: Family::V4,
    table: "nat",
    hook: "PREROUTING",
    name: "ENGRAM-GUEST-NAT",
};

/// The verdict on a guest packet to the host itself, in mangle INPUT.
/// Every packet passes mangle before filter, so an ACCEPT that another
/// component puts in filter INPUT (a node firewall, a DNS cache) never
/// sees a packet this chain drops. It lets through replies to flows
/// the host opened, connections the guest NAT chain REDIRECTed to a
/// listener, and the OTLP export to the guest's own gateway address.
pub const GUEST_LOCAL_CHAIN: OwnedChain = OwnedChain {
    family: Family::V4,
    table: "mangle",
    hook: "INPUT",
    name: "ENGRAM-GUEST-LOCAL",
};

/// The verdict on a forwarded packet from or to a guest, in mangle
/// FORWARD: drop. Guest traffic reaches the host listeners by REDIRECT,
/// which delivers it locally, and nothing legitimate is forwarded to a
/// guest. A FORWARD ACCEPT that kube-proxy or a CNI puts in filter
/// never sees these packets.
pub const GUEST_TRANSIT_CHAIN: OwnedChain = OwnedChain {
    family: Family::V4,
    table: "mangle",
    hook: "FORWARD",
    name: "ENGRAM-GUEST-TRANSIT",
};

/// The same admits as [`GUEST_LOCAL_CHAIN`], as ACCEPTs in filter INPUT,
/// so that a node whose INPUT policy is DROP still delivers them.
pub const GUEST_INPUT_CHAIN: OwnedChain = OwnedChain {
    family: Family::V4,
    table: "filter",
    hook: "INPUT",
    name: "ENGRAM-GUEST-INPUT",
};

/// The same drops as [`GUEST_TRANSIT_CHAIN`], in filter FORWARD.
pub const GUEST_FORWARD_CHAIN: OwnedChain = OwnedChain {
    family: Family::V4,
    table: "filter",
    hook: "FORWARD",
    name: "ENGRAM-GUEST-FORWARD",
};

/// Drops every IPv6 packet from a guest. Guest interfaces have IPv6
/// disabled, which already drops these; this is the second layer, for
/// an interface whose `disable_ipv6` something resets. raw runs before
/// every other table, so it covers both INPUT and FORWARD.
pub const GUEST_RAW6_CHAIN: OwnedChain = OwnedChain {
    family: Family::V6,
    table: "raw",
    hook: "PREROUTING",
    name: "ENGRAM-GUEST-RAW",
};

/// Drops every IPv6 packet forwarded to a guest.
pub const GUEST_TRANSIT6_CHAIN: OwnedChain = OwnedChain {
    family: Family::V6,
    table: "mangle",
    hook: "FORWARD",
    name: "ENGRAM-GUEST-TRANSIT",
};

/// The owned chains, grouped by family and table in the order the
/// restores apply the tables.
pub const OWNED_CHAINS: [&OwnedChain; 8] = [
    &GUEST_RAW_CHAIN,
    &GUEST_NAT_CHAIN,
    &GUEST_LOCAL_CHAIN,
    &GUEST_TRANSIT_CHAIN,
    &GUEST_INPUT_CHAIN,
    &GUEST_FORWARD_CHAIN,
    &GUEST_RAW6_CHAIN,
    &GUEST_TRANSIT6_CHAIN,
];

/// The literal behind [`OWNED_PREFIX`], for `concat!`.
macro_rules! owned_prefix {
    () => {
        "engram-"
    };
}

/// The prefix of every netfilter name the host-agent writes: each rule
/// comment it writes outside its own chains (`engram-…`) and, in capitals,
/// each chain (`ENGRAM-…`). Every build has named its rules this way, so a
/// rule or chain named so is the host-agent's, and the install deletes
/// each one the current policy does not define.
pub const OWNED_PREFIX: &str = owned_prefix!();

/// [`OWNED_PREFIX`] in capitals: the prefix of the chains.
const OWNED_CHAIN_PREFIX: &str = "ENGRAM-";

/// Comment on each hook-to-chain jump.
const GUEST_JUMP_COMMENT: &str = concat!(owned_prefix!(), "guest-isolation");

/// True when `name` is `prefix` followed by one or more ASCII letters,
/// digits and hyphens: the shape of every comment the host-agent writes
/// on a rule outside its own chains, and of every chain it creates.
fn owned_word(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix).is_some_and(|rest| {
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

/// True for a rule comment the host-agent writes. Other components'
/// comments never match: kube-proxy's always hold `/` (namespace/service),
/// even for a namespace named with the prefix, and the NodeLocal DNS and
/// cloud metadata comments hold spaces or `:`.
pub fn is_owned_comment(comment: &str) -> bool {
    owned_word(comment, OWNED_PREFIX)
}

/// True for a chain the host-agent creates: the prefix in capitals (the
/// current chains) or in lower case (the per-VM chains of the first
/// build). Other components' chains start with their own names (`KUBE-`,
/// `DOCKER`, `cali-`, `CILIUM_`).
pub fn is_owned_chain(name: &str) -> bool {
    owned_word(name, OWNED_CHAIN_PREFIX) || owned_word(name, OWNED_PREFIX)
}

/// What a guest may deliver to the host, as matches for one interface
/// pattern: replies to flows the host opened (the shell tunnel to the
/// in-guest ttyd), a connection the NAT chain REDIRECTed to a listener
/// from the guest service it was sent to, and the OTLP export to the
/// guest's own gateway address. A dial straight to a listener port, at
/// any host address, matches none of these.
fn admits(ports: &GuestPorts) -> Vec<String> {
    let mut out = vec!["-m conntrack --ctstate RELATED,ESTABLISHED".to_string()];
    for (r, port) in ports.redirects() {
        let orig_dst = r
            .dst
            .map(|d| format!(" --ctorigdst {d}"))
            .unwrap_or_default();
        out.push(format!(
            "-p {} --dport {port} -m conntrack --ctstate DNAT{orig_dst} --ctorigdstport {}",
            r.proto, r.dport
        ));
    }
    if let Some(port) = ports.otel {
        out.push(format!(
            "-p tcp --dport {port} -m addrtype --dst-type LOCAL --limit-iface-in"
        ));
    }
    out
}

/// The rules of the owned guest chains, as `(chain, rule)` pairs in
/// order. The chains hold the whole guest policy; the hooks hold only a
/// jump. Every rule matches the interface a guest packet arrives on or
/// leaves by, never a source address, which the guest chooses.
///
/// The OTLP admit: the guest dials its gateway on `ports.otel`, and the
/// otelcol sidecar binds 0.0.0.0 under hostNetwork. Forged spans from a
/// guest are an accepted risk, handled collector-side.
pub fn guest_chain_rules(ports: &GuestPorts) -> Vec<(&'static OwnedChain, String)> {
    let ifaces: Vec<String> = GUEST_IFACE_PREFIXES
        .iter()
        .map(|p| iface_pattern(p))
        .collect();
    let admits = admits(ports);
    let mut out = Vec::new();
    for iface in &ifaces {
        for drop in [
            "-d 127.0.0.0/8",
            "-m addrtype --dst-type BROADCAST",
            "-m addrtype --dst-type MULTICAST",
            "-m rpfilter --invert",
        ] {
            out.push((&GUEST_RAW_CHAIN, format!("-i {iface} {drop} -j DROP")));
        }
    }
    for iface in &ifaces {
        for (r, port) in ports.redirects() {
            out.push((
                &GUEST_NAT_CHAIN,
                format!(
                    "-i {iface} {} -j REDIRECT --to-ports {port}",
                    r.guest_match()
                ),
            ));
        }
    }
    for (chain, verdict) in [
        (&GUEST_LOCAL_CHAIN, "RETURN"),
        (&GUEST_INPUT_CHAIN, "ACCEPT"),
    ] {
        for iface in &ifaces {
            for admit in &admits {
                out.push((chain, format!("-i {iface} {admit} -j {verdict}")));
            }
            out.push((chain, format!("-i {iface} -j DROP")));
        }
    }
    for chain in [&GUEST_TRANSIT_CHAIN, &GUEST_FORWARD_CHAIN] {
        for dir in ["-i", "-o"] {
            for iface in &ifaces {
                out.push((chain, format!("{dir} {iface} -j DROP")));
            }
        }
    }
    for iface in &ifaces {
        out.push((&GUEST_RAW6_CHAIN, format!("-i {iface} -j DROP")));
    }
    for iface in &ifaces {
        out.push((&GUEST_TRANSIT6_CHAIN, format!("-o {iface} -j DROP")));
    }
    out
}

/// The `-A` lines of an `iptables-save` output, by table, in order.
pub fn parse_save(save: &str) -> BTreeMap<String, Vec<String>> {
    let mut tables: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut table = String::new();
    for line in save.lines() {
        if let Some(t) = line.strip_prefix('*') {
            table = t.trim().to_string();
            tables.entry(table.clone()).or_default();
        } else if line.starts_with("-A ") {
            tables
                .entry(table.clone())
                .or_default()
                .push(line.to_string());
        }
    }
    tables
}

/// The chain an `-A` line appends to.
fn chain_of(line: &str) -> Option<&str> {
    line.split_whitespace().nth(1)
}

/// True when `line` (an `iptables-save` `-A` line) jumps from the hook of
/// `chain` to `chain`.
pub fn is_jump_to(line: &str, chain: &OwnedChain) -> bool {
    let words: Vec<&str> = line.split_whitespace().collect();
    words.first() == Some(&"-A")
        && words.get(1) == Some(&chain.hook)
        && words.windows(2).any(|w| w == ["-j", chain.name])
}

/// The words of an `iptables-save` rule line. A double-quoted argument
/// (a comment or a log prefix with spaces) is one word, without its
/// quotes; `\"` inside it is a quote.
fn words(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    let (mut quoted, mut in_word) = (false, false);
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' if quoted => word.extend(chars.next()),
            '"' => {
                quoted = !quoted;
                in_word = true;
            }
            c if c.is_whitespace() && !quoted => {
                if in_word {
                    out.push(std::mem::take(&mut word));
                }
                in_word = false;
            }
            c => {
                word.push(c);
                in_word = true;
            }
        }
    }
    if in_word {
        out.push(word);
    }
    out
}

/// The argument of the `-m comment --comment` match of a rule line. Text
/// inside another option's quoted argument is never read as a comment.
fn comment_of(words: &[String]) -> Option<&str> {
    words
        .windows(4)
        .find(|w| w[0] == "-m" && w[1] == "comment" && w[2] == "--comment")
        .map(|w| w[3].as_str())
}

/// The target of a rule line: `-j` (jump) or `-g` (goto).
fn target_of(words: &[String]) -> Option<&str> {
    words
        .windows(2)
        .find(|w| w[0] == "-j" || w[0] == "-g")
        .map(|w| w[1].as_str())
}

/// The chains declared in an `iptables-save` output, by table.
fn saved_chains(save: &str) -> BTreeMap<String, Vec<String>> {
    let mut tables: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut table = String::new();
    for line in save.lines() {
        if let Some(t) = line.strip_prefix('*') {
            table = t.trim().to_string();
        } else if let Some(decl) = line.strip_prefix(':') {
            if let Some(name) = decl.split_whitespace().next() {
                tables
                    .entry(table.clone())
                    .or_default()
                    .push(name.to_string());
            }
        }
    }
    tables
}

/// What the install deletes from one table: owned rules outside the
/// owned chains, and owned chains the current policy does not define.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Sweep {
    /// `-A` lines, as `iptables-save` printed them.
    pub rules: Vec<String>,
    pub chains: Vec<String>,
}

/// Select, from the `family` ruleset `save`, every rule and chain the
/// host-agent owns that the current policy does not define:
/// - a rule in a chain the host-agent does not own whose comment has the
///   owned prefix, or which jumps to an owned chain (this includes the
///   current jumps, which the install puts back at position 1);
/// - an owned chain that is not one of the current owned chains. Its
///   rules go with it.
///
/// The rules inside the current owned chains are not selected: the
/// install replaces them wholesale.
pub fn sweep(family: Family, save: &str) -> BTreeMap<String, Sweep> {
    select(family, &parse_save(save), &saved_chains(save))
}

/// [`sweep`] over a ruleset already parsed into rule lines and chain
/// declarations by table.
fn select(
    family: Family,
    rules: &BTreeMap<String, Vec<String>>,
    chains: &BTreeMap<String, Vec<String>>,
) -> BTreeMap<String, Sweep> {
    let current = |table: &str, name: &str| {
        OWNED_CHAINS
            .iter()
            .any(|c| c.family == family && c.table == table && c.name == name)
    };
    let mut out: BTreeMap<String, Sweep> = BTreeMap::new();
    for (table, lines) in rules {
        for line in lines {
            let words = words(line);
            let Some(chain) = words.get(1) else {
                continue;
            };
            let owned = comment_of(&words).is_some_and(is_owned_comment)
                || target_of(&words).is_some_and(is_owned_chain);
            if !is_owned_chain(chain) && owned {
                out.entry(table.clone())
                    .or_default()
                    .rules
                    .push(line.clone());
            }
        }
    }
    for (table, names) in chains {
        for chain in names {
            if is_owned_chain(chain) && !current(table, chain) {
                out.entry(table.clone())
                    .or_default()
                    .chains
                    .push(chain.clone());
            }
        }
    }
    out
}

/// The tables in the order the restore applies them.
const TABLE_ORDER: [&str; 5] = ["raw", "nat", "mangle", "filter", "security"];

/// The `iptables-restore --noflush` (or `ip6tables-restore`) input that
/// installs the `family` part of `rules` over the live ruleset `save`
/// (the `iptables-save` output of that family). For each table: each
/// owned chain is declared, which flushes it, then refilled; everything
/// [`sweep`] selects is deleted; then one jump goes in at position 1 of
/// each hook. Each table commits as one transaction, so a guest packet
/// never sees a half-built chain, a hook without its jump, or a rule of
/// an earlier build next to the current ones. `skip` names swept rules
/// (their `-A` lines) and chains the restore leaves in place.
pub fn restore_script(
    family: Family,
    rules: &[(&'static OwnedChain, String)],
    save: &str,
    skip: &[String],
) -> String {
    let mut swept = sweep(family, save);
    let owned: Vec<&OwnedChain> = OWNED_CHAINS
        .iter()
        .copied()
        .filter(|c| c.family == family)
        .collect();
    let mut tables: Vec<String> = TABLE_ORDER
        .iter()
        .filter(|t| owned.iter().any(|c| c.table == **t) || swept.contains_key(**t))
        .map(|t| t.to_string())
        .collect();
    tables.extend(
        swept
            .keys()
            .filter(|t| !TABLE_ORDER.contains(&t.as_str()))
            .cloned(),
    );
    let mut script = String::new();
    for table in tables {
        let chains: Vec<&OwnedChain> = owned.iter().copied().filter(|c| c.table == table).collect();
        let stale = swept.remove(&table).unwrap_or_default();
        script.push_str(&format!("*{table}\n"));
        for chain in &chains {
            script.push_str(&format!(":{} - [0:0]\n", chain.name));
        }
        for (chain, rule) in rules
            .iter()
            .filter(|(c, _)| c.family == family && c.table == table)
        {
            script.push_str(&format!("-A {} {rule}\n", chain.name));
        }
        for line in stale.rules.iter().filter(|l| !skip.contains(l)) {
            script.push_str(&line.replacen("-A ", "-D ", 1));
            script.push('\n');
        }
        // Every flush before any delete: a retired chain may jump to
        // another retired chain.
        let stale_chains: Vec<&String> =
            stale.chains.iter().filter(|c| !skip.contains(c)).collect();
        for chain in &stale_chains {
            script.push_str(&format!("-F {chain}\n"));
        }
        for chain in &stale_chains {
            script.push_str(&format!("-X {chain}\n"));
        }
        for chain in &chains {
            script.push_str(&format!(
                "-I {} 1 -m comment --comment {GUEST_JUMP_COMMENT} -j {}\n",
                chain.hook, chain.name
            ));
        }
        script.push_str("COMMIT\n");
    }
    script
}

/// The swept rule (as its `-A` line) or chain that line `n` (counted
/// from 1) of a [`restore_script`] output deletes, if it deletes one.
pub fn swept_item_at(script: &str, n: usize) -> Option<String> {
    let line = script.lines().nth(n.checked_sub(1)?)?;
    if let Some(rest) = line.strip_prefix("-D ") {
        return Some(format!("-A {rest}"));
    }
    line.strip_prefix("-F ")
        .or_else(|| line.strip_prefix("-X "))
        .map(str::to_string)
}

/// The owned chain bodies as `iptables-save` printed them right after
/// an install. A re-assert compares the live bodies with these, so the
/// comparison does not depend on how iptables normalises a rule.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct InstalledPolicy {
    bodies: BTreeMap<(Family, &'static str, &'static str), Vec<String>>,
}

impl InstalledPolicy {
    /// Snapshot the owned chains of `save4` and, when the kernel has IPv6,
    /// `save6`.
    pub fn from_saves(save4: &str, save6: Option<&str>) -> Self {
        let mut bodies = BTreeMap::new();
        for chain in OWNED_CHAINS {
            if let Some(save) = save_of(chain.family, save4, save6) {
                bodies.insert(
                    (chain.family, chain.table, chain.name),
                    chain_body(&parse_save(save), chain),
                );
            }
        }
        Self { bodies }
    }
}

/// A change to the installed guest policy that a re-assert repairs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Drift {
    /// The first rule of the hook is not the jump to the chain: another
    /// component inserted a rule above it, or removed the jump.
    JumpNotFirst(&'static OwnedChain),
    /// The chain holds other rules than the install put in it.
    ChainChanged(&'static OwnedChain),
    /// A guest interface has IPv6 enabled.
    Ipv6Enabled(String),
    /// A table holds owned rules or chains that the current policy does
    /// not define.
    Leftover(Family, String),
    /// A swept rule or chain the restore could not delete; the install
    /// went on without deleting it.
    Unremovable(String),
}

impl std::fmt::Display for Drift {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Drift::JumpNotFirst(c) => write!(
                f,
                "{:?} {} {}: the first rule is not the jump to {}",
                c.family, c.table, c.hook, c.name
            ),
            Drift::ChainChanged(c) => {
                write!(
                    f,
                    "{:?} {} {}: the rules changed",
                    c.family, c.table, c.name
                )
            }
            Drift::Ipv6Enabled(iface) => write!(f, "{iface}: IPv6 is enabled"),
            Drift::Unremovable(item) => write!(f, "could not delete {item}"),
            Drift::Leftover(family, table) => write!(
                f,
                "{family:?} {table}: owned rules the current policy does not define"
            ),
        }
    }
}

fn save_of<'a>(family: Family, save4: &'a str, save6: Option<&'a str>) -> Option<&'a str> {
    match family {
        Family::V4 => Some(save4),
        Family::V6 => save6,
    }
}

fn chain_body(saved: &BTreeMap<String, Vec<String>>, chain: &OwnedChain) -> Vec<String> {
    saved
        .get(chain.table)
        .into_iter()
        .flatten()
        .filter(|l| chain_of(l) == Some(chain.name))
        .cloned()
        .collect()
}

/// How the live rulesets differ from `installed`: for each owned chain,
/// whether the jump is still the first rule of its hook, and whether the
/// chain still holds exactly the installed rules; and for each table,
/// whether it holds owned rules or chains beyond those. `save6` is `None`
/// on a kernel without IPv6.
pub fn policy_drift(installed: &InstalledPolicy, save4: &str, save6: Option<&str>) -> Vec<Drift> {
    let saved4 = parse_save(save4);
    let saved6 = save6.map(parse_save);
    let mut drift = Vec::new();
    for chain in OWNED_CHAINS {
        let saved = match chain.family {
            Family::V4 => &saved4,
            Family::V6 => match &saved6 {
                Some(s) => s,
                None => continue,
            },
        };
        let first = saved
            .get(chain.table)
            .into_iter()
            .flatten()
            .find(|l| chain_of(l) == Some(chain.hook));
        if !first.is_some_and(|l| is_jump_to(l, chain)) {
            drift.push(Drift::JumpNotFirst(chain));
        }
        let want = installed
            .bodies
            .get(&(chain.family, chain.table, chain.name));
        if want != Some(&chain_body(saved, chain)) {
            drift.push(Drift::ChainChanged(chain));
        }
    }
    for (family, save, saved) in [
        (Family::V4, Some(save4), Some(&saved4)),
        (Family::V6, save6, saved6.as_ref()),
    ] {
        let (Some(save), Some(saved)) = (save, saved) else {
            continue;
        };
        for (table, stale) in select(family, saved, &saved_chains(save)) {
            let jumps_only = stale.chains.is_empty()
                && stale.rules.iter().all(|l| {
                    OWNED_CHAINS
                        .iter()
                        .any(|c| c.family == family && c.table == table && is_jump_to(l, c))
                });
            if !jumps_only {
                drift.push(Drift::Leftover(family, table));
            }
        }
    }
    drift
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ports() -> GuestPorts {
        GuestPorts::new(Some(8443), Some(5353), Some(13338), Some(4317))
    }

    fn rules_of(rules: &[(&'static OwnedChain, String)], chain: &OwnedChain) -> Vec<String> {
        rules
            .iter()
            .filter(|(c, _)| *c == chain)
            .map(|(_, r)| r.clone())
            .collect()
    }

    /// A guest picks its own source address, so no guest rule may key on
    /// one: every rule names the guest interface it applies to. This is
    /// also why the rules do not depend on the configured guest pool.
    #[test]
    fn every_guest_rule_matches_on_a_guest_interface_not_a_source() {
        for (chain, rule) in guest_chain_rules(&ports()) {
            assert!(
                GUEST_IFACE_PREFIXES.iter().any(|p| {
                    let pattern = iface_pattern(p);
                    rule.starts_with(&format!("-i {pattern} "))
                        || rule.starts_with(&format!("-o {pattern} "))
                }),
                "{}: rule does not match a guest interface: {rule}",
                chain.name,
            );
            assert!(
                !rule.contains("-s "),
                "{}: source match: {rule}",
                chain.name
            );
        }
    }

    /// Nothing is forwarded from or to a guest, in either layer.
    #[test]
    fn nothing_from_or_to_a_guest_is_forwarded() {
        let rules = guest_chain_rules(&GuestPorts::new(Some(8443), None, None, None));
        for chain in [&GUEST_TRANSIT_CHAIN, &GUEST_FORWARD_CHAIN] {
            assert_eq!(
                rules_of(&rules, chain),
                vec![
                    "-i tap-engr-+ -j DROP",
                    "-i vh-engr-+ -j DROP",
                    "-o tap-engr-+ -j DROP",
                    "-o vh-engr-+ -j DROP",
                ],
                "{}",
                chain.name
            );
        }
    }

    #[test]
    fn raw_drops_loopback_broadcast_multicast_and_forged_sources() {
        let rules = guest_chain_rules(&GuestPorts::new(None, None, None, None));
        let raw = rules_of(&rules, &GUEST_RAW_CHAIN);
        for iface in ["tap-engr-+", "vh-engr-+"] {
            for drop in [
                "-d 127.0.0.0/8 -j DROP",
                "-m addrtype --dst-type BROADCAST -j DROP",
                "-m addrtype --dst-type MULTICAST -j DROP",
                "-m rpfilter --invert -j DROP",
            ] {
                assert!(
                    raw.contains(&format!("-i {iface} {drop}")),
                    "{iface} {drop}"
                );
            }
        }
        assert_eq!(raw.len(), 8);
    }

    #[test]
    fn the_guest_services_redirect_to_their_listeners_on_both_paths() {
        let nat = rules_of(&guest_chain_rules(&ports()), &GUEST_NAT_CHAIN);
        for iface in ["tap-engr-+", "vh-engr-+"] {
            for want in [
                "-p tcp --dport 443 -j REDIRECT --to-ports 8443",
                "-p udp --dport 53 -j REDIRECT --to-ports 5353",
                "-p tcp --dport 53 -j REDIRECT --to-ports 5353",
                "-p tcp -d 169.254.169.254 --dport 80 -j REDIRECT --to-ports 13338",
            ] {
                assert!(
                    nat.contains(&format!("-i {iface} {want}")),
                    "{iface} {want}"
                );
            }
        }
        assert_eq!(nat.len(), 8);
    }

    /// Per interface, in both layers: replies to host-opened flows, then
    /// each listener only for a connection REDIRECTed from its guest
    /// service, then OTLP to the guest's own gateway address, then DROP.
    #[test]
    fn a_listener_is_reachable_only_through_its_redirect() {
        let rules = guest_chain_rules(&ports());
        for (chain, verdict) in [
            (&GUEST_LOCAL_CHAIN, "RETURN"),
            (&GUEST_INPUT_CHAIN, "ACCEPT"),
        ] {
            let all = rules_of(&rules, chain);
            for iface in ["tap-engr-+", "vh-engr-+"] {
                let prefix = format!("-i {iface} ");
                let tail: Vec<&str> = all.iter().filter_map(|r| r.strip_prefix(&prefix)).collect();
                let want: Vec<String> = [
                    "-m conntrack --ctstate RELATED,ESTABLISHED",
                    "-p tcp --dport 8443 -m conntrack --ctstate DNAT --ctorigdstport 443",
                    "-p udp --dport 5353 -m conntrack --ctstate DNAT --ctorigdstport 53",
                    "-p tcp --dport 5353 -m conntrack --ctstate DNAT --ctorigdstport 53",
                    "-p tcp --dport 13338 -m conntrack --ctstate DNAT \
                     --ctorigdst 169.254.169.254 --ctorigdstport 80",
                    "-p tcp --dport 4317 -m addrtype --dst-type LOCAL --limit-iface-in",
                ]
                .iter()
                .map(|m| format!("{m} -j {verdict}"))
                .chain(std::iter::once("-j DROP".to_string()))
                .collect();
                assert_eq!(tail, want, "{} {iface}", chain.name);
            }
        }
    }

    #[test]
    fn without_a_proxy_no_listener_is_reachable() {
        let rules = guest_chain_rules(&GuestPorts::new(None, Some(5353), Some(13338), None));
        assert!(rules_of(&rules, &GUEST_NAT_CHAIN).is_empty());
        assert_eq!(
            rules_of(&rules, &GUEST_LOCAL_CHAIN),
            vec![
                "-i tap-engr-+ -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN",
                "-i tap-engr-+ -j DROP",
                "-i vh-engr-+ -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN",
                "-i vh-engr-+ -j DROP",
            ],
        );
        // The OTLP admit does not depend on the proxy.
        let with_otel = guest_chain_rules(&GuestPorts::new(None, None, None, Some(4317)));
        assert!(rules_of(&with_otel, &GUEST_LOCAL_CHAIN).contains(
            &"-i tap-engr-+ -p tcp --dport 4317 -m addrtype --dst-type LOCAL --limit-iface-in -j RETURN"
                .to_string()
        ));
    }

    const SAVE: &str = "\
# Generated by iptables-save
*raw
:PREROUTING ACCEPT [0:0]
-A PREROUTING -d 169.254.20.10/32 -p udp -m udp --dport 53 -j NOTRACK
-A PREROUTING -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-RAW
COMMIT
*nat
:PREROUTING ACCEPT [0:0]
-A PREROUTING -m comment --comment \"kubernetes service portals\" -j KUBE-SERVICES
-A PREROUTING -i tap-engr-+ -p tcp -m tcp --dport 443 -m comment --comment engram-proxy-redirect -j REDIRECT --to-ports 9443
-A POSTROUTING -s 10.200.0.0/16 ! -d 10.200.0.0/16 -m comment --comment engram-masq -j MASQUERADE
COMMIT
*filter
:INPUT ACCEPT [0:0]
-A INPUT -p tcp -j ACCEPT
-A INPUT -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-INPUT
-A FORWARD -m comment --comment engram-default-deny -s 10.200.0.0/16 -j DROP
-A FORWARD -j DOCKER-USER
COMMIT
";

    #[test]
    fn parse_save_keeps_rule_lines_by_table_in_order() {
        let saved = parse_save(SAVE);
        assert_eq!(saved["raw"].len(), 2);
        assert_eq!(saved["nat"].len(), 3);
        assert!(saved["filter"][0].starts_with("-A INPUT -p tcp"));
    }

    #[test]
    fn restore_script_rebuilds_chains_and_moves_each_jump_to_the_top() {
        let script = restore_script(Family::V4, &guest_chain_rules(&ports()), SAVE, &[]);
        let lines: Vec<&str> = script.lines().collect();
        assert_eq!(lines.iter().filter(|l| **l == "COMMIT").count(), 4);
        let at = |want: &str| {
            lines
                .iter()
                .position(|l| *l == want)
                .unwrap_or_else(|| panic!("no line `{want}` in:\n{script}"))
        };
        let (raw, nat, mangle, filter) = (at("*raw"), at("*nat"), at("*mangle"), at("*filter"));
        assert!(raw < nat && nat < mangle && mangle < filter);
        for chain in OWNED_CHAINS.iter().filter(|c| c.family == Family::V4) {
            at(&format!(":{} - [0:0]", chain.name));
            at(&format!(
                "-I {} 1 -m comment --comment engram-guest-isolation -j {}",
                chain.hook, chain.name
            ));
        }
        // Stale jumps go before the new one is inserted.
        let delete =
            at("-D INPUT -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-INPUT");
        assert!(
            delete
                < at(
                    "-I INPUT 1 -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-INPUT"
                )
        );
        at("-D PREROUTING -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-RAW");
        // An earlier build's rules are deleted; other components' are not.
        at("-D PREROUTING -i tap-engr-+ -p tcp -m tcp --dport 443 -m comment --comment engram-proxy-redirect -j REDIRECT --to-ports 9443");
        at("-D POSTROUTING -s 10.200.0.0/16 ! -d 10.200.0.0/16 -m comment --comment engram-masq -j MASQUERADE");
        at("-D FORWARD -m comment --comment engram-default-deny -s 10.200.0.0/16 -j DROP");
        for kept in [
            "KUBE-SERVICES",
            "DOCKER-USER",
            "NOTRACK",
            "-p tcp -j ACCEPT",
        ] {
            assert!(
                !lines
                    .iter()
                    .any(|l| l.starts_with("-D ") && l.contains(kept)),
                "{kept} deleted:\n{script}"
            );
        }
        // Rules land in their own table's section.
        let rpfilter = lines.iter().position(|l| l.contains("rpfilter")).unwrap();
        assert!(raw < rpfilter && rpfilter < nat);
        let redirect = lines
            .iter()
            .position(|l| l.contains("-j REDIRECT --to-ports 8443"))
            .unwrap();
        assert!(nat < redirect && redirect < mangle);
    }

    /// The IPv6 restore holds only the IPv6 chains: every IPv6 packet
    /// from a guest is dropped in raw, and every one to a guest in mangle.
    #[test]
    fn the_ipv6_layer_drops_all_guest_traffic() {
        let rules = guest_chain_rules(&ports());
        let save6 = "*raw\n-A PREROUTING -m comment --comment engram-guest-isolation \
                     -j ENGRAM-GUEST-RAW\nCOMMIT\n*mangle\nCOMMIT\n";
        assert_eq!(
            restore_script(Family::V6, &rules, save6, &[]),
            "*raw\n\
             :ENGRAM-GUEST-RAW - [0:0]\n\
             -A ENGRAM-GUEST-RAW -i tap-engr-+ -j DROP\n\
             -A ENGRAM-GUEST-RAW -i vh-engr-+ -j DROP\n\
             -D PREROUTING -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-RAW\n\
             -I PREROUTING 1 -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-RAW\n\
             COMMIT\n\
             *mangle\n\
             :ENGRAM-GUEST-TRANSIT - [0:0]\n\
             -A ENGRAM-GUEST-TRANSIT -o tap-engr-+ -j DROP\n\
             -A ENGRAM-GUEST-TRANSIT -o vh-engr-+ -j DROP\n\
             -I FORWARD 1 -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-TRANSIT\n\
             COMMIT\n"
        );
        let v4 = restore_script(Family::V4, &rules, SAVE, &[]);
        assert!(
            !v4.contains("-A ENGRAM-GUEST-RAW -i tap-engr-+ -j DROP\n"),
            "{v4}"
        );
    }

    /// The live ruleset after an install: the result of the restore.
    fn installed_save() -> (String, String) {
        let mut save4 = String::new();
        let mut save6 = String::new();
        for (family, out) in [(Family::V4, &mut save4), (Family::V6, &mut save6)] {
            let script = restore_script(family, &guest_chain_rules(&ports()), "", &[]);
            for line in script.lines() {
                // The restore inserts each jump at 1, which `-A` here
                // stands for: nothing else is in the hooks.
                let line =
                    line.replacen("-I ", "-A ", 1)
                        .replacen(" 1 -m comment", " -m comment", 1);
                out.push_str(&line);
                out.push('\n');
            }
        }
        (save4, save6)
    }

    #[test]
    fn an_unchanged_ruleset_has_no_drift() {
        let (save4, save6) = installed_save();
        let installed = InstalledPolicy::from_saves(&save4, Some(&save6));
        assert_eq!(policy_drift(&installed, &save4, Some(&save6)), vec![]);
        // Without IPv6, the IPv6 chains are not checked.
        let v4_only = InstalledPolicy::from_saves(&save4, None);
        assert_eq!(policy_drift(&v4_only, &save4, None), vec![]);
    }

    /// Another component inserts an ACCEPT at the top of filter INPUT and
    /// FORWARD after the install, and one more rule lands in an owned
    /// chain.
    #[test]
    fn a_rule_above_the_jump_or_in_a_chain_is_drift() {
        let (save4, save6) = installed_save();
        let installed = InstalledPolicy::from_saves(&save4, Some(&save6));
        let moved = save4
            .replacen(
                "*filter\n",
                "*filter\n-A INPUT -p udp --dport 53 -j ACCEPT\n",
                1,
            )
            .replacen("*filter\n", "*filter\n-A FORWARD -j KUBE-FORWARD\n", 1)
            .replacen(
                "*mangle\n",
                "*mangle\n-A ENGRAM-GUEST-LOCAL -i tap-engr-+ -j ACCEPT\n",
                1,
            );
        assert_eq!(
            policy_drift(&installed, &moved, Some(&save6)),
            vec![
                Drift::ChainChanged(&GUEST_LOCAL_CHAIN),
                Drift::JumpNotFirst(&GUEST_INPUT_CHAIN),
                Drift::JumpNotFirst(&GUEST_FORWARD_CHAIN),
            ]
        );
        // A flushed IPv6 ruleset loses both jumps and both chains.
        let flushed6 = "*raw\nCOMMIT\n*mangle\nCOMMIT\n";
        assert_eq!(
            policy_drift(&installed, &save4, Some(flushed6)),
            vec![
                Drift::JumpNotFirst(&GUEST_RAW6_CHAIN),
                Drift::ChainChanged(&GUEST_RAW6_CHAIN),
                Drift::JumpNotFirst(&GUEST_TRANSIT6_CHAIN),
                Drift::ChainChanged(&GUEST_TRANSIT6_CHAIN),
            ]
        );
    }

    #[test]
    fn is_jump_to_matches_only_a_jump_from_the_hook() {
        let jump = "-A FORWARD -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-FORWARD";
        assert!(is_jump_to(jump, &GUEST_FORWARD_CHAIN));
        assert!(!is_jump_to(jump, &GUEST_INPUT_CHAIN));
        assert!(!is_jump_to(
            "-A FORWARD -j DOCKER-USER",
            &GUEST_FORWARD_CHAIN
        ));
        assert!(!is_jump_to("-N ENGRAM-GUEST-FORWARD", &GUEST_FORWARD_CHAIN));
    }

    /// The rules the last build before the owned chains wrote, as
    /// `iptables-save` prints them (its default pool and ports).
    const PRE_OWNED_CHAINS: &str = "\
*nat
:PREROUTING ACCEPT [0:0]
:POSTROUTING ACCEPT [0:0]
-A PREROUTING -d 169.254.169.254/32 -i vh-engr-+ -p tcp -m tcp --dport 80 -m comment --comment engram-guest-gateway-redirect -j REDIRECT --to-ports 13338
-A PREROUTING -d 169.254.169.254/32 -i tap-engr-+ -p tcp -m tcp --dport 80 -m comment --comment engram-guest-gateway-redirect -j REDIRECT --to-ports 13338
-A PREROUTING -i tap-engr-+ -p tcp -m tcp --dport 443 -m comment --comment engram-proxy-redirect -j REDIRECT --to-ports 8443
-A PREROUTING -i vh-engr-+ -p tcp -m tcp --dport 443 -m comment --comment engram-proxy-redirect -j REDIRECT --to-ports 8443
-A PREROUTING -i tap-engr-+ -p udp -m udp --dport 53 -m comment --comment engram-dns-redirect -j REDIRECT --to-ports 5353
-A PREROUTING -i vh-engr-+ -p tcp -m tcp --dport 53 -m comment --comment engram-dns-redirect -j REDIRECT --to-ports 5353
-A POSTROUTING -s 10.200.0.0/16 ! -d 10.200.0.0/16 -m comment --comment engram-masq -j MASQUERADE
COMMIT
*filter
:INPUT ACCEPT [0:0]
:FORWARD ACCEPT [0:0]
-A INPUT -s 10.200.0.0/16 -p tcp -m tcp --dport 13338 -m comment --comment engram-guest-gateway-input -j ACCEPT
-A INPUT -s 10.200.0.0/16 -p udp -m udp --dport 5353 -m comment --comment engram-proxy-dns-input -j ACCEPT
-A INPUT -s 10.200.0.0/16 -p tcp -m tcp --dport 8443 -m comment --comment engram-proxy-input -j ACCEPT
-A INPUT -s 10.200.0.0/16 -p tcp -m tcp --dport 4317 -m comment --comment engram-guest-otlp-input -j ACCEPT
-A INPUT -s 10.200.0.0/16 -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment engram-host-input-established -j ACCEPT
-A INPUT -s 10.200.0.0/16 -m comment --comment engram-host-input -j DROP
-A FORWARD -s 10.200.0.0/16 -d 10.200.0.0/16 -m comment --comment engram-isolate-vm-vm -j DROP
-A FORWARD -s 10.200.0.0/16 -d 10.0.0.0/8 -m comment --comment engram-host-lan -j DROP
-A FORWARD -s 10.200.0.0/16 -m comment --comment engram-default-deny -j DROP
COMMIT
";

    /// The first build's shape: a chain per VM, named with the owned
    /// prefix in lower case, and public-resolver accepts in FORWARD.
    const PER_VM_CHAINS: &str = "\
*nat
:POSTROUTING ACCEPT [0:0]
-A POSTROUTING -s 10.200.0.4/30 ! -d 10.200.0.0/16 -m comment --comment engram-sb-0123456789ab-masq -j MASQUERADE
COMMIT
*filter
:INPUT ACCEPT [0:0]
:FORWARD ACCEPT [0:0]
:engram-sb-0123456789ab - [0:0]
-A INPUT -s 10.200.0.4/30 -d 10.200.0.5/32 -p icmp -m comment --comment engram-sb-0123456789ab-icmp -j ACCEPT
-A INPUT -s 10.200.0.4/30 -m comment --comment engram-sb-0123456789ab-host-input -j DROP
-A FORWARD -s 10.200.0.0/16 -d 10.200.0.0/16 -m comment --comment engram-isolate-vm-vm -j DROP
-A FORWARD -s 10.200.0.4/30 -m comment --comment engram-sb-0123456789ab -j engram-sb-0123456789ab
-A FORWARD -s 10.200.0.0/16 -d 1.1.1.1/32 -p udp -m udp --dport 53 -m comment --comment engram-dns -j ACCEPT
-A engram-sb-0123456789ab -d 10.0.0.0/8 -m comment --comment engram-sb-0123456789ab-lan -j DROP
-A engram-sb-0123456789ab -m comment --comment engram-sb-0123456789ab-deny -j DROP
COMMIT
";

    /// Other components' rules: kube-proxy (including a Service in a
    /// namespace named with the owned prefix), NodeLocal DNS, Docker and
    /// a node firewall.
    const FOREIGN: &str = "\
*raw
:PREROUTING ACCEPT [0:0]
-A PREROUTING -d 169.254.20.10/32 -p udp -m udp --dport 53 -m comment --comment \"NodeLocal DNS Cache: skip conntrack\" -j NOTRACK
COMMIT
*nat
:PREROUTING ACCEPT [0:0]
:KUBE-SERVICES - [0:0]
:KUBE-SVC-ABCDEFGHIJKLMNOP - [0:0]
:DOCKER - [0:0]
-A PREROUTING -m comment --comment \"kubernetes service portals\" -j KUBE-SERVICES
-A PREROUTING -m addrtype --dst-type LOCAL -j DOCKER
-A KUBE-SERVICES -d 10.96.0.10/32 -p tcp -m comment --comment \"engram-system/engram-api:http cluster IP\" -m tcp --dport 80 -j KUBE-SVC-ABCDEFGHIJKLMNOP
-A KUBE-SVC-ABCDEFGHIJKLMNOP -m comment --comment engram-system/engram-api:http -j DNAT --to-destination 10.0.0.5:8080
COMMIT
*filter
:INPUT ACCEPT [0:0]
:FORWARD ACCEPT [0:0]
:DOCKER-USER - [0:0]
:KUBE-FIREWALL - [0:0]
-A INPUT -d 169.254.20.10/32 -p udp -m udp --dport 53 -m comment --comment \"NodeLocal DNS Cache: allow DNS traffic\" -j ACCEPT
-A INPUT -j KUBE-FIREWALL
-A INPUT -p tcp -m tcp --dport 22 -j ACCEPT
-A FORWARD -j DOCKER-USER
-A FORWARD -m comment --comment \"kubernetes forwarding rules\" -j KUBE-FORWARD
COMMIT
";

    /// Every rule and chain an `iptables-save` holds, by table.
    fn selected(save: &str) -> Vec<String> {
        let mut out = Vec::new();
        for (table, s) in sweep(Family::V4, save) {
            out.extend(s.rules.iter().map(|r| format!("{table} {r}")));
            out.extend(s.chains.iter().map(|c| format!("{table} chain {c}")));
        }
        out
    }

    fn rule_count(save: &str) -> usize {
        save.lines().filter(|l| l.starts_with("-A ")).count()
    }

    #[test]
    fn the_sweep_selects_every_rule_of_the_last_build_before_owned_chains() {
        let picked = selected(PRE_OWNED_CHAINS);
        assert_eq!(picked.len(), rule_count(PRE_OWNED_CHAINS), "{picked:#?}");
    }

    #[test]
    fn the_sweep_selects_the_first_builds_per_vm_chains_and_rules() {
        let picked = selected(PER_VM_CHAINS);
        // Every rule outside the per-VM chain, and the chain itself (its
        // rules go with it).
        assert!(picked.contains(&"filter chain engram-sb-0123456789ab".to_string()));
        assert_eq!(
            picked.len(),
            rule_count(PER_VM_CHAINS) - 2 + 1,
            "{picked:#?}"
        );
        let script = restore_script(Family::V4, &guest_chain_rules(&ports()), PER_VM_CHAINS, &[]);
        let flush = script
            .find("-F engram-sb-0123456789ab\n-X engram-sb-0123456789ab")
            .unwrap();
        let jump = script.find("-D FORWARD -s 10.200.0.4/30").unwrap();
        assert!(
            jump < flush,
            "the jump to a chain goes before the chain:\n{script}"
        );
    }

    #[test]
    fn the_sweep_never_selects_another_components_rules() {
        assert_eq!(selected(FOREIGN), Vec::<String>::new());
        let mixed = format!("{FOREIGN}{PRE_OWNED_CHAINS}");
        assert_eq!(selected(&mixed).len(), rule_count(PRE_OWNED_CHAINS));
        let script = restore_script(Family::V4, &guest_chain_rules(&ports()), &mixed, &[]);
        for line in FOREIGN.lines().filter(|l| l.starts_with("-A ")) {
            assert!(
                !script.contains(&line.replacen("-A ", "-D ", 1)),
                "deleted a foreign rule: {line}"
            );
        }
    }

    /// After an install, the live ruleset holds only the current policy:
    /// the sweep selects nothing but the current jumps, which the install
    /// moves back to position 1, and the re-assert sees no leftover.
    #[test]
    fn the_sweep_leaves_the_current_policy_alone() {
        let (save4, save6) = installed_save();
        for (family, save) in [(Family::V4, &save4), (Family::V6, &save6)] {
            for (table, s) in sweep(family, save) {
                assert!(s.chains.is_empty(), "{family:?} {table}: {:?}", s.chains);
                for rule in &s.rules {
                    assert!(
                        OWNED_CHAINS.iter().any(|c| is_jump_to(rule, c)),
                        "{family:?} {table}: {rule}"
                    );
                }
            }
        }
        let installed = InstalledPolicy::from_saves(&save4, Some(&save6));
        let with_leftover = format!("{save4}{PRE_OWNED_CHAINS}");
        assert!(policy_drift(&installed, &with_leftover, Some(&save6))
            .contains(&Drift::Leftover(Family::V4, "filter".into())));
    }

    /// Every rule the current policy renders is in an owned chain, every
    /// owned chain and the jump comment carry the owned prefix, so a
    /// later build's sweep recognises all of it.
    #[test]
    fn every_rule_the_policy_writes_carries_the_owned_prefix() {
        for chain in OWNED_CHAINS {
            assert!(is_owned_chain(chain.name), "{}", chain.name);
        }
        assert!(is_owned_comment(GUEST_JUMP_COMMENT));
        for (chain, _) in guest_chain_rules(&ports()) {
            assert!(OWNED_CHAINS.contains(&chain));
        }
    }

    #[test]
    fn ownership_is_anchored_and_exact_in_case() {
        for owned in ["engram-masq", "engram-sb-0123456789ab", "ENGRAM-GUEST-RAW"] {
            assert!(is_owned_comment(owned) || is_owned_chain(owned), "{owned}");
        }
        for foreign in [
            "Engram-masq",
            "xengram-masq",
            "engram-",
            "engram-system/engram-api:http",
            "engrams-dev/web:http",
            "engram-x y",
            "KUBE-SERVICES",
            "NodeLocal DNS Cache: skip conntrack",
        ] {
            assert!(!is_owned_comment(foreign), "{foreign}");
            assert!(!is_owned_chain(foreign), "{foreign}");
        }
        assert_eq!(
            comment_of(&words("-A X -m comment --comment \"a b\" -j Y")),
            Some("a b")
        );
        assert_eq!(
            comment_of(&words("-A X -m comment --comment engram-masq -j Y")),
            Some("engram-masq")
        );
        assert_eq!(OWNED_CHAIN_PREFIX, OWNED_PREFIX.to_ascii_uppercase());
    }

    /// Only the comment match is read as a comment: the same text inside
    /// another option's quoted argument is not.
    #[test]
    fn a_comment_inside_another_options_argument_is_not_a_comment() {
        let foreign = "\
*filter
:INPUT ACCEPT [0:0]
-A INPUT -p tcp -j LOG --log-prefix \"-m comment --comment engram-x \"
-A INPUT -m string --string \"--comment engram-x -j ENGRAM-GUEST-INPUT\" --algo bm -j DROP
COMMIT
";
        assert_eq!(selected(foreign), Vec::<String>::new());
    }

    /// A goto (`-g`) to an owned chain is a reference like a jump.
    #[test]
    fn a_goto_to_an_owned_chain_is_selected() {
        let save = "\
*filter
:FORWARD ACCEPT [0:0]
:ENGRAM-GUEST-OLD - [0:0]
-A FORWARD -i tap-engr-+ -g ENGRAM-GUEST-OLD
COMMIT
";
        assert_eq!(
            selected(save),
            vec![
                "filter -A FORWARD -i tap-engr-+ -g ENGRAM-GUEST-OLD".to_string(),
                "filter chain ENGRAM-GUEST-OLD".to_string(),
            ]
        );
    }

    /// Two retired chains, one jumping to the other: every flush comes
    /// before any delete, so neither delete finds a reference left.
    #[test]
    fn retired_chains_are_all_flushed_before_any_is_deleted() {
        let save = "\
*filter
:INPUT ACCEPT [0:0]
:ENGRAM-GUEST-OLD-A - [0:0]
:ENGRAM-GUEST-OLD-B - [0:0]
-A INPUT -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-OLD-A
-A ENGRAM-GUEST-OLD-A -j ENGRAM-GUEST-OLD-B
-A ENGRAM-GUEST-OLD-B -j DROP
COMMIT
";
        let script = restore_script(Family::V4, &guest_chain_rules(&ports()), save, &[]);
        let last_flush = script.rfind("\n-F ").unwrap();
        let first_delete = script.find("\n-X ").unwrap();
        assert!(last_flush < first_delete, "{script}");
        for chain in ["ENGRAM-GUEST-OLD-A", "ENGRAM-GUEST-OLD-B"] {
            assert!(script.contains(&format!("-F {chain}\n")), "{chain}");
            assert!(script.contains(&format!("-X {chain}\n")), "{chain}");
        }
    }

    /// A deletion the restore fails on maps back to its swept item, which
    /// the next restore leaves out; nothing else changes.
    #[test]
    fn a_failed_deletion_maps_back_and_can_be_skipped() {
        let rules = guest_chain_rules(&ports());
        let script = restore_script(Family::V4, &rules, PER_VM_CHAINS, &[]);
        let n = script
            .lines()
            .position(|l| l.starts_with("-D INPUT -s 10.200.0.4/30 -m comment"))
            .unwrap()
            + 1;
        let item = swept_item_at(&script, n).unwrap();
        assert!(item.starts_with("-A INPUT -s 10.200.0.4/30"), "{item}");
        let without = restore_script(
            Family::V4,
            &rules,
            PER_VM_CHAINS,
            std::slice::from_ref(&item),
        );
        assert!(!without.contains(&item.replacen("-A ", "-D ", 1)));
        assert_eq!(without.lines().count(), script.lines().count() - 1);
        // A line of the current policy maps to nothing.
        let install = script
            .lines()
            .position(|l| l.starts_with("-A ENGRAM-GUEST-RAW"))
            .unwrap()
            + 1;
        assert_eq!(swept_item_at(&script, install), None);
    }
}
