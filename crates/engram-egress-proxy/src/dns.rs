//! DNS proxy that applies each guest's hostname policy to one question per query.
//! UDP queries use random, unique upstream IDs; replies restore the guest's original ID.
//! TCP queries use a separate upstream connection for each exchange.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use hickory_proto::op::{Message, MessageType, Query, ResponseCode};
use hickory_proto::serialize::binary::BinDecodable;
use parking_lot::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};

use crate::registry::{Registry, SessionState};

/// Default upstream DNS resolver. Cloudflare's public anycast.
pub const DEFAULT_UPSTREAM: &str = "1.1.1.1:53";

/// How long we'll wait on an upstream UDP response before reaping
/// the pending-entry. RFC 1035 doesn't define a timeout; 5s matches
/// what glibc's resolver does before retrying.
const UDP_UPSTREAM_TIMEOUT: Duration = Duration::from_secs(5);

/// Deadline for one upstream TCP exchange, connect through response.
const TCP_UPSTREAM_TIMEOUT: Duration = Duration::from_secs(10);

/// Max DNS message size we'll buffer. EDNS bumps the typical 512
/// limit; 4 KiB is what most resolvers advertise.
const MAX_DGRAM: usize = 4096;

/// Spawn the UDP/53 DNS proxy. Reads queries off `socket`, decides
/// allow/deny per `registry`, forwards allowed queries to
/// `upstream_addr`, and ships the response back to the original
/// guest. Returns only on listener error.
pub async fn serve_udp(
    socket: Arc<UdpSocket>,
    registry: Arc<Registry>,
    upstream_addr: SocketAddr,
) -> std::io::Result<()> {
    // A shared socket carries queries with distinct upstream transaction IDs.
    let upstream = Arc::new(UdpSocket::bind("0.0.0.0:0").await?);
    tracing::info!(
        listen = %socket.local_addr()?,
        upstream = %upstream_addr,
        "engram-egress-proxy DNS/udp serving",
    );
    let pending = Arc::new(Mutex::new(PendingQueries::default()));

    // Demux loop: read upstream responses, look up the original
    // peer by message ID, send the bytes back. One task for the
    // whole proxy; per-query state lives in `pending`.
    let demux_upstream = upstream.clone();
    let demux_pending = pending.clone();
    let demux_socket = socket.clone();
    tokio::spawn(async move {
        let mut buf = vec![0u8; MAX_DGRAM];
        loop {
            let (n, src) = match demux_upstream.recv_from(&mut buf).await {
                Ok(p) => p,
                Err(e) => {
                    tracing::warn!(error = %e, "upstream DNS recv failed; demux halting");
                    return;
                }
            };
            let peer = demux_pending
                .lock()
                .accept_response(&mut buf[..n], src, upstream_addr);
            if let Some(peer) = peer {
                let _ = demux_socket.send_to(&buf[..n], peer).await;
            }
        }
    });

    let mut buf = vec![0u8; MAX_DGRAM];
    loop {
        let (n, peer) = socket.recv_from(&mut buf).await?;
        let pkt = buf[..n].to_vec();
        let registry = registry.clone();
        let upstream = upstream.clone();
        let pending = pending.clone();
        let socket = socket.clone();
        tokio::spawn(async move {
            handle_udp(
                pkt,
                peer,
                registry,
                socket,
                upstream,
                pending,
                upstream_addr,
            )
            .await;
        });
    }
}

type PendingMap = Arc<Mutex<PendingQueries>>;

struct PendingQuery {
    peer: SocketAddr,
    guest_id: u16,
    question: Query,
}

static SECURE_RANDOM: LazyLock<&'static dyn rustls::crypto::SecureRandom> =
    LazyLock::new(|| rustls::crypto::ring::default_provider().secure_random);

/// Upper bound on one guest's in-flight UDP queries, so one guest cannot
/// use all 65536 upstream IDs and deny DNS to the other guests on the host.
const MAX_PENDING_PER_GUEST: usize = 1024;

#[derive(Default)]
struct PendingQueries {
    entries: HashMap<u16, Arc<PendingQuery>>,
    per_guest: HashMap<IpAddr, usize>,
}

impl PendingQueries {
    /// Allocate an unpredictable upstream ID. An off-path sender must guess
    /// it (and the source port) to forge a reply.
    fn insert(&mut self, peer: SocketAddr, query: &Message) -> Option<(u16, Arc<PendingQuery>)> {
        let mut start = [0u8; 2];
        SECURE_RANDOM.fill(&mut start).ok()?;
        self.insert_from(u16::from_be_bytes(start), peer, query)
    }

    /// Take the first free ID at or after `start`.
    fn insert_from(
        &mut self,
        start: u16,
        peer: SocketAddr,
        query: &Message,
    ) -> Option<(u16, Arc<PendingQuery>)> {
        let question = query.queries().first()?.clone();
        if self.entries.len() > usize::from(u16::MAX)
            || self.per_guest.get(&peer.ip()).copied().unwrap_or(0) >= MAX_PENDING_PER_GUEST
        {
            return None;
        }
        let mut id = start;
        while self.entries.contains_key(&id) {
            id = id.wrapping_add(1);
        }
        let entry = Arc::new(PendingQuery {
            peer,
            guest_id: query.id(),
            question,
        });
        self.entries.insert(id, entry.clone());
        *self.per_guest.entry(peer.ip()).or_default() += 1;
        Some((id, entry))
    }

    fn remove(&mut self, id: u16) -> Option<Arc<PendingQuery>> {
        let entry = self.entries.remove(&id)?;
        if let std::collections::hash_map::Entry::Occupied(mut count) =
            self.per_guest.entry(entry.peer.ip())
        {
            *count.get_mut() -= 1;
            if *count.get() == 0 {
                count.remove();
            }
        }
        Some(entry)
    }

    fn remove_if_current(&mut self, id: u16, token: &Arc<PendingQuery>) {
        // The token remains alive until its timeout, even after an ID is reused.
        if self
            .entries
            .get(&id)
            .is_some_and(|entry| Arc::ptr_eq(entry, token))
        {
            self.remove(id);
        }
    }

    fn accept_response(
        &mut self,
        packet: &mut [u8],
        source: SocketAddr,
        upstream: SocketAddr,
    ) -> Option<SocketAddr> {
        if source != upstream {
            return None;
        }
        let response = Message::from_bytes(packet).ok()?;
        let entry = self.entries.get(&response.id())?;
        if response.message_type() != MessageType::Response
            || response.queries() != std::slice::from_ref(&entry.question)
        {
            return None;
        }
        let entry = self.remove(response.id())?;
        packet[..2].copy_from_slice(&entry.guest_id.to_be_bytes());
        Some(entry.peer)
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_udp(
    mut pkt: Vec<u8>,
    peer: SocketAddr,
    registry: Arc<Registry>,
    socket: Arc<UdpSocket>,
    upstream: Arc<UdpSocket>,
    pending: PendingMap,
    upstream_addr: SocketAddr,
) {
    let query = match Message::from_bytes(&pkt) {
        Ok(m) => m,
        Err(e) => {
            tracing::debug!(peer = %peer, error = %e, "malformed DNS query; dropping");
            return;
        }
    };
    let guest_ip = match peer.ip() {
        IpAddr::V4(v4) => v4,
        IpAddr::V6(_) => return,
    };
    match decide(&registry, guest_ip, &query) {
        Decision::Allow => {
            let allocation = pending.lock().insert(peer, &query);
            let Some((id, token)) = allocation else {
                let response = build_response(&query, ResponseCode::ServFail);
                if let Ok(bytes) = response.to_vec() {
                    let _ = socket.send_to(&bytes, peer).await;
                }
                return;
            };
            pkt[..2].copy_from_slice(&id.to_be_bytes());
            if let Err(e) = upstream.send_to(&pkt, upstream_addr).await {
                tracing::debug!(
                    peer = %peer, error = %e,
                    "upstream DNS send failed",
                );
                pending.lock().remove_if_current(id, &token);
                return;
            }
            // Reaper: if upstream never replies, drop the pending
            // entry so it doesn't leak. The guest will time out and
            // retry on its own.
            let pending_for_reap = pending.clone();
            tokio::spawn(async move {
                tokio::time::sleep(UDP_UPSTREAM_TIMEOUT).await;
                pending_for_reap.lock().remove_if_current(id, &token);
            });
        }
        Decision::Deny(reason) => {
            tracing::debug!(
                peer = %peer,
                qname = ?query.queries().first().map(|q| q.name().to_utf8()),
                reason = ?reason,
                "DNS query denied",
            );
            let resp = build_response(&query, reason.response_code());
            let bytes = match resp.to_vec() {
                Ok(b) => b,
                Err(e) => {
                    tracing::warn!(peer = %peer, error = %e, "encode DNS denial failed");
                    return;
                }
            };
            let _ = socket.send_to(&bytes, peer).await;
        }
    }
}

/// Spawn the TCP/53 DNS proxy. DNS-over-TCP is the fallback when a
/// UDP response sets TC=1. Without this listener, dropping the
/// iptables `ACCEPT VM→1.1.1.1 tcp/53` rule would mean any
/// >512-byte response just fails — clients can't retry.
pub async fn serve_tcp(
    listener: TcpListener,
    registry: Arc<Registry>,
    upstream_addr: SocketAddr,
) -> std::io::Result<()> {
    tracing::info!(
        listen = %listener.local_addr()?,
        upstream = %upstream_addr,
        "engram-egress-proxy DNS/tcp serving",
    );
    loop {
        let (stream, peer) = listener.accept().await?;
        let registry = registry.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_tcp(stream, peer, registry, upstream_addr).await {
                tracing::debug!(peer = %peer, error = %e, "TCP DNS exchange ended with error");
            }
        });
    }
}

async fn handle_tcp(
    mut stream: TcpStream,
    peer: SocketAddr,
    registry: Arc<Registry>,
    upstream_addr: SocketAddr,
) -> std::io::Result<()> {
    let guest_ip = match peer.ip() {
        IpAddr::V4(v4) => v4,
        IpAddr::V6(_) => return Ok(()),
    };
    loop {
        // RFC 1035 §4.2.2: 2-byte length prefix in network order.
        let mut len_buf = [0u8; 2];
        if stream.read_exact(&mut len_buf).await.is_err() {
            return Ok(()); // Clean close.
        }
        let msg_len = u16::from_be_bytes(len_buf) as usize;
        if msg_len == 0 || msg_len > MAX_DGRAM {
            return Ok(());
        }
        let mut msg_buf = vec![0u8; msg_len];
        stream.read_exact(&mut msg_buf).await?;

        let query = match Message::from_bytes(&msg_buf) {
            Ok(m) => m,
            Err(e) => {
                tracing::debug!(peer = %peer, error = %e, "malformed TCP DNS query");
                return Ok(());
            }
        };
        match decide(&registry, guest_ip, &query) {
            Decision::Allow => {
                let resp = forward_tcp(&msg_buf, upstream_addr).await?;
                let len = u16::try_from(resp.len()).map_err(std::io::Error::other)?;
                stream.write_all(&len.to_be_bytes()).await?;
                stream.write_all(&resp).await?;
                stream.flush().await?;
            }
            Decision::Deny(reason) => {
                let resp = build_response(&query, reason.response_code());
                let bytes = resp
                    .to_vec()
                    .map_err(|e| std::io::Error::other(format!("encode DNS denial: {e}")))?;
                let len = u16::try_from(bytes.len()).map_err(std::io::Error::other)?;
                stream.write_all(&len.to_be_bytes()).await?;
                stream.write_all(&bytes).await?;
                stream.flush().await?;
            }
        }
    }
}

async fn forward_tcp(query_bytes: &[u8], upstream_addr: SocketAddr) -> std::io::Result<Vec<u8>> {
    tokio::time::timeout(
        TCP_UPSTREAM_TIMEOUT,
        exchange_tcp(query_bytes, upstream_addr),
    )
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "upstream DNS timeout"))?
}

async fn exchange_tcp(query_bytes: &[u8], upstream_addr: SocketAddr) -> std::io::Result<Vec<u8>> {
    let mut up = TcpStream::connect(upstream_addr).await?;
    let len = u16::try_from(query_bytes.len()).map_err(std::io::Error::other)?;
    up.write_all(&len.to_be_bytes()).await?;
    up.write_all(query_bytes).await?;
    up.flush().await?;
    let mut resp_len_buf = [0u8; 2];
    up.read_exact(&mut resp_len_buf).await?;
    let resp_len = u16::from_be_bytes(resp_len_buf) as usize;
    if resp_len == 0 || resp_len > MAX_DGRAM {
        return Err(std::io::Error::other(format!(
            "upstream DNS response length out of range: {resp_len}",
        )));
    }
    let mut resp = vec![0u8; resp_len];
    up.read_exact(&mut resp).await?;
    Ok(resp)
}

#[derive(Debug)]
enum Decision {
    Allow,
    Deny(DenyReason),
}

#[derive(Debug)]
enum DenyReason {
    UnknownGuest,
    InvalidQuestionCount,
    NotInAllowList,
}

impl DenyReason {
    fn response_code(&self) -> ResponseCode {
        match self {
            Self::InvalidQuestionCount => ResponseCode::FormErr,
            Self::UnknownGuest | Self::NotInAllowList => ResponseCode::NXDomain,
        }
    }
}

fn decide(registry: &Registry, guest_ip: Ipv4Addr, query: &Message) -> Decision {
    let [q] = query.queries() else {
        return Decision::Deny(DenyReason::InvalidQuestionCount);
    };
    let Some(state) = registry.lookup(guest_ip) else {
        return Decision::Deny(DenyReason::UnknownGuest);
    };
    let qname = q
        .name()
        .to_utf8()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if name_allowed(&state, &qname) {
        Decision::Allow
    } else {
        Decision::Deny(DenyReason::NotInAllowList)
    }
}

/// Apply the same host reachability rules as the TCP proxy.
fn name_allowed(state: &SessionState, qname: &str) -> bool {
    if state.managed_deny.as_ref().is_some_and(|p| p.denies(qname)) {
        return false;
    }
    // A sibling app stays on the host. Only managed denies take precedence.
    if crate::app_relay::own_app_port(&state.apps, qname).is_some() {
        return true;
    }
    if crate::google_denylist::denies_host(qname) {
        return false;
    }
    if state.allow_all || state.network_allow.matches(qname) {
        return true;
    }
    state.secrets.iter().any(|s| s.allow.matches(qname))
        || state.injects.iter().any(|i| i.allow.matches(qname))
        || state.observes.iter().any(|o| o.allow.matches(qname))
}

fn build_response(query: &Message, code: ResponseCode) -> Message {
    let mut resp = Message::new();
    resp.set_id(query.id());
    resp.set_message_type(MessageType::Response);
    resp.set_op_code(query.op_code());
    resp.set_recursion_desired(query.recursion_desired());
    resp.set_recursion_available(true);
    resp.set_response_code(code);
    for q in query.queries() {
        resp.add_query(q.clone());
    }
    // Echo EDNS OPT if the query carried one — clients use the
    // version/flags field of OPT for capability negotiation.
    if let Some(edns) = query.extensions() {
        resp.set_edns(edns.clone());
    }
    resp
}

/// Bounded private DNS exchange. Uses the ordinary name policy and codec;
/// no detached demux/reaper can deliver after the allocation lease ends.
pub async fn resolve_private(
    bytes: &[u8],
    state: &SessionState,
    upstream: SocketAddr,
) -> std::io::Result<Vec<u8>> {
    if bytes.len() > MAX_DGRAM {
        return Err(std::io::Error::other("DNS query too large"));
    }
    let query = Message::from_bytes(bytes).map_err(std::io::Error::other)?;
    if query.message_type() != MessageType::Query || query.queries().len() != 1 {
        return Err(std::io::Error::other("invalid DNS query"));
    }
    let name = query.queries()[0]
        .name()
        .to_utf8()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if !name_allowed(state, &name) {
        return build_response(&query, ResponseCode::NXDomain)
            .to_vec()
            .map_err(std::io::Error::other);
    }
    let response = forward_tcp(bytes, upstream).await?;
    let parsed = Message::from_bytes(&response).map_err(std::io::Error::other)?;
    if parsed.id() != query.id()
        || parsed.message_type() != MessageType::Response
        || parsed.queries() != query.queries()
    {
        return Err(std::io::Error::other("invalid DNS reply"));
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::HostList;
    use crate::registry::SessionState;
    use engram_core::SessionId;
    use hickory_proto::op::Query;
    use hickory_proto::rr::{Name, RecordType};
    use std::str::FromStr;

    fn make_query(name: &str, rtype: RecordType) -> Message {
        let mut q = Message::new();
        q.set_id(0x4242);
        q.set_message_type(MessageType::Query);
        q.set_recursion_desired(true);
        let qname = Name::from_str(name).unwrap();
        q.add_query(Query::query(qname, rtype));
        q
    }

    fn registry_with(state: SessionState) -> Arc<Registry> {
        let r = Arc::new(Registry::new());
        r.register(state);
        r
    }

    fn local_registry() -> Arc<Registry> {
        registry_with(SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: Ipv4Addr::LOCALHOST,
            allow_all: false,
            network_allow: HostList::from_manifest(&[], &["*.allowed.example".into()]).unwrap(),
            secrets: Vec::new(),
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        })
    }

    #[tokio::test]
    async fn private_dns_rejects_managed_names_before_wildcard_allow() {
        let mut state = (*local_registry().lookup(Ipv4Addr::LOCALHOST).unwrap()).clone();
        state.managed_deny = Some(
            engram_core::types::managed_deny::ManagedDenyPolicy::new(
                1,
                ["mcp.allowed.example".into()],
            )
            .unwrap(),
        );
        let query = make_query("MCP.allowed.example.", RecordType::A);
        let reply = resolve_private(
            &query.to_vec().unwrap(),
            &state,
            "127.0.0.1:0".parse().unwrap(),
        )
        .await
        .unwrap();
        let answer = Message::from_bytes(&reply).unwrap();
        assert_eq!(answer.id(), query.id());
        assert_eq!(answer.queries(), query.queries());
        assert_eq!(answer.response_code(), ResponseCode::NXDomain);
    }

    #[test]
    fn same_guest_id_maps_to_distinct_pending_replies() {
        let mut pending = PendingQueries::default();
        let first = make_query("a.allowed.example.", RecordType::A);
        let second = make_query("b.allowed.example.", RecordType::AAAA);
        let first_peer = "10.200.0.2:1234".parse().unwrap();
        let second_peer = "10.200.0.6:1234".parse().unwrap();
        let upstream = "1.1.1.1:53".parse().unwrap();
        let (first_id, _) = pending.insert(first_peer, &first).unwrap();
        let (second_id, _) = pending.insert(second_peer, &second).unwrap();
        assert_ne!(first_id, second_id);
        for (id, peer, query) in [
            (second_id, second_peer, second),
            (first_id, first_peer, first),
        ] {
            let mut response = build_response(&query, ResponseCode::NoError);
            response.set_id(id);
            let mut bytes = response.to_vec().unwrap();
            assert_eq!(
                pending.accept_response(&mut bytes, upstream, upstream),
                Some(peer)
            );
            let response = Message::from_bytes(&bytes).unwrap();
            assert_eq!(response.id(), query.id());
            assert_eq!(response.queries(), query.queries());
        }
        assert!(pending.entries.is_empty());
    }

    #[test]
    fn question_count_is_checked_before_the_allow_list() {
        let registry = local_registry();
        let mut query = make_query("a.allowed.example.", RecordType::A);
        assert!(matches!(
            decide(&registry, Ipv4Addr::LOCALHOST, &query),
            Decision::Allow
        ));
        query.add_query(Query::query(
            Name::from_str("denied.example.").unwrap(),
            RecordType::A,
        ));
        for query in [Message::new(), query] {
            let parsed = Message::from_bytes(&query.to_vec().unwrap()).unwrap();
            let Decision::Deny(reason) = decide(&registry, Ipv4Addr::LOCALHOST, &parsed) else {
                panic!("invalid question count must be denied");
            };
            assert!(matches!(reason, DenyReason::InvalidQuestionCount));
            assert_eq!(
                build_response(&parsed, reason.response_code()).response_code(),
                ResponseCode::FormErr
            );
        }
    }

    #[test]
    fn reaper_cannot_remove_a_reused_transaction_id() {
        let mut pending = PendingQueries::default();
        let query = make_query("a.allowed.example.", RecordType::A);
        let peer = "127.0.0.1:1234".parse().unwrap();
        let (id, old) = pending.insert_from(7, peer, &query).unwrap();
        pending.remove_if_current(id, &old);
        let (new_id, new) = pending.insert_from(7, peer, &query).unwrap();
        assert_eq!(id, new_id);
        pending.remove_if_current(id, &old);
        assert!(Arc::ptr_eq(pending.entries.get(&id).unwrap(), &new));
        pending.remove_if_current(id, &new);
        assert!(pending.entries.is_empty());
        assert!(pending.per_guest.is_empty());
    }

    #[test]
    fn allocation_skips_taken_ids_and_wraps() {
        let mut pending = PendingQueries::default();
        let query = make_query("a.allowed.example.", RecordType::A);
        let ids: Vec<u16> = (0..3)
            .map(|index| {
                let peer = SocketAddr::from(([10, 200, 0, index], 53));
                pending.insert_from(u16::MAX, peer, &query).unwrap().0
            })
            .collect();
        assert_eq!(ids, [u16::MAX, 0, 1]);
    }

    #[test]
    fn one_guest_cannot_take_every_transaction_id() {
        let mut pending = PendingQueries::default();
        let query = make_query("a.allowed.example.", RecordType::A);
        let greedy = "10.200.0.2:1234".parse().unwrap();
        let (first_id, first) = pending.insert(greedy, &query).unwrap();
        for _ in 1..MAX_PENDING_PER_GUEST {
            assert!(pending.insert(greedy, &query).is_some());
        }
        assert!(pending.insert(greedy, &query).is_none());
        assert!(pending
            .insert("10.200.0.6:1234".parse().unwrap(), &query)
            .is_some());
        pending.remove_if_current(first_id, &first);
        assert!(pending.insert(greedy, &query).is_some());
    }

    #[test]
    fn unexpected_dns_replies_do_not_consume_pending_queries() {
        let mut pending = PendingQueries::default();
        let query = make_query("a.allowed.example.", RecordType::A);
        let peer = "127.0.0.1:1234".parse().unwrap();
        let upstream = "127.0.0.1:53".parse().unwrap();
        let (id, _) = pending.insert(peer, &query).unwrap();
        let mut response = build_response(&query, ResponseCode::NoError);
        response.set_id(id);
        let bytes = response.to_vec().unwrap();
        for source in ["127.0.0.2:53", "127.0.0.1:54"] {
            assert!(pending
                .accept_response(&mut bytes.clone(), source.parse().unwrap(), upstream)
                .is_none());
        }
        assert!(pending
            .accept_response(&mut [0; 2], upstream, upstream)
            .is_none());
        let mut wrong_question = build_response(
            &make_query("b.allowed.example.", RecordType::A),
            ResponseCode::NoError,
        );
        wrong_question.set_id(id);
        assert!(pending
            .accept_response(&mut wrong_question.to_vec().unwrap(), upstream, upstream)
            .is_none());
        let mut not_a_response = query.clone();
        not_a_response.set_id(id);
        assert!(pending
            .accept_response(&mut not_a_response.to_vec().unwrap(), upstream, upstream)
            .is_none());
        let mut bytes = bytes;
        assert_eq!(
            pending.accept_response(&mut bytes, upstream, upstream),
            Some(peer)
        );
        assert_eq!(Message::from_bytes(&bytes).unwrap().id(), query.id());
        assert!(pending.entries.is_empty());
    }

    #[tokio::test]
    async fn concurrent_guests_with_same_id_receive_their_own_answers() {
        tokio::time::timeout(Duration::from_secs(3), async {
            let upstream = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let proxy = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
            let proxy_addr = proxy.local_addr().unwrap();
            let task = tokio::spawn(serve_udp(
                proxy,
                local_registry(),
                upstream.local_addr().unwrap(),
            ));
            let first = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let second = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let queries = [
                make_query("a.allowed.example.", RecordType::A),
                make_query("b.allowed.example.", RecordType::AAAA),
            ];
            first
                .send_to(&queries[0].to_vec().unwrap(), proxy_addr)
                .await
                .unwrap();
            second
                .send_to(&queries[1].to_vec().unwrap(), proxy_addr)
                .await
                .unwrap();
            let mut buf = [0; MAX_DGRAM];
            let mut forwarded = Vec::new();
            for _ in 0..2 {
                let (n, peer) = upstream.recv_from(&mut buf).await.unwrap();
                forwarded.push((Message::from_bytes(&buf[..n]).unwrap(), peer));
            }
            assert_ne!(forwarded[0].0.id(), forwarded[1].0.id());
            for (query, peer) in forwarded.into_iter().rev() {
                let response = build_response(&query, ResponseCode::NoError);
                upstream
                    .send_to(&response.to_vec().unwrap(), peer)
                    .await
                    .unwrap();
            }
            for (socket, query) in [first, second].iter().zip(&queries) {
                let (n, _) = socket.recv_from(&mut buf).await.unwrap();
                let response = Message::from_bytes(&buf[..n]).unwrap();
                assert_eq!(response.id(), query.id());
                assert_eq!(response.queries(), query.queries());
            }
            task.abort();
        })
        .await
        .expect("both guests receive their own replies");
    }

    #[tokio::test]
    async fn udp_and_tcp_reject_zero_or_multiple_questions() {
        tokio::time::timeout(Duration::from_secs(3), async {
            let registry = local_registry();
            let upstream = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let upstream_addr = upstream.local_addr().unwrap();
            let udp_proxy = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
            let udp_addr = udp_proxy.local_addr().unwrap();
            let udp_task = tokio::spawn(serve_udp(udp_proxy, registry.clone(), upstream_addr));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let tcp_addr = listener.local_addr().unwrap();
            let tcp_task = tokio::spawn(serve_tcp(listener, registry.clone(), upstream_addr));
            let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let mut tcp = TcpStream::connect(tcp_addr).await.unwrap();
            let mut multiple = make_query("a.allowed.example.", RecordType::A);
            multiple.add_query(Query::query(
                Name::from_str("denied.example.").unwrap(),
                RecordType::A,
            ));
            for query in [Message::new(), multiple] {
                assert!(matches!(
                    decide(&registry, Ipv4Addr::LOCALHOST, &query),
                    Decision::Deny(DenyReason::InvalidQuestionCount)
                ));
                let bytes = query.to_vec().unwrap();
                client.send_to(&bytes, udp_addr).await.unwrap();
                let mut buf = [0; MAX_DGRAM];
                let (n, _) = client.recv_from(&mut buf).await.unwrap();
                let response = Message::from_bytes(&buf[..n]).unwrap();
                assert_eq!(response.response_code(), ResponseCode::FormErr);
                assert_eq!(response.id(), query.id());
                tcp.write_all(&u16::try_from(bytes.len()).unwrap().to_be_bytes())
                    .await
                    .unwrap();
                tcp.write_all(&bytes).await.unwrap();
                let len = tcp.read_u16().await.unwrap() as usize;
                tcp.read_exact(&mut buf[..len]).await.unwrap();
                let response = Message::from_bytes(&buf[..len]).unwrap();
                assert_eq!(response.response_code(), ResponseCode::FormErr);
                assert_eq!(response.id(), query.id());
                assert_eq!(
                    upstream.try_recv_from(&mut buf).unwrap_err().kind(),
                    std::io::ErrorKind::WouldBlock
                );
            }
            udp_task.abort();
            tcp_task.abort();
        })
        .await
        .expect("invalid question counts receive immediate errors");
    }

    #[test]
    fn allows_exact_match_in_network_allow() {
        let state = SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: Ipv4Addr::new(10, 200, 0, 2),
            allow_all: false,
            network_allow: HostList::from_manifest(&["api.anthropic.com".into()], &[]).unwrap(),
            secrets: Vec::new(),
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        };
        let reg = registry_with(state);
        let q = make_query("api.anthropic.com.", RecordType::A);
        assert!(matches!(
            decide(&reg, Ipv4Addr::new(10, 200, 0, 2), &q),
            Decision::Allow
        ));
    }

    #[test]
    fn resolves_a_host_reachable_only_through_an_injection() {
        // ADR 0109: a Google host is no longer added to the network allow-list
        // — a failed mint must leave nothing reachable. Reachability rides the
        // injection itself, so resolution has to follow it or the guest cannot
        // look the host up at all.
        let inject = crate::registry::InjectEntry {
            header_name: "authorization".into(),
            header_template: "Bearer {}".into(),
            allow: HostList::from_manifest(&["compute.googleapis.com".into()], &[]).unwrap(),
            policy: crate::registry::RequestPolicy::default(),
            mint_source: None,
            purpose: Default::default(),
            cred: crate::registry::RefreshableCred::new("token".into(), None),
        };
        let state = SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: Ipv4Addr::new(10, 200, 0, 2),
            allow_all: false,
            network_allow: HostList::from_manifest(&[], &[]).unwrap(),
            secrets: Vec::new(),
            injects: vec![inject],
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        };
        let reg = registry_with(state);
        let query = make_query("compute.googleapis.com.", RecordType::A);
        assert!(matches!(
            decide(&reg, Ipv4Addr::new(10, 200, 0, 2), &query),
            Decision::Allow
        ));
    }

    #[test]
    fn refuses_to_resolve_a_credential_exchange_host() {
        let state = SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: Ipv4Addr::new(10, 200, 0, 2),
            allow_all: true,
            network_allow: HostList::from_manifest(&[], &[]).unwrap(),
            secrets: Vec::new(),
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        };
        let reg = registry_with(state);
        for name in ["sts.googleapis.com.", "sts.mtls.googleapis.com."] {
            let query = make_query(name, RecordType::A);
            assert!(
                matches!(
                    decide(&reg, Ipv4Addr::new(10, 200, 0, 2), &query),
                    Decision::Deny(DenyReason::NotInAllowList)
                ),
                "{name}",
            );
        }
    }

    #[test]
    fn allows_wildcard_pattern() {
        let state = SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: Ipv4Addr::new(10, 200, 0, 2),
            allow_all: false,
            network_allow: HostList::from_manifest(&[], &["*.anthropic.com".into()]).unwrap(),
            secrets: Vec::new(),
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        };
        let reg = registry_with(state);
        let q = make_query("api.anthropic.com.", RecordType::A);
        assert!(matches!(
            decide(&reg, Ipv4Addr::new(10, 200, 0, 2), &q),
            Decision::Allow
        ));
    }

    #[test]
    fn denies_unknown_guest_ip() {
        let reg = Arc::new(Registry::new());
        let q = make_query("api.anthropic.com.", RecordType::A);
        assert!(matches!(
            decide(&reg, Ipv4Addr::new(10, 200, 0, 99), &q),
            Decision::Deny(DenyReason::UnknownGuest)
        ));
    }

    #[test]
    fn denies_name_not_in_allow_list() {
        let state = SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: Ipv4Addr::new(10, 200, 0, 2),
            allow_all: false,
            network_allow: HostList::from_manifest(&["api.anthropic.com".into()], &[]).unwrap(),
            secrets: Vec::new(),
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        };
        let reg = registry_with(state);
        let q = make_query("evil.example.com.", RecordType::A);
        assert!(matches!(
            decide(&reg, Ipv4Addr::new(10, 200, 0, 2), &q),
            Decision::Deny(DenyReason::NotInAllowList)
        ));
    }

    #[test]
    fn nxdomain_response_preserves_id_and_question() {
        let q = make_query("evil.example.com.", RecordType::AAAA);
        let resp = build_response(&q, ResponseCode::NXDomain);
        assert_eq!(resp.id(), q.id());
        assert_eq!(resp.message_type(), MessageType::Response);
        assert_eq!(resp.response_code(), ResponseCode::NXDomain);
        assert!(resp.recursion_desired());
        assert!(resp.recursion_available());
        assert_eq!(resp.queries().len(), 1);
        assert_eq!(resp.queries()[0].name(), q.queries()[0].name());
        assert_eq!(resp.queries()[0].query_type(), RecordType::AAAA);
    }

    #[test]
    fn allows_via_secret_allow_list() {
        // A name covered only by a per-secret allow list (not in
        // network_allow) should still resolve, mirroring the TCP
        // path's `Intercept` decision.
        let state = SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: Ipv4Addr::new(10, 200, 0, 2),
            allow_all: false,
            network_allow: HostList::empty(),
            secrets: vec![crate::registry::SecretEntry {
                placeholder: "engram_ph_test".into(),
                real_value: "sk-test".into(),
                allow: HostList::from_manifest(&["api.anthropic.com".into()], &[]).unwrap(),
            }],
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        };
        let reg = registry_with(state);
        let q = make_query("api.anthropic.com.", RecordType::A);
        assert!(matches!(
            decide(&reg, Ipv4Addr::new(10, 200, 0, 2), &q),
            Decision::Allow
        ));
    }

    #[tokio::test]
    async fn udp_end_to_end_allowed_query_round_trips() {
        let upstream = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        // The fake upstream returns an empty successful response.
        let upstream_task = tokio::spawn(async move {
            let mut buf = vec![0u8; MAX_DGRAM];
            let (n, peer) = upstream.recv_from(&mut buf).await.unwrap();
            let query = Message::from_bytes(&buf[..n]).unwrap();
            let mut resp = Message::new();
            resp.set_id(query.id());
            resp.set_message_type(MessageType::Response);
            resp.set_response_code(ResponseCode::NoError);
            for q in query.queries() {
                resp.add_query(q.clone());
            }
            let bytes = resp.to_vec().unwrap();
            upstream.send_to(&bytes, peer).await.unwrap();
        });

        // Bind the proxy on an ephemeral port.
        let proxy_sock = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let proxy_addr = proxy_sock.local_addr().unwrap();
        let registry = Arc::new(Registry::new());
        let client_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client_addr = client_sock.local_addr().unwrap();
        let IpAddr::V4(client_ip) = client_addr.ip() else {
            panic!("client must be v4");
        };
        registry.register(SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: client_ip,
            allow_all: false,
            network_allow: HostList::from_manifest(&["allowed.example.com".into()], &[]).unwrap(),
            secrets: Vec::new(),
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        });
        let proxy_task = tokio::spawn(serve_udp(proxy_sock.clone(), registry, upstream_addr));

        let query = make_query("allowed.example.com.", RecordType::A);
        let q_bytes = query.to_vec().unwrap();
        client_sock.send_to(&q_bytes, proxy_addr).await.unwrap();

        let mut buf = vec![0u8; MAX_DGRAM];
        let (n, _) = tokio::time::timeout(Duration::from_secs(3), client_sock.recv_from(&mut buf))
            .await
            .expect("client receives response")
            .unwrap();
        let resp = Message::from_bytes(&buf[..n]).unwrap();
        assert_eq!(resp.id(), query.id());
        assert_eq!(resp.response_code(), ResponseCode::NoError);
        upstream_task.await.unwrap();
        proxy_task.abort();
    }

    #[tokio::test]
    async fn udp_end_to_end_denied_query_returns_nxdomain() {
        let proxy_sock = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let proxy_addr = proxy_sock.local_addr().unwrap();
        let registry = Arc::new(Registry::new());
        let client_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client_addr = client_sock.local_addr().unwrap();
        let IpAddr::V4(client_ip) = client_addr.ip() else {
            panic!("client must be v4");
        };
        registry.register(SessionState {
            managed_deny: None,
            session_id: SessionId::new(),
            sandbox_id: engram_core::SandboxId::new(),
            guest_ip: client_ip,
            allow_all: false,
            network_allow: HostList::from_manifest(&["allowed.example.com".into()], &[]).unwrap(),
            secrets: Vec::new(),
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: Vec::new(),
            tunnels: Vec::new(),
            apps: Vec::new(),
        });
        // Point upstream at an obviously-dead address so the test
        // can't accidentally succeed by hitting a real resolver.
        let upstream_addr: SocketAddr = "127.0.0.1:1".parse().unwrap();
        let proxy_task = tokio::spawn(serve_udp(proxy_sock.clone(), registry, upstream_addr));

        let query = make_query("evil.example.com.", RecordType::A);
        let q_bytes = query.to_vec().unwrap();
        client_sock.send_to(&q_bytes, proxy_addr).await.unwrap();

        let mut buf = vec![0u8; MAX_DGRAM];
        let (n, _) = tokio::time::timeout(Duration::from_secs(3), client_sock.recv_from(&mut buf))
            .await
            .expect("client receives response")
            .unwrap();
        let resp = Message::from_bytes(&buf[..n]).unwrap();
        assert_eq!(resp.id(), query.id());
        assert_eq!(resp.response_code(), ResponseCode::NXDomain);
        proxy_task.abort();
    }
}
