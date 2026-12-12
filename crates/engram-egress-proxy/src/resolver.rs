//! Resolve upstreams by the SNI hostname through host DNS, then connect to
//! the selected public address. Guest-supplied destination IPs are not trusted.
//! Tests use `StaticResolver` to select local upstream servers explicitly.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpStream;

#[async_trait::async_trait]
pub trait UpstreamResolver: Send + Sync + std::fmt::Debug {
    async fn resolve(&self, host: &str, port: u16) -> Result<SocketAddr, ResolveError>;
}

#[derive(Debug)]
pub enum ResolveError {
    NotFound(String),
    NoGlobalIpv4(String),
    Io(std::io::Error),
}

impl std::fmt::Display for ResolveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound(h) => write!(f, "no addresses for `{h}`"),
            Self::NoGlobalIpv4(h) => write!(f, "no globally routable IPv4 addresses for `{h}`"),
            Self::Io(e) => write!(f, "io: {e}"),
        }
    }
}

impl std::error::Error for ResolveError {}

impl From<std::io::Error> for ResolveError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// Resolve through host DNS and select the first globally routable IPv4 address.
/// IPv6 upstreams are not supported.
#[derive(Debug, Default)]
pub struct SystemResolver;

#[async_trait::async_trait]
impl UpstreamResolver for SystemResolver {
    async fn resolve(&self, host: &str, port: u16) -> Result<SocketAddr, ResolveError> {
        let addrs = tokio::net::lookup_host((host, port)).await?;
        select_global_ipv4(host, addrs)
    }
}

fn select_global_ipv4(
    host: &str,
    addrs: impl IntoIterator<Item = SocketAddr>,
) -> Result<SocketAddr, ResolveError> {
    addrs
        .into_iter()
        .find(|addr| matches!(addr.ip(), IpAddr::V4(ip) if is_global_ipv4(ip)))
        .ok_or_else(|| ResolveError::NoGlobalIpv4(host.to_string()))
}

/// Exclude non-global IANA special-purpose ranges and multicast destinations.
fn is_global_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, d] = ip.octets();
    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_documentation()
        || a == 0
        || a >= 224
        || (a == 100 && (64..=127).contains(&b))
        || (a == 192 && b == 0 && c == 0 && d != 9 && d != 10)
        || (a == 192 && b == 88 && c == 99)
        || (a == 198 && (18..=19).contains(&b)))
}

const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) async fn connect_upstream(addr: SocketAddr) -> std::io::Result<TcpStream> {
    tokio::time::timeout(UPSTREAM_CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| {
            std::io::Error::new(std::io::ErrorKind::TimedOut, "upstream connect timeout")
        })?
}

/// Test / override resolver: returns a fixed SocketAddr per host.
/// Misses fall through to NotFound (no fallback to system DNS — if
/// you've handed the proxy a static map, you've asserted the names
/// it can talk to). Hostnames are matched case-insensitively.
#[derive(Debug, Default)]
pub struct StaticResolver {
    map: HashMap<String, SocketAddr>,
}

impl StaticResolver {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with(mut self, host: impl Into<String>, addr: SocketAddr) -> Self {
        self.map.insert(host.into().to_ascii_lowercase(), addr);
        self
    }
}

#[async_trait::async_trait]
impl UpstreamResolver for StaticResolver {
    async fn resolve(&self, host: &str, _port: u16) -> Result<SocketAddr, ResolveError> {
        self.map
            .get(&host.to_ascii_lowercase())
            .copied()
            .ok_or_else(|| ResolveError::NotFound(host.to_string()))
    }
}

pub fn default_resolver() -> Arc<dyn UpstreamResolver> {
    Arc::new(SystemResolver)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    #[tokio::test]
    async fn static_resolver_returns_mapped_address() {
        let r = StaticResolver::new().with(
            "engram-test.invalid",
            SocketAddr::from_str("127.0.0.1:8443").unwrap(),
        );
        let a = r.resolve("engram-test.invalid", 443).await.unwrap();
        assert_eq!(a.to_string(), "127.0.0.1:8443");
    }

    #[tokio::test]
    async fn static_resolver_is_case_insensitive() {
        let r = StaticResolver::new().with(
            "ExAmPlE.com",
            SocketAddr::from_str("127.0.0.1:9000").unwrap(),
        );
        assert!(r.resolve("EXAMPLE.COM", 443).await.is_ok());
    }

    #[tokio::test]
    async fn static_resolver_unknown_host_is_not_found() {
        let r = StaticResolver::new();
        let err = r.resolve("unknown.invalid", 443).await.unwrap_err();
        assert!(matches!(err, ResolveError::NotFound(_)));
    }

    #[tokio::test]
    async fn system_resolver_rejects_non_global_addresses() {
        for host in [
            "localhost",
            "127.0.0.1",
            "127.255.255.255",
            "169.254.169.254",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "100.64.0.1",
            "100.127.255.255",
            "0.0.0.0",
            "0.1.2.3",
            "192.0.0.8",
            "192.0.0.170",
            "192.0.2.1",
            "192.88.99.2",
            "198.18.0.1",
            "198.19.255.255",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "239.255.255.255",
            "240.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(
                matches!(
                    SystemResolver.resolve(host, 443).await,
                    Err(ResolveError::NoGlobalIpv4(_))
                ),
                "{host}"
            );
        }
    }

    #[tokio::test]
    async fn system_resolver_accepts_global_ipv4() {
        for host in [
            "93.184.216.34",
            "1.1.1.1",
            "100.63.255.255",
            "100.128.0.1",
            "172.15.255.255",
            "172.32.0.1",
            "192.0.0.9",
            "192.0.0.10",
        ] {
            let addr = SystemResolver.resolve(host, 443).await.unwrap();
            assert_eq!(addr, format!("{host}:443").parse().unwrap());
        }
    }

    #[test]
    fn address_selection_skips_private_and_ipv6_results() {
        let addrs = [
            "127.0.0.1:443",
            "[::ffff:93.184.216.34]:443",
            "10.0.0.1:443",
            "93.184.216.34:443",
            "1.1.1.1:443",
        ]
        .map(|a| a.parse().unwrap());
        assert_eq!(select_global_ipv4("example.com", addrs).unwrap(), addrs[3]);
        assert!(matches!(
            select_global_ipv4("example.com", []),
            Err(ResolveError::NoGlobalIpv4(_))
        ));
    }

    #[tokio::test]
    async fn upstream_connect_returns_a_connected_stream() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let stream = connect_upstream(addr).await.unwrap();
        assert_eq!(stream.peer_addr().unwrap(), addr);
    }
}
