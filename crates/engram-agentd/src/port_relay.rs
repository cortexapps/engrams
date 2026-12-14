//! ADR 0066: the in-guest half of the vsock port relay.
//!
//! The host-agent dials this listener ([`PROXY_PORT_VSOCK_PORT`]) once per
//! forwarded browser connection, sends a [`RelayConnect`] naming the guest TCP
//! port, and we dial `target_port` on loopback *inside* the guest and splice raw
//! bytes. That reaches loopback-bound dev servers (Vite, the Tilt UI, `next
//! dev`) that a direct dial_ip dial cannot.
//!
//! BOTH loopback families are tried, IPv4 first — a server told to bind
//! `localhost` under Node 17+ listens on `::1` alone. See [`dial_loopback`].
//!
//! **No head-of-line blocking:** one vsock connection per forwarded TCP
//! connection, one task per connection, no shared state on the data path. The
//! single invariant that preserves this — the accept loop spawns *before* the
//! header read + the (retrying) loopback dial, so one slow/refused target port
//! never blocks other forwarded connections.
//!
//! **Supervised, not fire-and-forget (issue #567).** A Firecracker restore
//! re-kicks the vsock device, which can surface an `accept()` error on this
//! listener — anywhere from one transient blip to the listener never coming
//! back. [`run_port_relay_with`] backs off and retries a transient error,
//! [`run_relay_loop`] escalates (gives up on the listener) after too many
//! errors in a row, and the outer supervisor in `run_port_relay_with`
//! re-`listen()`s and keeps going — including containing a panic inside the
//! accept loop as a `JoinError` rather than letting it take down the whole
//! task. One relay-disabled `return` remains, for a transport that has
//! *never* managed to bind 1030 at all (an old image with no vsock device),
//! matching this module's original best-effort posture for that case.

use std::time::Duration;

use engram_transport::relay::{read_msg, write_msg, RelayAck, RelayConnect, PROXY_PORT_VSOCK_PORT};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;

/// Loopback dial budget. A dev server the agent just launched may open a beat
/// late, so smooth a brief connection-refused window; otherwise fail fast so
/// the host surfaces a clean 502. Mirrors the host-agent's old
/// `PORT_DIAL_DEADLINE`, relocated guest-side.
const DIAL_DEADLINE: Duration = Duration::from_secs(3);
const BACKOFF_START: Duration = Duration::from_millis(100);
const BACKOFF_MAX: Duration = Duration::from_millis(500);

/// Backoff on a failed `accept()` (issue #567: a Firecracker restore re-kicks
/// the vsock device, which can surface a transient accept error). Starts
/// short so a one-off blip barely delays the next accept, and doubles up to
/// [`ACCEPT_BACKOFF_MAX`] so a listener that is actually dead doesn't spin
/// hot while we count up to [`MAX_CONSECUTIVE_ACCEPT_ERRORS`].
const ACCEPT_BACKOFF_START: Duration = Duration::from_millis(100);
/// Cap on the accept-error backoff. A restored VM's vsock device comes back
/// within milliseconds once it's back at all, so waiting longer than this
/// between retries would only slow recovery from a real blip.
const ACCEPT_BACKOFF_MAX: Duration = Duration::from_secs(1);
/// How many `accept()` failures in a row before we give up on this listener
/// and return, rather than backing off forever. A transient blip resolves in
/// one or two tries; a listener still failing after this many is not coming
/// back on its own (e.g. the underlying vsock device died outright) — the
/// caller re-listening fresh gets more mileage than an endless retry loop.
const MAX_CONSECUTIVE_ACCEPT_ERRORS: usize = 8;

/// Backoff between re-`listen()` attempts after the *transport* fails to bind
/// 1030 (distinct from `ACCEPT_BACKOFF_*`, which governs a bound listener
/// whose `accept()` calls are failing). Slower to start than the accept
/// backoff since a restore's vsock device may take a beat longer to come
/// back than a single accept blip.
const RESPAWN_BACKOFF_START: Duration = Duration::from_millis(500);
/// Cap on the re-listen backoff: long enough to stop hammering a transport
/// that's genuinely still restoring, short enough that recovery is noticed
/// within a handful of seconds.
const RESPAWN_BACKOFF_MAX: Duration = Duration::from_secs(5);

/// Per-direction splice buffer. 256 KiB ≥ vsock's ~64 KiB per-connection credit
/// window, so one read drains a full window and one write fills it.
const COPY_BUF: usize = 256 * 1024;

/// Host-protecting backstop on concurrent forwarded connections (defence in
/// depth — the coordinator enforces the real per-session cap of 256, and a
/// guest serves exactly one session, so this is never reached in normal
/// operation). It matches that cap; at two fds per connection (the vsock stream
/// and the loopback dial) it stays well under the default `RLIMIT_NOFILE`, so no
/// raise is needed. Bounds guest fds/tasks if a bug or abusive caller opens
/// connections without limit.
const MAX_INFLIGHT: usize = 256;

/// Resolve the transport and hand off to [`run_port_relay_with`]. Best-effort:
/// on a guest with no configured transport (e.g. `ENGRAM_TRANSPORT` unset on a
/// dev host with no vsock device) this just returns — agentd keeps running and
/// previews fall back to "unavailable" until the image carries this agentd.
pub async fn run_port_relay() {
    let transport = match engram_transport::from_env() {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!(error = %e, "port relay: no transport; relay disabled");
            return;
        }
    };
    run_port_relay_with(transport).await;
}

/// Supervise the relay listener for the guest's whole lifetime: bind, serve
/// forwarded connections via [`run_relay_loop`] until it gives up on the
/// listener (persistent accept errors) or panics, then re-`listen()` and go
/// again. Split out of [`run_port_relay`] so unit tests can drive it against
/// a mock [`engram_transport::Transport`].
///
/// One [`Semaphore`](tokio::sync::Semaphore) is created up front and reused
/// across every rebind — the in-flight cap must span rebinds, since
/// connections admitted under a since-dead listener still hold permits until
/// their own tasks finish.
pub(crate) async fn run_port_relay_with(transport: Box<dyn engram_transport::Transport>) {
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_INFLIGHT));
    // Distinguishes "never managed to bind at all" (old image / no vsock
    // device — give up quietly, matching pre-#567 behavior) from "bound
    // fine before, this listen() attempt just failed" (a restore's vsock
    // device isn't back yet — worth retrying).
    let mut ever_bound = false;
    let mut respawn_backoff = RESPAWN_BACKOFF_START;
    loop {
        let listener = match transport.listen(PROXY_PORT_VSOCK_PORT).await {
            Ok(l) => l,
            Err(e) if !ever_bound => {
                tracing::warn!(
                    error = %e,
                    port = PROXY_PORT_VSOCK_PORT,
                    "port relay: listen failed; relay disabled",
                );
                return;
            }
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    port = PROXY_PORT_VSOCK_PORT,
                    backoff_ms = respawn_backoff.as_millis(),
                    "port relay: re-listen failed; retrying",
                );
                tokio::time::sleep(respawn_backoff).await;
                respawn_backoff = (respawn_backoff * 2).min(RESPAWN_BACKOFF_MAX);
                continue;
            }
        };
        ever_bound = true;
        respawn_backoff = RESPAWN_BACKOFF_START;
        tracing::info!(port = PROXY_PORT_VSOCK_PORT, "port relay listening");

        // Run the accept loop on its own task and await the JoinHandle
        // (instead of `.await`ing run_relay_loop directly) so a panic inside
        // it surfaces here as a JoinError rather than unwinding into — and
        // killing — this supervisor (and whatever spawned `run_port_relay`).
        match tokio::spawn(run_relay_loop(listener, sem.clone())).await {
            Ok(()) => tracing::warn!("port relay: accept loop exited; re-listening"),
            Err(join_err) => tracing::warn!(
                error = %join_err,
                "port relay: accept loop panicked; re-listening",
            ),
        }
    }
}

/// The accept loop proper: pull connections off `listener` and hand each to
/// its own `serve_relay_connection` task until told to stop. Split out of
/// [`run_port_relay_with`] so unit tests can drive it directly over a
/// scripted [`engram_transport::Listener`] instead of a real transport.
async fn run_relay_loop(
    mut listener: Box<dyn engram_transport::Listener>,
    sem: std::sync::Arc<tokio::sync::Semaphore>,
) {
    let mut backoff = ACCEPT_BACKOFF_START;
    let mut consecutive_errors = 0usize;
    loop {
        match listener.accept().await {
            Ok(stream) => {
                // A live accept means the listener is healthy again; forget
                // any backoff/error streak we'd built up from prior errors.
                backoff = ACCEPT_BACKOFF_START;
                consecutive_errors = 0;
                let Ok(permit) = sem.clone().try_acquire_owned() else {
                    // At the backstop; drop this connection (host sees a closed
                    // stream → clean failure) rather than pile up on the guest.
                    tracing::warn!("port relay: in-flight backstop hit; dropping connection");
                    continue;
                };
                // CRITICAL (ADR 0066): spawn BEFORE reading the header or dialing
                // the target. Doing either on the accept path would let one
                // slow/refused port stall every new forwarded connection for up
                // to DIAL_DEADLINE.
                tokio::spawn(async move {
                    let _permit = permit;
                    if let Err(e) = serve_relay_connection(stream).await {
                        tracing::debug!(error = %e, "port relay connection ended with error");
                    }
                });
            }
            Err(e) => {
                // Issue #567: don't die on the first accept error. A restore's
                // vsock re-kick can surface exactly one transient failure here;
                // log and keep going with a short, doubling backoff rather than
                // taking down Shell + Browser for the VM's remaining life.
                consecutive_errors += 1;
                if consecutive_errors >= MAX_CONSECUTIVE_ACCEPT_ERRORS {
                    tracing::warn!(
                        error = %e,
                        consecutive_errors,
                        "port relay: listener looks dead; exiting for a rebind",
                    );
                    return;
                }
                tracing::warn!(
                    error = %e,
                    consecutive_errors,
                    backoff_ms = backoff.as_millis(),
                    "port relay accept failed; backing off and retrying",
                );
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(ACCEPT_BACKOFF_MAX);
            }
        }
    }
}

/// Read the [`RelayConnect`] header, dial `127.0.0.1:target_port` (with a short
/// connection-refused retry), reply [`RelayAck`], then splice bytes both ways.
/// Generic over the stream so unit tests drive it over an in-memory duplex.
pub async fn serve_relay_connection<S>(mut stream: S) -> std::io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    let hdr: RelayConnect = read_msg(&mut stream).await?;
    match dial_loopback(hdr.target_port).await {
        Ok(loopback) => {
            // Loopback still runs Nagle × delayed-ACK; disable it so small
            // interactive writes (WS control frames, chunked boundaries) don't
            // eat ~40 ms stalls.
            let _ = loopback.set_nodelay(true);
            write_msg(
                &mut stream,
                &RelayAck {
                    ok: true,
                    error: None,
                },
            )
            .await?;
            splice(stream, loopback).await
        }
        Err(e) => {
            // Best-effort NAK so the host returns a clean error rather than hang.
            let _ = write_msg(
                &mut stream,
                &RelayAck {
                    ok: false,
                    error: Some(e.to_string()),
                },
            )
            .await;
            Err(e)
        }
    }
}

/// Splice the host stream and the app's loopback connection until the app
/// closes.
///
/// **An app EOF closes the whole connection, not only one direction.** The
/// Firecracker vsock does not forward a half-close from the guest to the host:
/// a guest `shutdown(WR)` becomes a `VSOCK_OP_SHUTDOWN` with only the SEND flag,
/// which the device records and does not pass on to the host socket. The host
/// sees EOF only when the guest closes both directions. So when the app is done
/// sending, we flush and return, which drops the vsock stream. A
/// `copy_bidirectional` half-closes and then waits for the host, and the host
/// waits for the EOF that never comes. That is how a close-delimited HTTP
/// response (HTTP/1.0 with no `Content-Length`, e.g. a minimal Python
/// `BaseHTTPRequestHandler`) hung in the browser.
///
/// The cost: an app that half-closes and continues to read loses the rest of
/// the host's bytes. HTTP/1.x, WebSocket and gRPC servers do not do this.
///
/// **A host EOF keeps the reply path open.** We half-close the app's write
/// side and continue to copy the app's reply until the app closes, as before.
///
/// Known limit: after the close, Firecracker gives the host
/// `CONN_SHUTDOWN_TIMEOUT_MS` (2 s) to read up to 64 KiB it still buffers,
/// then resets the connection. A very slow reader can lose the end of a
/// close-delimited response. Framed responses do not close, so they are not
/// affected.
async fn splice<S>(stream: S, loopback: TcpStream) -> std::io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    let (host_rd, mut host_wr) = tokio::io::split(stream);
    let (app_rd, mut app_wr) = loopback.into_split();
    let mut host_rd = tokio::io::BufReader::with_capacity(COPY_BUF, host_rd);
    let mut app_rd = tokio::io::BufReader::with_capacity(COPY_BUF, app_rd);

    let to_host = async {
        tokio::io::copy_buf(&mut app_rd, &mut host_wr).await?;
        host_wr.flush().await
    };
    let to_app = async {
        let copied = tokio::io::copy_buf(&mut host_rd, &mut app_wr).await;
        let _ = app_wr.shutdown().await;
        copied
    };
    tokio::pin!(to_host);

    tokio::select! {
        // The app is done (or its side failed): return, which closes the
        // vsock stream in both directions.
        done = &mut to_host => done,
        // The host is done or the app stopped reading. Keep the app → host
        // direction until the app closes, so its reply (e.g. a 413 sent
        // before it stops reading an upload) still reaches the host.
        sent = to_app => {
            let replied = to_host.await;
            sent.map(|_| ()).and(replied)
        }
    }
}

/// Dial the app's port on loopback — BOTH families — retrying
/// connection-refused within [`DIAL_DEADLINE`].
///
/// IPv6 is not optional here. A dev server told to bind `localhost` asks the
/// resolver, and Node 17+ (so Vite, Next, and most of the JS ecosystem) prefers
/// the AAAA answer: it binds `::1` and NOTHING listens on `127.0.0.1`. Dialing
/// only IPv4 then fails with ECONNREFUSED for an app that is running perfectly,
/// and the browser sees a bare 502 from the preview edge.
///
/// That is not hypothetical — it is engrams' own `web` dev server. Vite's
/// config sets `port: 5173` and no `host`, so a session with a fully green Tilt
/// stack served 502s on its `web` app URL, and `curl` inside the guest confirmed
/// it: `127.0.0.1:5173` refused, `[::1]:5173` answered 200. Every app that
/// binds `localhost` the modern way was invisible to previews.
///
/// IPv4 is tried first because it is still the more common bind, and its error
/// is the one worth reporting when both families are dead.
async fn dial_loopback(port: u16) -> std::io::Result<TcpStream> {
    let deadline = crate::time_source::metrics_now() + DIAL_DEADLINE;
    let mut backoff = BACKOFF_START;
    loop {
        let v4 = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await;
        let refused = match v4 {
            Ok(s) => return Ok(s),
            Err(e) => {
                // Anything other than "nothing is listening" is a real error
                // and says nothing about the other family — surface it as-is,
                // with its os error intact.
                if e.kind() != std::io::ErrorKind::ConnectionRefused {
                    return Err(e);
                }
                e
            }
        };
        // Nothing on IPv4 loopback: the listener may be on ::1 only.
        if let Ok(s) = TcpStream::connect((std::net::Ipv6Addr::LOCALHOST, port)).await {
            return Ok(s);
        }
        // Neither family answered. The port may still be coming up.
        if crate::time_source::metrics_now() >= deadline {
            return Err(refused);
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use engram_transport::Listener;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Header → loopback dial → ack → bytes round-trip. Drives
    /// `serve_relay_connection` over an in-memory duplex (the "host" side) with
    /// a real `127.0.0.1` echo server standing in for the guest dev server.
    #[tokio::test]
    async fn relay_dials_loopback_and_round_trips() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 64];
            let n = s.read(&mut buf).await.unwrap();
            s.write_all(&buf[..n]).await.unwrap();
            let _ = s.shutdown().await;
        });

        let (mut host, guest) = tokio::io::duplex(4096);
        let relay = tokio::spawn(serve_relay_connection(guest));

        write_msg(
            &mut host,
            &RelayConnect {
                target_port: target,
            },
        )
        .await
        .unwrap();
        let ack: RelayAck = read_msg(&mut host).await.unwrap();
        assert!(ack.ok, "ack should be ok: {ack:?}");

        host.write_all(b"ping").await.unwrap();
        let mut got = [0u8; 4];
        host.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"ping");
        // Close the vsock side so the relay's `copy_bidirectional` sees EOF on
        // the guest→loopback direction and returns (otherwise it waits forever
        // for more host bytes and the test hangs).
        drop(host);
        let _ = relay.await;
    }

    /// Nothing listening on the target → NAK (`ok:false`) after the dial
    /// budget, so the host surfaces a clean error (→ 502) rather than a hang.
    /// (Takes ~`DIAL_DEADLINE` since port 1 refuses and we retry.)
    #[tokio::test]
    async fn relay_naks_when_nothing_listening() {
        let (mut host, guest) = tokio::io::duplex(4096);
        let relay = tokio::spawn(serve_relay_connection(guest));

        write_msg(&mut host, &RelayConnect { target_port: 1 })
            .await
            .unwrap();
        let ack: RelayAck = read_msg(&mut host).await.unwrap();
        assert!(!ack.ok, "ack should be a NAK for a refused port");
        assert!(ack.error.is_some());
        let _ = relay.await;
    }

    /// The guest end of a Firecracker vsock connection, for the EOF tests: a
    /// `shutdown()` does NOT reach the host, because the device records a
    /// guest SEND-only shutdown and does not pass it on
    /// (`third_party/firecracker/.../vsock/csm/connection.rs`). The host sees
    /// EOF only when this stream is dropped. An in-memory duplex alone would
    /// pass the half-close on and hide the bug.
    struct NoHalfClose(tokio::io::DuplexStream);

    impl AsyncRead for NoHalfClose {
        fn poll_read(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::pin::Pin::new(&mut self.0).poll_read(cx, buf)
        }
    }

    impl AsyncWrite for NoHalfClose {
        fn poll_write(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
            buf: &[u8],
        ) -> std::task::Poll<std::io::Result<usize>> {
            std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
        }
        fn poll_flush(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::pin::Pin::new(&mut self.0).poll_flush(cx)
        }
        fn poll_shutdown(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Ready(Ok(()))
        }
    }

    /// Open a relay to `target` over a [`NoHalfClose`] guest end; return the
    /// host end after an OK ack, plus the relay task.
    async fn relay_over_vsock_model(
        target: u16,
    ) -> (
        tokio::io::DuplexStream,
        tokio::task::JoinHandle<std::io::Result<()>>,
    ) {
        let (mut host, guest) = tokio::io::duplex(4096);
        let relay = tokio::spawn(serve_relay_connection(NoHalfClose(guest)));
        write_msg(
            &mut host,
            &RelayConnect {
                target_port: target,
            },
        )
        .await
        .unwrap();
        let ack: RelayAck = read_msg(&mut host).await.unwrap();
        assert!(ack.ok, "ack should be ok: {ack:?}");
        (host, relay)
    }

    /// Regression: an app that ends its response by closing the connection
    /// (HTTP/1.0, no `Content-Length`) must deliver EOF to the host while the
    /// host is still open. The host never half-closes here, as the orchestrator
    /// does not while it waits for the body. Before the fix the relay
    /// half-closed the vsock (lost in Firecracker) and waited for the host
    /// forever, so the browser spun.
    #[tokio::test]
    async fn relay_closes_vsock_when_app_closes_while_host_stays_open() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 64];
            let _ = s.read(&mut buf).await.unwrap();
            s.write_all(b"HTTP/1.0 200 OK\r\n\r\nhello").await.unwrap();
            // Drop: a full close, as Python's http.server does after an
            // HTTP/1.0 response.
        });

        let (mut host, relay) = relay_over_vsock_model(target).await;
        host.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();

        let mut got = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), host.read_to_end(&mut got))
            .await
            .expect("app close never reached the host: the relay waited on an open host")
            .unwrap();
        assert_eq!(&got[..], b"HTTP/1.0 200 OK\r\n\r\nhello");
        tokio::time::timeout(Duration::from_secs(5), relay)
            .await
            .expect("relay task must end once the app closed")
            .unwrap()
            .unwrap();
    }

    /// A host EOF still keeps the reply path open: the app sees EOF on its
    /// read side, then its reply reaches the host before the connection ends.
    #[tokio::test]
    async fn relay_keeps_reply_path_open_after_host_eof() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            s.read_to_end(&mut req).await.unwrap();
            let mut reply = b"reply:".to_vec();
            reply.extend_from_slice(&req);
            s.write_all(&reply).await.unwrap();
        });

        let (mut host, relay) = relay_over_vsock_model(target).await;
        host.write_all(b"req").await.unwrap();
        host.shutdown().await.unwrap();

        let mut got = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), host.read_to_end(&mut got))
            .await
            .expect("reply never reached the host after the host EOF")
            .unwrap();
        assert_eq!(&got[..], b"reply:req");
        tokio::time::timeout(Duration::from_secs(5), relay)
            .await
            .expect("relay task must end once the app closed")
            .unwrap()
            .unwrap();
    }

    /// Test double for [`engram_transport::Listener`], driven by a queue of
    /// scripted `accept()` outcomes. Once the queue drains, `accept()` pends
    /// forever rather than erroring or panicking — it stands in for a
    /// listener that has simply gone quiet, so tests can assert "nothing
    /// further happens" by racing the loop against a timeout instead of a
    /// synthetic terminal error.
    struct ScriptedListener {
        script: std::collections::VecDeque<std::io::Result<engram_transport::BoxedStream>>,
    }

    #[async_trait::async_trait]
    impl engram_transport::Listener for ScriptedListener {
        async fn accept(&mut self) -> std::io::Result<engram_transport::BoxedStream> {
            match self.script.pop_front() {
                Some(outcome) => outcome,
                None => std::future::pending().await,
            }
        }
    }

    /// Build a scripted "successful accept": the guest half of an in-memory
    /// duplex, boxed the way a real `Listener::accept()` hands a stream to
    /// `run_relay_loop`, plus the host half the test drives directly.
    fn scripted_connection() -> (tokio::io::DuplexStream, engram_transport::BoxedStream) {
        let (host, guest) = tokio::io::duplex(4096);
        (host, Box::pin(guest))
    }

    /// Drive one RelayConnect → ack → echo round trip over `host`, against a
    /// throwaway `127.0.0.1` echo server standing in for the guest dev
    /// A dev server on IPv6 loopback ONLY must still be reachable.
    ///
    /// Regression, prod 2026-08-17: engrams' own `web` app served 502s from its
    /// preview URL while Tilt reported it green. Vite binds `localhost`, Node
    /// 17+ prefers the AAAA answer, so it listened on `::1` and nothing was on
    /// `127.0.0.1` — and the relay only ever dialed IPv4. Every app that binds
    /// `localhost` the modern way was invisible to previews.
    #[tokio::test]
    async fn relay_reaches_a_listener_bound_only_on_ipv6_loopback() {
        let listener = match TcpListener::bind("[::1]:0").await {
            Ok(l) => l,
            // A CI kernel with IPv6 disabled cannot host this case; the IPv4
            // coverage above still applies. Skip rather than fail spuriously.
            Err(e) => {
                eprintln!("skipping: no IPv6 loopback available ({e})");
                return;
            }
        };
        let target = listener.local_addr().unwrap().port();
        // Prove the premise: nothing on IPv4 at that port, so a v4-only dial
        // would fail and this test would be vacuous.
        assert!(
            tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, target))
                .await
                .is_err(),
            "the listener must be IPv6-only for this test to mean anything",
        );
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 64];
            let n = s.read(&mut buf).await.unwrap();
            s.write_all(&buf[..n]).await.unwrap();
            let _ = s.shutdown().await;
        });

        let (mut host, guest) = tokio::io::duplex(4096);
        let relay = tokio::spawn(serve_relay_connection(guest));
        write_msg(
            &mut host,
            &RelayConnect {
                target_port: target,
            },
        )
        .await
        .unwrap();
        let ack: RelayAck = read_msg(&mut host).await.unwrap();
        assert!(ack.ok, "relay must reach an IPv6-only listener: {ack:?}");

        host.write_all(b"ping").await.unwrap();
        let mut got = [0u8; 4];
        host.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"ping");
        drop(host);
        let _ = relay.await;
    }

    /// server. Factored out of `relay_dials_loopback_and_round_trips` above
    /// so the backoff/supervisor tests below can reuse the same handshake
    /// without retyping it.
    async fn assert_round_trip_succeeds(host: &mut tokio::io::DuplexStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 64];
            let n = s.read(&mut buf).await.unwrap();
            s.write_all(&buf[..n]).await.unwrap();
            let _ = s.shutdown().await;
        });

        write_msg(
            host,
            &RelayConnect {
                target_port: target,
            },
        )
        .await
        .unwrap();
        let ack: RelayAck = read_msg(host).await.unwrap();
        assert!(ack.ok, "ack should be ok: {ack:?}");

        host.write_all(b"ping").await.unwrap();
        let mut got = [0u8; 4];
        host.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"ping");
    }

    /// ADR 0066 / issue #567: a Firecracker restore re-kicks the vsock
    /// device, which can surface exactly one transient `accept()` error. The
    /// loop must log it and keep accepting rather than exiting for good —
    /// today's (buggy) code returns immediately, killing Shell + Browser for
    /// the VM's remaining life.
    #[tokio::test]
    async fn relay_survives_transient_accept_error() {
        let (mut host, guest) = scripted_connection();
        let listener = ScriptedListener {
            script: std::collections::VecDeque::from([
                Err(std::io::Error::other("transient accept blip")),
                Ok(guest),
            ]),
        };
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_INFLIGHT));
        let loop_task = tokio::spawn(run_relay_loop(Box::new(listener), sem));

        tokio::time::timeout(
            Duration::from_secs(5),
            assert_round_trip_succeeds(&mut host),
        )
        .await
        .expect("round trip should succeed despite the earlier transient accept error");

        loop_task.abort();
    }

    /// A listener that always fails is not a transient blip — it's dead
    /// (e.g. the vsock device never came back after a restore). Backing off
    /// forever would leave the relay silently wedged; the loop must give up
    /// after enough consecutive failures so its caller can re-listen fresh.
    #[tokio::test(start_paused = true)]
    async fn relay_exits_after_persistent_accept_errors() {
        let listener = ScriptedListener {
            script: std::iter::repeat_with(|| Err(std::io::Error::other("listener is dead")))
                .take(64)
                .collect(),
        };
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_INFLIGHT));

        // Paused time makes every backoff sleep resolve instantly, so this
        // is bounded by iteration count, not wall clock — a generous
        // timeout just guards against an infinite loop hanging the test.
        tokio::time::timeout(
            Duration::from_secs(30),
            run_relay_loop(Box::new(listener), sem),
        )
        .await
        .expect("run_relay_loop should return once the listener looks permanently dead");
    }

    /// Mock [`engram_transport::Transport`] for the supervisor test:
    /// `listen()` pops one scripted outcome per rebind attempt off a queue.
    /// `dial()` is never called by the port relay (that's the harness/forge
    /// bridges' job), so it's a stub.
    struct MockTransport {
        listeners: std::sync::Mutex<std::collections::VecDeque<std::io::Result<Box<dyn Listener>>>>,
    }

    #[async_trait::async_trait]
    impl engram_transport::Transport for MockTransport {
        async fn dial(&self, _port: u32) -> std::io::Result<engram_transport::BoxedStream> {
            unreachable!("port relay never dials out; only listen() is under test")
        }

        async fn listen(&self, _port: u32) -> std::io::Result<Box<dyn Listener>> {
            self.listeners
                .lock()
                .unwrap()
                .pop_front()
                .expect("listen() called more times than the test scripted")
        }
    }

    /// ADR 0066 / issue #567: a dead listener (the escalation case above, or
    /// a restore whose vsock device never comes back) must not be the end of
    /// the relay's life — the supervisor should re-listen and keep serving.
    /// `Transport::listen` hands back a listener that dies immediately (call
    /// 1), then a live one (call 2); the relay must recover onto it.
    #[tokio::test]
    async fn supervisor_rebinds_after_listener_death() {
        let dead_listener: Box<dyn Listener> = Box::new(ScriptedListener {
            script: std::iter::repeat_with(|| Err(std::io::Error::other("listener is dead")))
                .take(MAX_CONSECUTIVE_ACCEPT_ERRORS)
                .collect(),
        });
        let (mut host, guest) = scripted_connection();
        let live_listener: Box<dyn Listener> = Box::new(ScriptedListener {
            script: std::collections::VecDeque::from([Ok(guest)]),
        });

        let transport = MockTransport {
            listeners: std::sync::Mutex::new(std::collections::VecDeque::from([
                Ok(dead_listener),
                Ok(live_listener),
            ])),
        };

        let supervisor = tokio::spawn(run_port_relay_with(Box::new(transport)));

        // Generous: the dead listener burns ~7 real backoff sleeps
        // (100ms..1s capped) before escalating, then the supervisor
        // re-listens onto the live one with no further delay.
        tokio::time::timeout(
            Duration::from_secs(15),
            assert_round_trip_succeeds(&mut host),
        )
        .await
        .expect("round trip should succeed once the supervisor rebinds onto the live listener");

        supervisor.abort();
    }
}
