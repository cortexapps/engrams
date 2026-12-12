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
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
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

/// Comment on each hook-to-chain jump.
const GUEST_JUMP_COMMENT: &str = "engram-guest-isolation";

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

/// Rule comments of the earlier ruleset shape, by `(table, chain)`: the
/// rules it put in the hooks themselves. The restore deletes them.
const OLD_SHAPE_COMMENTS: &[(&str, &str, &[&str])] = &[
    (
        "nat",
        "PREROUTING",
        &[
            "engram-proxy-redirect",
            "engram-dns-redirect",
            "engram-guest-gateway-redirect",
            "engram-metadata-redirect",
        ],
    ),
    (
        "filter",
        "INPUT",
        &[
            "engram-proxy-input",
            "engram-proxy-dns-input",
            "engram-guest-gateway-input",
            "engram-proxy-metadata-input",
            "engram-guest-otlp-input",
            "engram-host-input",
        ],
    ),
    (
        "filter",
        "FORWARD",
        &[
            "engram-isolate-vm-vm",
            "engram-host-lan",
            "engram-default-deny",
        ],
    ),
    ("nat", "POSTROUTING", &["engram-masq"]),
];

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

/// True when `line` of `table` is a rule of the earlier ruleset shape.
fn is_old_shape(table: &str, line: &str) -> bool {
    OLD_SHAPE_COMMENTS.iter().any(|(t, c, comments)| {
        *t == table && chain_of(line) == Some(c) && comments.iter().any(|m| line.contains(m))
    })
}

/// The `iptables-restore --noflush` (or `ip6tables-restore`) input that
/// installs the `family` part of `rules` over the live ruleset `save`
/// (the `iptables-save` output of that family). For each table: each
/// owned chain is declared, which flushes it, then refilled; every jump
/// to an owned chain and every rule of the earlier shape in `save` is
/// deleted; then one jump goes in at position 1 of each hook. Each table
/// commits as one transaction, so a guest packet never sees a half-built
/// chain or a hook without its jump.
pub fn restore_script(
    family: Family,
    rules: &[(&'static OwnedChain, String)],
    save: &str,
) -> String {
    let saved = parse_save(save);
    let owned: Vec<&OwnedChain> = OWNED_CHAINS
        .iter()
        .copied()
        .filter(|c| c.family == family)
        .collect();
    let mut tables: Vec<&str> = owned.iter().map(|c| c.table).collect();
    tables.dedup();
    let mut script = String::new();
    for table in tables {
        let chains: Vec<&OwnedChain> = owned.iter().copied().filter(|c| c.table == table).collect();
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
        for line in saved.get(table).into_iter().flatten() {
            if chains.iter().any(|c| is_jump_to(line, c))
                || (family == Family::V4 && is_old_shape(table, line))
            {
                script.push_str(&line.replacen("-A ", "-D ", 1));
                script.push('\n');
            }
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
        let script = restore_script(Family::V4, &guest_chain_rules(&ports()), SAVE);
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
        // The earlier shape is deleted; other agents' rules are not.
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
            restore_script(Family::V6, &rules, save6),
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
        let v4 = restore_script(Family::V4, &rules, SAVE);
        assert!(
            !v4.contains("-A ENGRAM-GUEST-RAW -i tap-engr-+ -j DROP\n"),
            "{v4}"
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

    /// An in-place roll removes every rule the earlier ruleset shape put
    /// in the hooks themselves.
    #[test]
    fn the_earlier_shape_is_recognised() {
        for (table, line) in [
            (
                "filter",
                "-A FORWARD -m comment --comment engram-isolate-vm-vm -j DROP",
            ),
            (
                "filter",
                "-A FORWARD -m comment --comment engram-host-lan -j DROP",
            ),
            (
                "filter",
                "-A INPUT -p tcp -m comment --comment engram-host-input -j DROP",
            ),
            (
                "filter",
                "-A INPUT -m comment --comment engram-proxy-input -j ACCEPT",
            ),
            (
                "filter",
                "-A INPUT -m comment --comment engram-proxy-metadata-input -j ACCEPT",
            ),
            (
                "nat",
                "-A PREROUTING -m comment --comment engram-metadata-redirect -j REDIRECT",
            ),
            (
                "nat",
                "-A PREROUTING -m comment --comment engram-dns-redirect -j REDIRECT",
            ),
            (
                "nat",
                "-A POSTROUTING -m comment --comment engram-masq -j MASQUERADE",
            ),
        ] {
            assert!(is_old_shape(table, line), "{table}: {line}");
        }
        assert!(!is_old_shape(
            "filter",
            "-A INPUT -m comment --comment engram-guest-isolation -j ENGRAM-GUEST-INPUT"
        ));
        assert!(!is_old_shape(
            "nat",
            "-A FORWARD -m comment --comment engram-masq -j DROP"
        ));
    }
}
