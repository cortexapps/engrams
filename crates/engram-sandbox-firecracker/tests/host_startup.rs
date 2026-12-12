//! Live test of the `host_startup` ruleset on real iptables: the owned
//! guest chains are installed and jumped to from position 1 of each
//! hook, even when another agent's rule is already there; re-applying
//! does not double anything; every rule and chain an earlier build left
//! is removed and no other component's rule is touched; the warm-path
//! REDIRECT delivers a netns dial to the proxy
//! port; and a reattached netns gets the current per-VM policy. `guest_net_isolation` proves the policy with real guests.
//!
//! Run with sudo on the dev VM:
//!
//!   sudo -E env "PATH=$PATH" cargo test \
//!       -p engram-sandbox-firecracker --test host_startup -- --ignored

#![cfg(target_os = "linux")]

use engram_core::SandboxId;
use engram_sandbox_firecracker::net::{
    harden_reattached_netns, host_startup, is_jump_to, netns_filter_script, netns_name_for,
    parse_save, provision_netns, reassert_guest_policy, sweep, tap_name_for, teardown_netns,
    veth_names_for, Drift, Family, NetworkAllocator, VmCidr, GUEST_FORWARD_CHAIN,
    GUEST_INPUT_CHAIN, GUEST_LOCAL_CHAIN, GUEST_NAT_CHAIN, GUEST_RAW6_CHAIN, GUEST_TRANSIT6_CHAIN,
    GUEST_TRANSIT_CHAIN, OWNED_CHAINS,
};
use parking_lot::Mutex;

fn require_root() -> bool {
    let status = std::fs::read_to_string("/proc/self/status").expect("read /proc/self/status");
    let line = status
        .lines()
        .find(|l| l.starts_with("Uid:"))
        .expect("Uid line in /proc/self/status");
    let euid: u32 = line
        .split_whitespace()
        .nth(2)
        .and_then(|s| s.parse().ok())
        .expect("parse euid");
    if euid != 0 {
        eprintln!(
            "SKIP: host_startup tests require root (effective uid={euid}). \
             Re-run via `sudo -E ...`."
        );
        return false;
    }
    true
}

fn tool(family: Family) -> &'static str {
    match family {
        Family::V4 => "iptables",
        Family::V6 => "ip6tables",
    }
}

fn iptables(args: &[&str]) -> std::process::Output {
    xtables(Family::V4, args)
}

fn xtables(family: Family, args: &[&str]) -> std::process::Output {
    std::process::Command::new(tool(family))
        .args(args)
        .output()
        .expect("spawn iptables")
}

/// Run one iptables command line and require success.
fn must_iptables(line: &str) {
    let args: Vec<&str> = line.split_whitespace().collect();
    let out = iptables(&args);
    assert!(
        out.status.success(),
        "iptables {line}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// `iptables -t <table> -S <chain>` rule lines (the `-P`/`-N` header
/// lines dropped).
fn rules(table: &str, chain: &str) -> Vec<String> {
    family_rules(Family::V4, table, chain)
}

fn family_rules(family: Family, table: &str, chain: &str) -> Vec<String> {
    let out = xtables(family, &["-t", table, "-S", chain]);
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| l.starts_with("-A "))
        .map(str::to_string)
        .collect()
}

fn save(family: Family) -> String {
    let out = std::process::Command::new(format!("{}-save", tool(family)))
        .output()
        .expect("iptables-save");
    String::from_utf8(out.stdout).expect("utf8")
}

/// Comment on the rules these tests add as another component's.
const TEST_COMMENT: &str = "test-other-agent";

/// Another component's chains and rules (kube-proxy, NodeLocal DNS,
/// Docker), as `(table, chain-or-rule)`. None carries the owned prefix;
/// one comment starts with it but is a kube-proxy `namespace/service`.
const FOREIGN_CHAINS: [(&str, &str); 2] = [("nat", "KUBE-TEST-SVC"), ("filter", "DOCKER-TEST")];
const FOREIGN_RULES: [(&str, &str); 5] = [
    (
        "raw",
        "PREROUTING -d 169.254.20.10/32 -p udp -m udp --dport 53 \
         -m comment --comment \"NodeLocal DNS Cache: skip conntrack\" -j NOTRACK",
    ),
    (
        "nat",
        "PREROUTING -d 10.96.0.10/32 -p tcp -m tcp --dport 80 \
         -m comment --comment \"engram-system/engram-api:http cluster IP\" -j KUBE-TEST-SVC",
    ),
    (
        "filter",
        "INPUT -d 169.254.20.10/32 -p udp -m udp --dport 53 \
         -m comment --comment \"NodeLocal DNS Cache: allow DNS traffic\" -j ACCEPT",
    ),
    ("filter", "FORWARD -j DOCKER-TEST"),
    ("filter", "DOCKER-TEST -i tap-engr-+ -j RETURN"),
];

/// Apply `lines` to `table` with one `iptables-restore --noflush`, which
/// keeps the quoting of a comment intact.
fn restore(family: Family, table: &str, lines: &[String]) -> std::process::Output {
    use std::io::Write;
    let mut child = std::process::Command::new(format!("{}-restore", tool(family)))
        .arg("--noflush")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn iptables-restore");
    let script = format!("*{table}\n{}\nCOMMIT\n", lines.join("\n"));
    child
        .stdin
        .take()
        .unwrap()
        .write_all(script.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

/// Delete what these tests and `host_startup` add: every owned rule and
/// chain (the same selection the install makes), the owned chains, the
/// rules with the test comment, and the foreign test rules and chains.
fn cleanup() {
    for family in [Family::V4, Family::V6] {
        for (table, swept) in sweep(family, &save(family)) {
            let mut lines: Vec<String> = swept
                .rules
                .iter()
                .map(|l| l.replacen("-A ", "-D ", 1))
                .collect();
            for chain in &swept.chains {
                lines.push(format!("-F {chain}"));
                lines.push(format!("-X {chain}"));
            }
            let _ = restore(family, &table, &lines);
        }
        for (table, lines) in parse_save(&save(family)) {
            for line in lines.iter().filter(|l| l.contains(TEST_COMMENT)) {
                let _ = restore(family, &table, &[line.replacen("-A ", "-D ", 1)]);
            }
        }
        for chain in OWNED_CHAINS.iter().filter(|c| c.family == family) {
            let _ = xtables(family, &["-t", chain.table, "-F", chain.name]);
            let _ = xtables(family, &["-t", chain.table, "-X", chain.name]);
        }
    }
    for (table, rule) in FOREIGN_RULES {
        let _ = restore(Family::V4, table, &[format!("-D {rule}")]);
    }
    for (table, chain) in FOREIGN_CHAINS {
        let _ = iptables(&["-t", table, "-F", chain]);
        let _ = iptables(&["-t", table, "-X", chain]);
    }
}

/// The hook's first rule is the one jump to its owned chain, and no
/// other rule of the hook jumps there.
fn assert_jump_on_top() {
    for chain in OWNED_CHAINS {
        let hook = family_rules(chain.family, chain.table, chain.hook);
        let jumps: Vec<usize> = hook
            .iter()
            .enumerate()
            .filter(|(_, l)| l.ends_with(&format!("-j {}", chain.name)))
            .map(|(i, _)| i)
            .collect();
        assert_eq!(
            jumps,
            vec![0],
            "{:?} {} {} must hold exactly one jump to {}, at position 1; rules:\n{}",
            chain.family,
            chain.table,
            chain.hook,
            chain.name,
            hook.join("\n"),
        );
    }
}

#[tokio::test]
#[ignore = "requires Linux + root (CAP_NET_ADMIN); run with sudo on the dev VM"]
async fn guest_chains_jump_from_the_top_of_each_hook_and_reapply_cleanly() {
    if !require_root() {
        return;
    }
    cleanup();

    // Another agent's ACCEPTs, already at the top of the hooks when the
    // host-agent starts (a node firewall, kube-proxy). Scoped to the
    // guest interfaces so the runner's own traffic is unaffected.
    for hook in ["INPUT", "FORWARD"] {
        must_iptables(&format!(
            "-I {hook} 1 -i tap-engr-+ -j ACCEPT -m comment --comment test-other-agent"
        ));
    }

    host_startup(Some(9443), Some(5353), None, Some(4317))
        .await
        .expect("first host_startup");
    host_startup(Some(9443), Some(5353), None, Some(4317))
        .await
        .expect("second host_startup");
    assert_jump_on_top();

    let input = rules("filter", GUEST_INPUT_CHAIN.name);
    for iface in ["tap-engr-+", "vh-engr-+"] {
        let mine: Vec<&String> = input
            .iter()
            .filter(|l| l.contains(&format!("-i {iface} ")))
            .collect();
        assert!(
            mine.first().is_some_and(|l| l.contains("ESTABLISHED")),
            "{iface}: replies to host-opened flows come first: {mine:?}"
        );
        assert!(
            mine.last().is_some_and(|l| l.ends_with("-j DROP")),
            "{iface}: the DROP comes last: {mine:?}"
        );
        assert!(mine
            .iter()
            .any(|l| l.contains("--dport 9443 ") && l.ends_with("-j ACCEPT")));
        assert!(mine
            .iter()
            .any(|l| l.contains("--dport 4317 ") && l.ends_with("-j ACCEPT")));
    }
    assert_eq!(
        input.len(),
        2 * 6,
        "re-applying must not double the chain: {input:?}"
    );
    assert_eq!(rules("filter", GUEST_FORWARD_CHAIN.name).len(), 4);
    assert_eq!(rules("mangle", GUEST_TRANSIT_CHAIN.name).len(), 4);
    assert_eq!(
        family_rules(Family::V6, "raw", GUEST_RAW6_CHAIN.name).len(),
        2
    );
    assert_eq!(
        family_rules(Family::V6, "mangle", GUEST_TRANSIT6_CHAIN.name).len(),
        2
    );
    assert_eq!(
        rules("mangle", GUEST_LOCAL_CHAIN.name).len(),
        2 * 6,
        "re-applying must not double the chain"
    );

    let nat = rules("nat", GUEST_NAT_CHAIN.name);
    for iface in ["tap-engr-+", "vh-engr-+"] {
        assert_eq!(
            nat.iter()
                .filter(|l| l.contains(&format!("-i {iface} -p tcp -m tcp --dport 443")))
                .count(),
            1,
            "{iface}: one 443 REDIRECT: {nat:?}"
        );
    }

    cleanup();
}

/// A guest-named interface the re-assert test creates.
const TEST_IFACE: &str = "tap-engr-gnitst";

/// After startup, another component puts an ACCEPT above the owned jump
/// in filter INPUT and FORWARD, flushes the IPv6 chain, and a guest
/// interface gets IPv6 back. One re-assert repairs all of it; the next
/// finds nothing.
#[tokio::test]
#[ignore = "requires Linux + root (CAP_NET_ADMIN); run with sudo on the dev VM"]
async fn reassert_repairs_what_other_components_change() {
    if !require_root() {
        return;
    }
    cleanup();
    let _ = std::process::Command::new("ip")
        .args(["link", "del", TEST_IFACE])
        .output();

    let mut policy = host_startup(Some(9443), Some(5353), None, None)
        .await
        .expect("host_startup");
    assert_eq!(
        reassert_guest_policy(&mut policy).await.expect("reassert"),
        vec![]
    );

    for hook in ["INPUT", "FORWARD"] {
        must_iptables(&format!(
            "-I {hook} 1 -i tap-engr-+ -j ACCEPT -m comment --comment test-other-agent"
        ));
    }
    let flushed = xtables(Family::V6, &["-t", "raw", "-F", GUEST_RAW6_CHAIN.name]);
    assert!(flushed.status.success());
    let added = std::process::Command::new("ip")
        .args(["link", "add", TEST_IFACE, "type", "dummy"])
        .output()
        .expect("ip link add");
    assert!(added.status.success(), "{added:?}");
    std::fs::write(
        format!("/proc/sys/net/ipv6/conf/{TEST_IFACE}/disable_ipv6"),
        b"0",
    )
    .expect("enable IPv6");

    let drift = reassert_guest_policy(&mut policy).await.expect("reassert");
    for want in [
        Drift::JumpNotFirst(&GUEST_INPUT_CHAIN),
        Drift::JumpNotFirst(&GUEST_FORWARD_CHAIN),
        Drift::ChainChanged(&GUEST_RAW6_CHAIN),
        Drift::Ipv6Enabled(TEST_IFACE.to_string()),
    ] {
        assert!(drift.contains(&want), "{want} not in {drift:?}");
    }
    assert_jump_on_top();
    assert_eq!(
        family_rules(Family::V6, "raw", GUEST_RAW6_CHAIN.name).len(),
        2
    );
    assert_eq!(
        std::fs::read_to_string(format!("/proc/sys/net/ipv6/conf/{TEST_IFACE}/disable_ipv6"))
            .expect("read disable_ipv6")
            .trim(),
        "1"
    );
    assert_eq!(
        reassert_guest_policy(&mut policy).await.expect("reassert"),
        vec![]
    );

    let _ = std::process::Command::new("ip")
        .args(["link", "del", TEST_IFACE])
        .output();
    cleanup();
}

/// A node that ran earlier builds carries their rules: the last shape
/// before the owned chains, the first build's per-VM chain, and an owned
/// chain the current policy no longer defines. Beside them are other
/// components' rules. Startup leaves only the current policy and every
/// foreign rule, and a second startup changes nothing.
#[tokio::test]
#[ignore = "requires Linux + root (CAP_NET_ADMIN); run with sudo on the dev VM"]
async fn host_startup_removes_every_rule_an_earlier_build_left() {
    if !require_root() {
        return;
    }
    cleanup();

    for (table, chain) in FOREIGN_CHAINS {
        must_iptables(&format!("-t {table} -N {chain}"));
    }
    for (table, rule) in FOREIGN_RULES {
        let out = restore(Family::V4, table, &[format!("-A {rule}")]);
        assert!(out.status.success(), "{rule}: {out:?}");
    }
    for line in [
        "-I FORWARD 1 -s 10.200.0.0/16 -d 10.200.0.0/16 -j DROP \
         -m comment --comment engram-isolate-vm-vm",
        "-A FORWARD -s 10.200.0.0/16 -d 10.0.0.0/8 -j DROP -m comment --comment engram-host-lan",
        "-A FORWARD -s 10.200.0.0/16 -j DROP -m comment --comment engram-default-deny",
        "-I INPUT 1 -s 10.200.0.0/16 -p tcp --dport 8443 -j ACCEPT \
         -m comment --comment engram-proxy-input",
        "-A INPUT -s 10.200.0.0/16 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT \
         -m comment --comment engram-host-input-established",
        "-A INPUT -s 10.200.0.0/16 -j DROP -m comment --comment engram-host-input",
        "-t nat -A POSTROUTING -s 10.200.0.0/16 ! -d 10.200.0.0/16 -j MASQUERADE \
         -m comment --comment engram-masq",
        "-t nat -A PREROUTING -i tap-engr-+ -p tcp --dport 443 -j REDIRECT --to-ports 9443 \
         -m comment --comment engram-proxy-redirect",
        "-N engram-sb-0123456789ab",
        "-A engram-sb-0123456789ab -m comment --comment engram-sb-0123456789ab-deny -j DROP",
        "-I FORWARD -s 10.200.0.4/30 -j engram-sb-0123456789ab \
         -m comment --comment engram-sb-0123456789ab",
        "-t mangle -N ENGRAM-GUEST-RETIRED",
        "-t mangle -A ENGRAM-GUEST-RETIRED -j RETURN",
        "-t mangle -I INPUT 1 -j ENGRAM-GUEST-RETIRED -m comment --comment engram-guest-isolation",
    ] {
        must_iptables(line);
    }

    for _ in 0..2 {
        host_startup(Some(9443), Some(5353), None, None)
            .await
            .expect("host_startup");
        for family in [Family::V4, Family::V6] {
            for (table, swept) in sweep(family, &save(family)) {
                assert!(swept.chains.is_empty(), "{family:?} {table}: {swept:?}");
                for rule in &swept.rules {
                    assert!(
                        OWNED_CHAINS
                            .iter()
                            .any(|c| c.family == family && is_jump_to(rule, c)),
                        "{family:?} {table}: an earlier build's rule survived: {rule}"
                    );
                }
            }
        }
        assert_jump_on_top();
        for (table, rule) in FOREIGN_RULES {
            let mut argv = vec!["-t", table, "-C"];
            // `-C` takes argv; a quoted comment is one word.
            let words = shell_words(rule);
            argv.extend(words.iter().map(String::as_str));
            let out = iptables(&argv);
            assert!(out.status.success(), "a foreign rule was removed: {rule}");
        }
        for (table, chain) in FOREIGN_CHAINS {
            assert!(
                iptables(&["-t", table, "-S", chain]).status.success(),
                "{chain}"
            );
        }
    }

    cleanup();
}

/// Split a rule on spaces, keeping a double-quoted value as one word.
fn shell_words(rule: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quoted = false;
    for c in rule.chars() {
        match c {
            '"' => quoted = !quoted,
            ' ' if !quoted => {
                if !word.is_empty() {
                    words.push(std::mem::take(&mut word));
                }
            }
            _ => word.push(c),
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
}

/// The warm-path REDIRECT: from inside a per-VM netns, a dial to any
/// address on tcp/443 arrives at the proxy port with the netns SNAT
/// source, and the host-side veth has IPv6 disabled.
#[tokio::test]
#[ignore = "requires Linux + root (CAP_NET_ADMIN + netns); run with sudo on the dev VM"]
async fn host_startup_redirects_warm_path_via_vh_engr() {
    use std::time::Duration;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    if !require_root() {
        return;
    }
    cleanup();

    // An unusual port, so an accept on it came from the REDIRECT.
    let proxy_port: u16 = 28443;

    host_startup(Some(proxy_port), Some(5353), None, None)
        .await
        .expect("host_startup");

    let listener = TcpListener::bind(("0.0.0.0", proxy_port))
        .await
        .expect("bind proxy listener");

    let sandbox_id = SandboxId::new();
    let bake_cidr = VmCidr::new("10.200.0.0".parse().unwrap());
    let tap_name = tap_name_for(sandbox_id);
    let allocator = Mutex::new(NetworkAllocator::new("10.200.0.0".parse().unwrap()));
    let setup = provision_netns(sandbox_id, bake_cidr, &tap_name, &allocator)
        .await
        .expect("provision_netns");
    let (veth_host, _) = veth_names_for(sandbox_id);
    let veth_ipv6 =
        std::fs::read_to_string(format!("/proc/sys/net/ipv6/conf/{veth_host}/disable_ipv6"));

    // A TEST-NET (RFC 5737) address: no real host owns it, and the
    // REDIRECT catches every dport 443.
    let netns = netns_name_for(sandbox_id);
    let dialer = tokio::process::Command::new("ip")
        .args([
            "netns",
            "exec",
            &netns,
            "bash",
            "-c",
            "exec 3<>/dev/tcp/192.0.2.42/443 && head -c 0 <&3",
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn ip netns exec");

    let accept_res = tokio::time::timeout(Duration::from_secs(5), listener.accept()).await;

    // Clean up first so the kernel state doesn't leak into other
    // tests, then assert on the result.
    let _ = dialer.id().map(|pid| {
        let _ = std::process::Command::new("kill")
            .arg(pid.to_string())
            .output();
    });
    teardown_netns(&setup, &allocator).await;
    cleanup();

    assert_eq!(
        veth_ipv6.expect("read veth disable_ipv6").trim(),
        "1",
        "the host-side veth must carry no IPv6",
    );
    let (mut stream, peer) = accept_res
        .expect("REDIRECT did not deliver the netns dial to the proxy port within 5s")
        .expect("listener accept");
    let peer_ip = match peer {
        std::net::SocketAddr::V4(v4) => *v4.ip(),
        std::net::SocketAddr::V6(_) => panic!("expected IPv4 peer"),
    };
    assert_eq!(
        peer_ip,
        setup.snat_cidr.guest(),
        "the redirected connection's source must be the netns SNAT slot",
    );
    let mut buf = [0u8; 64];
    let _ = tokio::time::timeout(Duration::from_millis(100), stream.read(&mut buf)).await;
}

/// `ip netns exec <ns> <args…>` stdout; requires success.
fn in_netns(ns: &str, args: &[&str]) -> String {
    let out = std::process::Command::new("ip")
        .args(["netns", "exec", ns])
        .args(args)
        .output()
        .expect("spawn ip netns exec");
    assert!(
        out.status.success(),
        "ip netns exec {ns} {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).expect("utf8")
}

/// `-A` lines of an `iptables -S` or restore text.
fn append_lines(s: &str) -> Vec<String> {
    s.lines()
        .filter(|l| l.starts_with("-A "))
        .map(str::to_string)
        .collect()
}

/// A netns that an earlier build made (no FORWARD filter, IPv6 on) gets
/// the current filter and loses IPv6 at reattach; its SNAT stays, and a
/// second pass changes nothing.
#[tokio::test]
#[ignore = "requires Linux + root (CAP_NET_ADMIN + netns); run with sudo on the dev VM"]
async fn harden_reattached_netns_applies_the_current_policy() {
    if !require_root() {
        return;
    }
    let sandbox_id = SandboxId::new();
    let bake_cidr = VmCidr::new("10.200.0.0".parse().unwrap());
    let tap_name = tap_name_for(sandbox_id);
    // A pool apart from the other tests' 10.200.0.0, so a parallel test
    // never gets the same SNAT slot.
    let allocator = Mutex::new(NetworkAllocator::new("10.201.0.0".parse().unwrap()));
    let setup = provision_netns(sandbox_id, bake_cidr, &tap_name, &allocator)
        .await
        .expect("provision_netns");
    let ns = setup.netns_name.clone();

    in_netns(&ns, &["iptables", "-F", "FORWARD"]);
    in_netns(
        &ns,
        &["sysctl", "-q", "-w", "net.ipv6.conf.all.disable_ipv6=0"],
    );
    let tap_ipv6 = format!("net.ipv6.conf.{tap_name}.disable_ipv6");
    in_netns(&ns, &["sysctl", "-q", "-w", &format!("{tap_ipv6}=0")]);

    let first = harden_reattached_netns(&setup).await;
    let forward_once = in_netns(&ns, &["iptables", "-S", "FORWARD"]);
    let second = harden_reattached_netns(&setup).await;
    let forward = in_netns(&ns, &["iptables", "-S", "FORWARD"]);
    let nat = in_netns(&ns, &["iptables", "-t", "nat", "-S", "POSTROUTING"]);
    let ipv6 = in_netns(&ns, &["sysctl", "-n", &tap_ipv6]);
    teardown_netns(&setup, &allocator).await;

    first.expect("first harden");
    second.expect("second harden");
    // `iptables -S` adds `-m tcp`/`-m udp` to port matches, so compare
    // the rule count and the closing DROP, which carry the property.
    let want = append_lines(&netns_filter_script(&tap_name, bake_cidr.guest()));
    assert_eq!(
        append_lines(&forward_once).len(),
        want.len(),
        "{forward_once}"
    );
    assert_eq!(forward, forward_once, "a second pass must change nothing");
    assert_eq!(
        append_lines(&forward).last(),
        Some(&format!("-A FORWARD -i {tap_name} -j DROP")),
    );
    let snat = format!("--to-source {}", setup.snat_cidr.guest());
    assert_eq!(nat.matches(&snat).count(), 1, "SNAT kept once: {nat}");
    assert_eq!(ipv6.trim(), "1", "the TAP must carry no IPv6");
}
