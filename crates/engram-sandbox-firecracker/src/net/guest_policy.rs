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

/// A chain the host-agent owns, jumped to from position 1 of `hook`.
#[derive(Debug, PartialEq, Eq)]
pub struct OwnedChain {
    pub table: &'static str,
    pub hook: &'static str,
    pub name: &'static str,
}

/// Drops a guest packet whose source address does not route back out
/// the interface it came in on: a guest cannot use another guest's
/// address, or any address it does not own.
pub const GUEST_RAW_CHAIN: OwnedChain = OwnedChain {
    table: "raw",
    hook: "PREROUTING",
    name: "ENGRAM-GUEST-RAW",
};

/// The REDIRECTs of the guest services to the host listeners.
pub const GUEST_NAT_CHAIN: OwnedChain = OwnedChain {
    table: "nat",
    hook: "PREROUTING",
    name: "ENGRAM-GUEST-NAT",
};

/// What a guest may send to the host itself: replies to host-opened
/// flows and the listener pinholes. Everything else is dropped.
pub const GUEST_INPUT_CHAIN: OwnedChain = OwnedChain {
    table: "filter",
    hook: "INPUT",
    name: "ENGRAM-GUEST-INPUT",
};

/// Nothing from a guest is forwarded. Guest traffic reaches the host
/// listeners by REDIRECT, which delivers it locally (INPUT).
pub const GUEST_FORWARD_CHAIN: OwnedChain = OwnedChain {
    table: "filter",
    hook: "FORWARD",
    name: "ENGRAM-GUEST-FORWARD",
};

/// The owned chains, grouped by table in the order the restore applies
/// the tables.
pub const OWNED_CHAINS: [&OwnedChain; 4] = [
    &GUEST_RAW_CHAIN,
    &GUEST_NAT_CHAIN,
    &GUEST_INPUT_CHAIN,
    &GUEST_FORWARD_CHAIN,
];

/// Comment on each hook-to-chain jump.
const GUEST_JUMP_COMMENT: &str = "engram-guest-isolation";

/// The rules of the owned guest chains, as `(chain, rule)` pairs in
/// order. The chains hold the whole guest policy; the hooks hold only a
/// jump. Every rule matches the interface a guest packet arrives on,
/// never a source address, which the guest chooses.
///
/// The OTLP pinhole: the guest dials its gateway on `ports.otel`, and the
/// otelcol sidecar binds 0.0.0.0 under hostNetwork. Forged spans from a
/// guest are an accepted risk, handled collector-side.
pub fn guest_chain_rules(ports: &GuestPorts) -> Vec<(&'static OwnedChain, String)> {
    let ifaces: Vec<String> = GUEST_IFACE_PREFIXES
        .iter()
        .map(|p| iface_pattern(p))
        .collect();
    let redirects = ports.redirects();
    let mut pinholes: Vec<String> = Vec::new();
    for (r, port) in &redirects {
        let pinhole = format!("-p {} --dport {port}", r.proto);
        if !pinholes.contains(&pinhole) {
            pinholes.push(pinhole);
        }
    }
    if let Some(port) = ports.otel {
        pinholes.push(format!("-p tcp --dport {port}"));
    }

    let mut out = Vec::new();
    for iface in &ifaces {
        out.push((
            &GUEST_RAW_CHAIN,
            format!("-i {iface} -m rpfilter --invert -j DROP"),
        ));
    }
    for iface in &ifaces {
        for (r, port) in &redirects {
            out.push((
                &GUEST_NAT_CHAIN,
                format!(
                    "-i {iface} {} -j REDIRECT --to-ports {port}",
                    r.guest_match()
                ),
            ));
        }
    }
    for iface in &ifaces {
        // Replies to flows the host opened (the shell tunnel to the
        // in-guest ttyd). A guest cannot open a new flow with this.
        out.push((
            &GUEST_INPUT_CHAIN,
            format!("-i {iface} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"),
        ));
        for pinhole in &pinholes {
            out.push((
                &GUEST_INPUT_CHAIN,
                format!("-i {iface} {pinhole} -j ACCEPT"),
            ));
        }
        out.push((&GUEST_INPUT_CHAIN, format!("-i {iface} -j DROP")));
    }
    for iface in &ifaces {
        out.push((&GUEST_FORWARD_CHAIN, format!("-i {iface} -j DROP")));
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

/// The `iptables-restore --noflush` input that installs `rules` over the
/// live ruleset `save` (an `iptables-save` output). For each table: each
/// owned chain is declared, which flushes it, then refilled; every jump
/// to an owned chain and every rule of the earlier shape in `save` is
/// deleted; then one jump goes in at position 1 of each hook. Each table
/// commits as one transaction, so a guest packet never sees a half-built
/// chain or a hook without its jump.
pub fn restore_script(rules: &[(&'static OwnedChain, String)], save: &str) -> String {
    let saved = parse_save(save);
    let mut tables: Vec<&str> = OWNED_CHAINS.iter().map(|c| c.table).collect();
    tables.dedup();
    let mut script = String::new();
    for table in tables {
        let chains: Vec<&OwnedChain> = OWNED_CHAINS
            .iter()
            .copied()
            .filter(|c| c.table == table)
            .collect();
        script.push_str(&format!("*{table}\n"));
        for chain in &chains {
            script.push_str(&format!(":{} - [0:0]\n", chain.name));
        }
        for (chain, rule) in rules.iter().filter(|(c, _)| c.table == table) {
            script.push_str(&format!("-A {} {rule}\n", chain.name));
        }
        for line in saved.get(table).into_iter().flatten() {
            if chains.iter().any(|c| is_jump_to(line, c)) || is_old_shape(table, line) {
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
                GUEST_IFACE_PREFIXES
                    .iter()
                    .any(|p| rule.starts_with(&format!("-i {} ", iface_pattern(p)))),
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

    #[test]
    fn nothing_from_a_guest_is_forwarded() {
        let rules = guest_chain_rules(&GuestPorts::new(Some(8443), None, None, None));
        assert_eq!(
            rules_of(&rules, &GUEST_FORWARD_CHAIN),
            vec!["-i tap-engr-+ -j DROP", "-i vh-engr-+ -j DROP"],
        );
    }

    #[test]
    fn a_forged_source_is_dropped_on_both_paths() {
        let rules = guest_chain_rules(&GuestPorts::new(None, None, None, None));
        assert_eq!(
            rules_of(&rules, &GUEST_RAW_CHAIN),
            vec![
                "-i tap-engr-+ -m rpfilter --invert -j DROP",
                "-i vh-engr-+ -m rpfilter --invert -j DROP",
            ],
        );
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

    #[test]
    fn without_a_proxy_nothing_is_redirected() {
        let rules = guest_chain_rules(&GuestPorts::new(None, Some(5353), Some(13338), None));
        assert!(rules_of(&rules, &GUEST_NAT_CHAIN).is_empty());
        assert_eq!(
            rules_of(&rules, &GUEST_INPUT_CHAIN),
            vec![
                "-i tap-engr-+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
                "-i tap-engr-+ -j DROP",
                "-i vh-engr-+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
                "-i vh-engr-+ -j DROP",
            ],
        );
        // The OTLP pinhole does not depend on the proxy.
        let with_otel = guest_chain_rules(&GuestPorts::new(None, None, None, Some(4317)));
        assert!(rules_of(&with_otel, &GUEST_INPUT_CHAIN)
            .contains(&"-i tap-engr-+ -p tcp --dport 4317 -j ACCEPT".to_string()));
    }

    /// Per interface: replies to host-opened flows, then the listener
    /// pinholes, then a DROP.
    #[test]
    fn guest_input_opens_only_the_pinholes_then_drops() {
        let input = rules_of(&guest_chain_rules(&ports()), &GUEST_INPUT_CHAIN);
        for iface in ["tap-engr-+", "vh-engr-+"] {
            let prefix = format!("-i {iface} ");
            let tail: Vec<&str> = input
                .iter()
                .filter_map(|r| r.strip_prefix(&prefix))
                .collect();
            assert_eq!(
                tail,
                vec![
                    "-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
                    "-p tcp --dport 8443 -j ACCEPT",
                    "-p udp --dport 5353 -j ACCEPT",
                    "-p tcp --dport 5353 -j ACCEPT",
                    "-p tcp --dport 13338 -j ACCEPT",
                    "-p tcp --dport 4317 -j ACCEPT",
                    "-j DROP",
                ],
                "{iface}",
            );
        }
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
        let script = restore_script(&guest_chain_rules(&ports()), SAVE);
        let lines: Vec<&str> = script.lines().collect();
        assert_eq!(lines.iter().filter(|l| **l == "COMMIT").count(), 3);
        let at = |want: &str| {
            lines
                .iter()
                .position(|l| *l == want)
                .unwrap_or_else(|| panic!("no line `{want}` in:\n{script}"))
        };
        let (raw, nat, filter) = (at("*raw"), at("*nat"), at("*filter"));
        assert!(raw < nat && nat < filter);
        for chain in OWNED_CHAINS {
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
        assert!(nat < redirect && redirect < filter);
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
