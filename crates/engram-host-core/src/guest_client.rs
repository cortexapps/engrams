//! Guest-agent wire protocol over backend-owned byte streams.

use bytes::Bytes;
use engram_agentd::{
    read_msg, write_msg, WireExecEvent, WireExecRequest, WireRequest, WireResponse,
};
use engram_core::types::sandbox::{AgentSpec, ExecEvent, ExecRequest, ExecStream};
use engram_core::{SandboxError, SandboxId};
use std::{collections::HashMap, future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::mpsc,
};
use tokio_stream::wrappers::ReceiverStream;

/// Reserved guest-agent vsock port.
pub const ENGRAM_AGENTD_PORT: u32 = 1024;

/// Connection semantics supported by the backend's exec transport.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ExecConnectionMode {
    /// Validate each journal generation and reconnect from delivered offsets.
    Reattach,
    /// Forward one stream; the caller owns subsequent attaches.
    Single,
}

fn vm_err(message: impl Into<String>) -> SandboxError {
    SandboxError::Vm(message.into().into())
}

/// Send one guest request and read its response on the same connection.
pub async fn request<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    request: &WireRequest,
) -> std::io::Result<WireResponse> {
    write_msg(stream, request).await?;
    read_msg(stream).await
}

/// Add the sandbox attach token and encode the harness spawn request.
pub fn spawn_harness_request(id: SandboxId, mut agent: AgentSpec) -> WireRequest {
    agent.env.extend(
        engram_harness_proto::attach_token::AttachToken {
            sandbox_id: id,
            binding_epoch: agent.binding_epoch,
        }
        .env(),
    );
    bound_spawn_harness_request(agent)
}

/// Managed launch inputs already contain the sealed attach token.
pub fn bound_spawn_harness_request(agent: AgentSpec) -> WireRequest {
    WireRequest::SpawnHarness(engram_agentd::SpawnHarnessRequest {
        argv: agent.argv,
        env: agent.env,
        session_env: agent.session_env,
        host_ca_pem: agent.host_ca_pem,
    })
}

/// Run a harness spawn exchange. Transport errors retain their operation name.
pub async fn spawn_harness<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    request: &WireRequest,
) -> Result<WireResponse, SandboxError> {
    write_msg(stream, request)
        .await
        .map_err(|e| vm_err(format!("write SpawnHarness: {e}")))?;
    read_msg(stream)
        .await
        .map_err(|e| vm_err(format!("read SpawnHarness response: {e}")))
}

/// Push a sampled host time into the guest.
pub async fn step_guest_clock<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    unix_nanos: i64,
) -> Result<WireResponse, String> {
    write_msg(stream, &WireRequest::StepClock { unix_nanos })
        .await
        .map_err(|e| format!("write StepClock: {e}"))?;
    read_msg(stream)
        .await
        .map_err(|e| format!("read StepClock response: {e}"))
}

/// Byte stream used by the guest exec protocol.
pub trait ExecIo: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T> ExecIo for T where T: AsyncRead + AsyncWrite + Unpin + Send {}

/// Owned exec transport.
pub type BoxExecIo = Box<dyn ExecIo>;

type ExecRedialFuture =
    Pin<Box<dyn Future<Output = Result<BoxExecIo, SandboxError>> + Send + 'static>>;

/// Reconnection factory used after an exec connection ends.

#[derive(Clone)]
pub struct ExecRedial {
    connect: Arc<dyn Fn() -> ExecRedialFuture + Send + Sync>,
}

impl ExecRedial {
    /// Each invocation must return a fresh connection.
    pub fn provided<F, Fut>(connect: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<BoxExecIo, SandboxError>> + Send + 'static,
    {
        Self {
            connect: Arc::new(move || Box::pin(connect())),
        }
    }

    async fn connect(&self) -> Result<BoxExecIo, SandboxError> {
        (self.connect)().await
    }

    async fn reconnect_after_eof(&self) -> Result<BoxExecIo, SandboxError> {
        let mut last_error = None;
        for attempt in 0..40 {
            match self.connect().await {
                Ok(connection) => return Ok(connection),
                Err(error) => last_error = Some(error),
            }
            if attempt < 39 {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
        Err(last_error.unwrap_or_else(|| vm_err("durable exec reattach had no dial attempt")))
    }
}

/// Diagnostic tag for a guest without durable exec support.
pub const DURABLE_EXEC_SKEW: &str = "ENGRAM_DURABLE_EXEC_VERSION_SKEW";

/// How many consecutive transport EOFs with no frame in between the durable
/// exec reader tolerates before it ends without Exit. This bounds the
/// reconnect loop against a guest that accepts a dial and closes it before
/// one frame arrives; past the cap, the caller's fresh RPC (same ticket)
/// owns the retry with its own pacing.
pub const MAX_DEAD_RECONNECT_CYCLES: u32 = 3;

/// Positional exec payload read by guests without durable exec support.
#[derive(serde::Deserialize, serde::Serialize)]
pub struct LegacyWireExecRequest {
    command: Vec<String>,
    stdin: Option<Vec<u8>>,
    env: HashMap<String, String>,
    workdir: Option<String>,
    timeout_ms: Option<u64>,
}

/// The legacy request enum must retain its original variant index.
#[derive(serde::Deserialize, serde::Serialize)]
pub enum LegacyWireRequest {
    Exec(LegacyWireExecRequest),
}

/// Probe support without submitting a command.
pub async fn probe_durable_exec(mut io: BoxExecIo) -> Result<bool, SandboxError> {
    write_msg(
        &mut io,
        &WireRequest::CancelExec {
            exec_id: engram_agentd::handler::DURABLE_EXEC_CAPABILITY_PROBE.into(),
        },
    )
    .await
    .map_err(|error| {
        SandboxError::Unavailable(format!("durable exec capability probe send: {error}"))
    })?;
    match read_msg::<_, WireResponse>(&mut io).await {
        Ok(WireResponse::ExecCancelled) => Ok(true),
        Ok(WireResponse::Error { kind, message }) => {
            tracing::warn!(
                %kind,
                %message,
                "guest agentd lacks ADR 0103 durable exec; using stage-1 protocol",
            );
            Ok(false)
        }
        Ok(other) => Err(vm_err(format!(
            "durable exec capability probe returned unexpected response: {other:?}"
        ))),
        Err(error) => Err(SandboxError::Unavailable(format!(
            "durable exec capability probe failed before command submission: {error}"
        ))),
    }
}

/// Cancel a guest command and await its acknowledgement.
pub async fn cancel_exec_roundtrip(mut io: BoxExecIo, exec_id: &str) -> Result<(), SandboxError> {
    write_msg(
        &mut io,
        &WireRequest::CancelExec {
            exec_id: exec_id.to_string(),
        },
    )
    .await
    .map_err(|error| SandboxError::Unavailable(format!("send CancelExec({exec_id}): {error}")))?;
    match read_msg::<_, WireResponse>(&mut io).await {
        Ok(WireResponse::ExecCancelled) => Ok(()),
        Ok(WireResponse::Error { kind, message }) => Err(vm_err(format!(
            "agentd rejected CancelExec({exec_id}) ({kind}): {message}"
        ))),
        Ok(other) => Err(vm_err(format!(
            "CancelExec({exec_id}) returned unexpected response: {other:?}"
        ))),
        Err(error) => Err(SandboxError::Unavailable(format!(
            "CancelExec({exec_id}) response failed; likely host/guest version skew (old guest agent): {error}"
        ))),
    }
}

/// Drive one attach-or-start request and translate the guest's durable stream.
/// An EOF re-dials from the exact per-stream byte cursors once the capability
/// probe has succeeded. Every generation must begin with a matching `Started`
/// frame.
///
/// Reconnects ask attach-or-start until the first `Started` proves the guest
/// journaled the command; after that proof they ask attach-only, so a lost
/// journal entry refuses loudly instead of running the command twice.
/// Consecutive reconnects that deliver no frame are bounded by
/// [`MAX_DEAD_RECONNECT_CYCLES`]; past the cap the stream ends without Exit,
/// which the coordinator surfaces as retryable with the same ticket.
///
/// `Single` preserves single-connection framing and leaves retries to the caller.
pub async fn drive_exec_protocol(
    sandbox_id: SandboxId,
    mut io: BoxExecIo,
    cmd: ExecRequest,
    durable_capable: bool,
    redial: Option<ExecRedial>,
    mode: ExecConnectionMode,
) -> Result<ExecStream, SandboxError> {
    let exec_id = cmd
        .exec_id
        .clone()
        .ok_or_else(|| vm_err("exec request has no ticket"))?;
    let mut stdout_offset = cmd.stdout_offset.unwrap_or(0);
    let mut stderr_offset = cmd.stderr_offset.unwrap_or(0);
    if durable_capable {
        let mut req = agent_exec_request(&cmd, &exec_id, stdout_offset, stderr_offset, false);
        if mode == ExecConnectionMode::Single {
            req.stdout_offset = cmd.stdout_offset;
            req.stderr_offset = cmd.stderr_offset;
        }
        write_msg(&mut io, &WireRequest::Exec(req))
            .await
            .map_err(|error| {
                SandboxError::Unavailable(format!("send durable exec request: {error}"))
            })?;
    } else {
        let req = LegacyWireRequest::Exec(LegacyWireExecRequest {
            command: cmd.command.clone(),
            stdin: cmd.stdin.clone(),
            env: cmd.env.clone(),
            workdir: cmd.workdir.clone(),
            timeout_ms: cmd.timeout.map(|duration| duration.as_millis() as u64),
        });
        write_msg(&mut io, &req).await.map_err(|error| {
            SandboxError::Unavailable(format!("send stage-1 WireRequest::Exec: {error}"))
        })?;
    }

    // 64 events of buffer is enough that a slow consumer doesn't
    // immediately backpressure the agent; the agent has its own
    // 64-event channel so total in-flight bound is bounded.
    let (tx, rx) = mpsc::channel::<ExecEvent>(64);
    let reader_exec_id = exec_id.clone();

    tokio::spawn(async move {
        let exec_id = reader_exec_id;
        let mut durable_capable = durable_capable;
        let mut expect_started = durable_capable;
        // The guest proves the journal entry exists the first time it sends
        // `Started`. Until then a reconnect must ask attach-or-start: the
        // request may have died before agentd journaled it, and attach-only
        // would be refused as a "second command" when zero commands ran.
        let mut journal_proven = false;
        // Consecutive EOFs with no frame delivered in between. Bounded by
        // MAX_DEAD_RECONNECT_CYCLES so a connectable-but-instantly-closing
        // guest cannot spin this loop forever.
        let mut dead_cycles = 0u32;
        loop {
            let msg = match read_msg::<_, WireExecEvent>(&mut io).await {
                Ok(msg) => {
                    dead_cycles = 0;
                    msg
                }
                Err(error) if !durable_capable => {
                    if mode == ExecConnectionMode::Single {
                        let _ = tx.send(ExecEvent::Exit(None)).await;
                        return;
                    }
                    // A legacy agent or a degraded journal has no safe retry.
                    // A retry could run the command twice.
                    durable_exec_fallback(
                        &tx,
                        sandbox_id,
                        format!(
                            "{DURABLE_EXEC_SKEW}: exec transport ended before a durable result: {error}"
                        ),
                    )
                    .await;
                    return;
                }
                Err(error) => {
                    let Some(connector) = redial.as_ref() else {
                        // The journal stays authoritative. End without Exit so
                        // a fresh coordinator call can use the same ticket.
                        tracing::warn!(
                            %sandbox_id,
                            %exec_id,
                            stdout_offset,
                            stderr_offset,
                            %error,
                            "durable exec transport ended; reattach is unavailable; ending without Exit",
                        );
                        return;
                    };
                    if tx.is_closed() {
                        // The consumer dropped the stream; no frame can be
                        // observed anymore. Do not keep dialing the guest.
                        tracing::debug!(
                            %sandbox_id,
                            %exec_id,
                            "durable exec consumer gone; ending reader without reconnect",
                        );
                        return;
                    }
                    dead_cycles += 1;
                    if dead_cycles > MAX_DEAD_RECONNECT_CYCLES {
                        // The journal stays authoritative. End without Exit
                        // so the caller's fresh RPC owns the retry pacing.
                        tracing::warn!(
                            %sandbox_id,
                            %exec_id,
                            stdout_offset,
                            stderr_offset,
                            dead_cycles,
                            %error,
                            "durable exec made no progress across consecutive reconnects; ending without Exit",
                        );
                        return;
                    }
                    let mut next = match connector.reconnect_after_eof().await {
                        Ok(next) => next,
                        Err(reconnect_error) => {
                            // A failed dial is not proof that the journal is
                            // gone. Let the caller open a fresh host RPC.
                            tracing::warn!(
                                %sandbox_id,
                                %exec_id,
                                stdout_offset,
                                stderr_offset,
                                %error,
                                %reconnect_error,
                                "durable exec reconnect failed; ending without Exit",
                            );
                            return;
                        }
                    };
                    let attach = agent_exec_request(
                        &cmd,
                        &exec_id,
                        stdout_offset,
                        stderr_offset,
                        journal_proven,
                    );
                    if let Err(write_error) = write_msg(&mut next, &WireRequest::Exec(attach)).await
                    {
                        // A failed write did not reach a journal verdict. A
                        // fresh caller can safely retry the deduped attach.
                        tracing::warn!(
                            %sandbox_id,
                            %exec_id,
                            stdout_offset,
                            stderr_offset,
                            %write_error,
                            "durable exec reattach request transport failed; ending without Exit",
                        );
                        return;
                    }
                    tracing::info!(
                        %sandbox_id,
                        %exec_id,
                        stdout_offset,
                        stderr_offset,
                        "durable exec transport ended; re-attached to guest journal",
                    );
                    io = next;
                    expect_started = true;
                    continue;
                }
            };
            if mode == ExecConnectionMode::Reattach
                && expect_started
                && !matches!(&msg, WireExecEvent::Started(_))
            {
                // A real but out-of-contract guest frame is a protocol error.
                // A retry could reach an agent that did not honor the ticket.
                durable_exec_fallback(
                    &tx,
                    sandbox_id,
                    format!(
                        "durable exec protocol violation: first frame for exec_id {exec_id} was not Started: {msg:?}"
                    ),
                )
                .await;
                return;
            }
            match msg {
                WireExecEvent::Started(started_id) => {
                    if (mode == ExecConnectionMode::Reattach && !expect_started)
                        || started_id != exec_id
                    {
                        // The guest acknowledged a different lifecycle or
                        // ticket. Do not retry an identity-ambiguous exec.
                        durable_exec_fallback(
                            &tx,
                            sandbox_id,
                            format!(
                                "durable exec protocol violation: expected Started({exec_id}), got Started({started_id})"
                            ),
                        )
                        .await;
                        return;
                    }
                    if mode == ExecConnectionMode::Reattach {
                        durable_capable = true;
                    }
                    expect_started = false;
                    journal_proven = true;
                }
                WireExecEvent::Degraded(reason) => {
                    if mode == ExecConnectionMode::Reattach {
                        durable_capable = false;
                    }
                    expect_started = false;
                    tracing::warn!(
                        %sandbox_id,
                        %exec_id,
                        %reason,
                        "guest journal degraded; keeping stage-1 live stream",
                    );
                }
                WireExecEvent::Stdout(b) => {
                    // An old agentd emits output/exit without Started. Keep
                    // serving its stage-1 stream, but never re-attach it: a
                    // retry would execute the command twice.
                    expect_started = false;
                    stdout_offset = stdout_offset.saturating_add(b.len() as u64);
                    if tx.send(ExecEvent::Stdout(Bytes::from(b))).await.is_err() {
                        return;
                    }
                }
                WireExecEvent::Stderr(b) => {
                    expect_started = false;
                    stderr_offset = stderr_offset.saturating_add(b.len() as u64);
                    if tx.send(ExecEvent::Stderr(Bytes::from(b))).await.is_err() {
                        return;
                    }
                }
                WireExecEvent::Exit(code) => {
                    let _ = tx.send(ExecEvent::Exit(code)).await;
                    return;
                }
                WireExecEvent::Refused { reason } => {
                    let _ = tx.send(ExecEvent::Refused(reason)).await;
                    return;
                }
            }
        }
    });

    Ok(ExecStream {
        sandbox_id,
        exec_id,
        events: Box::pin(ReceiverStream::new(rx)),
    })
}

fn agent_exec_request(
    cmd: &ExecRequest,
    exec_id: &str,
    stdout_offset: u64,
    stderr_offset: u64,
    attach_only: bool,
) -> WireExecRequest {
    WireExecRequest {
        command: cmd.command.clone(),
        stdin: cmd.stdin.clone(),
        env: cmd.env.clone(),
        workdir: cmd.workdir.clone(),
        timeout_ms: cmd.timeout.map(|duration| duration.as_millis() as u64),
        exec_id: Some(exec_id.to_string()),
        stdout_offset: Some(stdout_offset),
        stderr_offset: Some(stderr_offset),
        wake: cmd.wake,
        attach_only,
    }
}

async fn durable_exec_fallback(
    tx: &mpsc::Sender<ExecEvent>,
    sandbox_id: SandboxId,
    reason: String,
) {
    tracing::warn!(%sandbox_id, %reason, "durable exec fell back to synthetic Exit(None)");
    let _ = tx
        .send(ExecEvent::Stderr(Bytes::from(format!("{reason}\n"))))
        .await;
    let _ = tx.send(ExecEvent::Exit(None)).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    fn command() -> ExecRequest {
        ExecRequest {
            command: vec!["printf".into(), "hello".into()],
            stdin: Some(vec![0, 255]),
            env: HashMap::from([("KEY".into(), "value".into())]),
            workdir: Some("/workspace".into()),
            timeout: Some(Duration::from_millis(123)),
            exec_id: Some("exec-test".into()),
            stdout_offset: None,
            stderr_offset: None,
            wake: None,
        }
    }

    #[tokio::test]
    async fn legacy_frame_matches_the_previous_guest_schema_for_both_transports() {
        // This frozen schema is independent of the shared client's wire types.
        #[derive(serde::Serialize)]
        enum PreviousRequest {
            Exec {
                command: Vec<String>,
                stdin: Option<Vec<u8>>,
                env: HashMap<String, String>,
                workdir: Option<String>,
                timeout_ms: Option<u64>,
            },
        }
        let previous = PreviousRequest::Exec {
            command: vec!["printf".into(), "hello".into()],
            stdin: Some(vec![0, 255]),
            env: HashMap::from([("KEY".into(), "value".into())]),
            workdir: Some("/workspace".into()),
            timeout_ms: Some(123),
        };
        let mut expected = Vec::new();
        write_msg(&mut expected, &previous).await.unwrap();
        for mode in [ExecConnectionMode::Reattach, ExecConnectionMode::Single] {
            let (host, mut guest) = tokio::io::duplex(4096);
            let stream = drive_exec_protocol(
                SandboxId::new(),
                Box::new(host),
                command(),
                false,
                None,
                mode,
            )
            .await
            .unwrap();
            let mut actual = vec![0; expected.len()];
            guest.read_exact(&mut actual).await.unwrap();
            assert_eq!(actual, expected);
            write_msg(&mut guest, &WireExecEvent::Exit(Some(0)))
                .await
                .unwrap();
            drop(stream);
        }
    }

    #[tokio::test]
    async fn durable_request_preserves_each_transports_optional_offsets() {
        for mode in [ExecConnectionMode::Reattach, ExecConnectionMode::Single] {
            for offsets in [None, Some(7)] {
                let (host, mut guest) = tokio::io::duplex(4096);
                let mut cmd = command();
                cmd.stdout_offset = offsets;
                cmd.stderr_offset = offsets;
                let stream =
                    drive_exec_protocol(SandboxId::new(), Box::new(host), cmd, true, None, mode)
                        .await
                        .unwrap();
                let WireRequest::Exec(req) = read_msg(&mut guest).await.unwrap() else {
                    panic!("expected exec");
                };
                let expected = match mode {
                    ExecConnectionMode::Reattach => Some(offsets.unwrap_or(0)),
                    ExecConnectionMode::Single => offsets,
                };
                assert_eq!(req.stdout_offset, expected);
                assert_eq!(req.stderr_offset, expected);
                assert_eq!(req.exec_id.as_deref(), Some("exec-test"));
                assert!(!req.attach_only);
                drop(stream);
            }
        }
    }

    #[tokio::test]
    async fn spawn_preserves_binding_environment_and_ca() {
        let id = SandboxId::new();
        let token = engram_harness_proto::attach_token::AttachToken {
            sandbox_id: id,
            binding_epoch: 42,
        }
        .env();
        let req = spawn_harness_request(
            id,
            AgentSpec {
                argv: vec!["agent".into()],
                env: HashMap::from([("EXTRA".into(), "value".into())]),
                session_env: HashMap::from([("SESSION".into(), "value".into())]),
                binding_epoch: 42,
                host_ca_pem: Some("test-ca".into()),
            },
        );
        let (mut host, mut guest) = tokio::io::duplex(4096);
        let guest_task = tokio::spawn(async move {
            let WireRequest::SpawnHarness(req) = read_msg(&mut guest).await.unwrap() else {
                panic!("expected spawn");
            };
            assert_eq!(req.argv, vec!["agent"]);
            let env: HashMap<_, _> = req.env.into_iter().collect();
            for (key, value) in token {
                assert_eq!(env.get(&key), Some(&value));
            }
            assert_eq!(env.get("EXTRA").map(String::as_str), Some("value"));
            assert_eq!(
                req.session_env,
                HashMap::from([("SESSION".into(), "value".into())])
            );
            assert_eq!(req.host_ca_pem.as_deref(), Some("test-ca"));
            write_msg(
                &mut guest,
                &WireResponse::HarnessSpawned {
                    pid: Some(7),
                    ca_changed: Some(true),
                },
            )
            .await
            .unwrap();
        });
        assert!(matches!(
            spawn_harness(&mut host, &req).await.unwrap(),
            WireResponse::HarnessSpawned {
                pid: Some(7),
                ca_changed: Some(true)
            }
        ));
        guest_task.await.unwrap();
    }

    #[tokio::test]
    async fn clock_request_uses_the_supplied_sample_and_preserves_response() {
        let (mut host, mut guest) = tokio::io::duplex(4096);
        let guest_task = tokio::spawn(async move {
            assert!(matches!(
                read_msg(&mut guest).await.unwrap(),
                WireRequest::StepClock { unix_nanos: 123 }
            ));
            write_msg(
                &mut guest,
                &WireResponse::ClockStepped {
                    applied_offset_nanos: Some(-456),
                },
            )
            .await
            .unwrap();
        });
        assert!(matches!(
            step_guest_clock(&mut host, 123).await.unwrap(),
            WireResponse::ClockStepped {
                applied_offset_nanos: Some(-456)
            }
        ));
        guest_task.await.unwrap();
    }
}
