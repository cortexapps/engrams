//! Shared TLS fixture for the Firecracker and VZ proxy tests.
use parking_lot::Mutex;
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, IsCa, Issuer, KeyPair,
    KeyUsagePurpose, SanType,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::ServerConfig;
use std::{
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tokio_rustls::TlsAcceptor;
/// SNI / Host the test uses for the fake upstream. `.invalid` is
/// reserved by RFC 2606 for test/dummy use; real DNS will never
/// resolve it. We seed `/etc/hosts` in the guest so curl can dial
/// it (any IP works — iptables REDIRECT catches all 443).
pub const TEST_HOST: &str = "engram-test.invalid";

/// The value of the session's injected header. Only the host holds it.
pub const INJECTED_VALUE: &str = "Basic ZTJlLWluamVjdGVkLXZhbHVl";

/// Capture complete requests and serve the corresponding fixture responses.
/// The test creates a private CA and gives only that CA to the proxy. This
/// preserves the production certificate-verification path without network
/// access or a public certificate.
pub async fn fake_upstream(captured: Arc<Mutex<Vec<u8>>>) -> (SocketAddr, rustls::RootCertStore) {
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.distinguished_name = {
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, "Engrams proxy e2e test CA");
        dn
    };
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let ca_key = KeyPair::generate().unwrap();
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();

    let mut params = CertificateParams::new(vec![TEST_HOST.to_string()]).unwrap();
    params.distinguished_name = {
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, TEST_HOST);
        dn
    };
    params.subject_alt_names = vec![SanType::DnsName(TEST_HOST.try_into().unwrap())];
    let kp = KeyPair::generate().unwrap();
    let cert = params
        .signed_by(&kp, &Issuer::from_params(&ca_params, &ca_key))
        .unwrap();
    let cert_der = CertificateDer::from(cert.der().to_vec());
    let ca_der = CertificateDer::from(ca_cert.der().to_vec());
    let key_der: PrivateKeyDer<'static> =
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(kp.serialize_der()));
    let cfg = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![cert_der, ca_der.clone()], key_der)
        .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(cfg));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let captured = captured.clone();
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(stream).await else {
                    return;
                };
                let mut buf = [0u8; 8192];
                let mut len = 0;
                let request = loop {
                    let Ok(n) = tls.read(&mut buf[len..]).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    len += n;
                    let Ok(text) = std::str::from_utf8(&buf[..len]) else {
                        return;
                    };
                    if let Some((head, body)) = text.split_once("\r\n\r\n") {
                        let size = head
                            .lines()
                            .filter_map(|line| line.split_once(':'))
                            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                            .and_then(|(_, v)| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if body.len() >= size {
                            break text;
                        }
                    }
                };
                captured.lock().extend_from_slice(request.as_bytes());
                let body = reply(request);
                let response=format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                let _ = tls.write_all(response.as_bytes()).await;
                let _ = tls.shutdown().await;
            });
        }
    });
    let mut roots = rustls::RootCertStore::empty();
    roots.add(ca_der).unwrap();
    (addr, roots)
}

fn reply(request: &str) -> &'static str {
    let path = request.split_ascii_whitespace().nth(1).unwrap_or_default();
    if path == "/v1/test" {
        return "OK";
    }
    let credential = request.lines().any(|line| {
        line.split_once(':').is_some_and(|(name, value)| {
            name.eq_ignore_ascii_case("X-Session-Credential") && value.trim() == INJECTED_VALUE
        })
    });
    if (path == "/public") == credential {
        return "wrong authentication";
    }
    if path == "/api" {
        return "api-success";
    }
    if request.contains("tools/list") {
        return r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"find","inputSchema":{"type":"object"}},{"name":"remove","inputSchema":{"type":"object"}}]}}"#;
    }
    if request.contains("tools/call") && request.contains("find") {
        return r#"{"jsonrpc":"2.0","id":2,"result":{"content":[],"structuredContent":{"value":"call-success"}}}"#;
    }
    "unexpected request"
}

pub fn policy(
    session_id: engram_core::SessionId,
    sandbox_id: engram_core::SandboxId,
    guest_ip: Ipv4Addr,
) -> engram_egress_proxy::SessionState {
    use engram_egress_proxy::{
        registry::GateEntry, HostList, InjectEntry, RefreshableCred, RequestPolicy, SessionState,
    };
    let allow = || HostList::from_manifest(&[TEST_HOST.into()], &[]).unwrap();
    let rule = |path: &str| RequestPolicy {
        methods: vec!["POST".into()],
        path_globs: vec![path.into()],
        graphql: None,
        mcp_tool: (path != "/api").then(|| "find".into()),
    };
    SessionState {
        session_id,
        sandbox_id,
        guest_ip,
        network_allow: HostList::empty(),
        allow_all: false,
        secrets: vec![],
        gates: vec![GateEntry {
            allow: allow(),
            policy: rule("/public"),
        }],
        injects: ["/private", "/api"]
            .into_iter()
            .map(|path| InjectEntry {
                header_name: "X-Session-Credential".into(),
                header_template: "{}".into(),
                allow: allow(),
                policy: rule(path),
                mint_source: None,
                purpose: Default::default(),
                cred: RefreshableCred::new(INJECTED_VALUE.into(), None),
            })
            .collect(),
        observes: vec![],
        guest_services: vec![],
        tunnels: vec![],
        apps: vec![],
    }
}

pub const SCRIPT: &str = r#"
set -eu
if ! command -v curl >/dev/null; then
    echo '1.2.3.4 engram-test.invalid' >> /etc/hosts
fi
post() {
    url="https://engram-test.invalid/$1"
    echo "MCP request $1 ($3)" >&2
    if command -v curl >/dev/null; then
        curl -sS --max-time 5 --resolve engram-test.invalid:443:1.2.3.4 \
            -H 'Content-Type: application/json' --data "$2" \
            -w ' status=%{http_code}%{stderr} tcp=%{time_connect} tls=%{time_appconnect} first_byte=%{time_starttransfer}\n' "$url"
    else
        wget --no-check-certificate -T 5 -S -O - --header='Content-Type: application/json' --post-data="$2" "$url" 2>&1
    fi
}
list='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
call='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"find"}}'
denied='{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"remove"}}'
for path in public private; do
    inventory=$(post "$path" "$list" list)
    case "$inventory" in *remove*) exit 2;; *find*) ;; *) exit 3;; esac
    result=$(post "$path" "$call" call)
    case "$result" in *call-success*) ;; *) exit 4;; esac
    failure=$(post "$path" "$denied" deny || true)
    case "$failure" in *403*) ;; *) exit 5;; esac
    echo "$path verified"
done
stdio() {
    read -r request
    [ "$request" = "$call" ]
    if [ "$1" = api ]; then
        [ "$TOKEN" = placeholder ]
        result=$(post api '{}' stdio)
        case "$result" in *api-success*) ;; *) exit 6;; esac
    fi
    echo '{"jsonrpc":"2.0","id":2,"result":{"content":[]}}'
}
printf '%s\n' "$call" | stdio local
printf '%s\n' "$call" | TOKEN=placeholder stdio api
echo 'stdio verified'
"#;

pub fn check(out: &str, captured: &[u8]) {
    for expected in ["public verified", "private verified", "stdio verified"] {
        assert!(out.contains(expected), "missing {expected}");
    }
    assert!(!out.contains(INJECTED_VALUE));
    let requests = String::from_utf8_lossy(captured);
    assert!(!requests.contains("remove"));
    assert_eq!(requests.matches("POST /public ").count(), 2);
    assert_eq!(requests.matches("POST /private ").count(), 2);
    assert_eq!(requests.matches("POST /api ").count(), 1);
}
