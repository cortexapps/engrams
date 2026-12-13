//! Transport-agnostic exec core for the app-gRPC `SessionService::Exec`
//! stream and ADR 0103's deterministic co-simulator.
//!
//! A disconnect before the exit frame permits reattachment with the same ticket.
//! Recording the stream is optional and independent of guest replay.

use crate::availability::{acquire_live_sandbox, WakePolicy, EXEC_UNBOUND};
use std::collections::HashMap;
use std::time::Duration;

#[cfg(feature = "exec-history")]
mod history;
use engram_core::types::{ExecEvent, ExecRequest as SandboxExecRequest, ExecRusage};
use engram_core::SessionId;
use futures::stream::{Stream, StreamExt};
use serde::Deserialize;

use crate::error::ApiError;
use crate::state::SharedState;

#[derive(Deserialize)]
pub struct ExecRequest {
    /// Either a single shell command (passed to `sh -c`) or an explicit
    /// argv vector. Exactly one of `command` / `argv` must be set.
    pub command: Option<String>,
    pub argv: Option<Vec<String>>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    pub workdir: Option<String>,
    pub timeout_secs: Option<u64>,
    pub exec_id: Option<String>,
    pub stdout_offset: Option<u64>,
    pub stderr_offset: Option<u64>,
    pub wake: Option<bool>,
}

/// The image's default workdir for `id`. agentd holds the durable session
/// env (image `[env]` + secrets + session id) from the bind and applies it
/// to every exec, so exec adds only the workdir the request does not carry.
///
/// Best-effort: a session/manifest load failure degrades to no default and
/// never blocks exec — the subsequent `acquire_live_sandbox` / registry lookup
/// surfaces any real "no such session" error.
async fn session_exec_workdir(state: &SharedState, id: SessionId) -> Option<String> {
    let session = match state.services.meta.get_session(id).await {
        Ok(s) => s,
        Err(e) => {
            tracing::warn!(
                session_id = %id,
                error = %e,
                "exec: session load failed; workdir injection skipped",
            );
            return None;
        }
    };
    match crate::workload::environment::session_image_config(state, &session).await {
        Ok(config) => config.workdir,
        Err(e) => {
            tracing::warn!(
                session_id = %id,
                error = %e,
                "exec: manifest bundle load failed; workdir injection skipped",
            );
            None
        }
    }
}

/// The durable image env + secrets are held by agentd and applied
/// *underneath* the request's own `env`, so a caller can override a
/// default. `ENGRAM_SESSION_ID` is injected last so the request cannot
/// clobber it (agentd also carries it in session_env; setting it here
/// keeps exec self-describing). `default_workdir` (the
/// manifest `workdir`) applies only when the request doesn't carry its own.
fn build_exec(
    req: ExecRequest,
    session: SessionId,
    default_workdir: Option<String>,
) -> Result<SandboxExecRequest, ApiError> {
    let argv = match (req.command.as_ref(), req.argv.as_ref()) {
        (Some(c), None) => vec!["sh".into(), "-c".into(), c.clone()],
        (None, Some(a)) if !a.is_empty() => a.clone(),
        _ => {
            return Err(ApiError::BadRequest(
                "exactly one of `command` or non-empty `argv` is required".into(),
            ));
        }
    };
    let mut env = req.env;
    env.insert("ENGRAM_SESSION_ID".into(), session.to_string());
    let sandbox_req = SandboxExecRequest {
        command: argv,
        stdin: None,
        env,
        workdir: req.workdir.or(default_workdir),
        timeout: req.timeout_secs.map(Duration::from_secs),
        exec_id: req.exec_id,
        stdout_offset: req.stdout_offset,
        stderr_offset: req.stderr_offset,
        wake: req.wake,
    };
    Ok(sandbox_req)
}

/// One frame of the streaming-exec body (after the `started` frame the
/// gRPC handler prepends). The terminal `Exit` carries the same
/// coordinator-side wall-time rusage the SSE/sync paths compute. A backend
/// refusal yields a non-retryable error; a stream that ends without either
/// terminal yields a retryable error.
#[derive(Debug)]
pub enum ExecStreamEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Exit {
        exit_status: Option<i32>,
        rusage: ExecRusage,
    },
}

/// Transport-agnostic `Exec` core. Resolves the exec env, auto-resumes the
/// session, kicks off the backend exec stream, and returns `(exec_id, body)`
/// where `body` yields stdout/stderr chunks then either a terminal `Exit` or
/// an error: non-retryable for `Refused`, retryable when the backend stream
/// ends first. Genuine events are persisted to the session bus exactly as
/// the SSE handler does.
///
/// Public so ADR 0103's co-simulator can exercise the real coordinator
/// persistence path over the real host/guest exec protocol boundary.
pub async fn exec_stream_core(
    state: &SharedState,
    id: SessionId,
    req: ExecRequest,
) -> Result<
    (
        String,
        std::pin::Pin<Box<dyn Stream<Item = Result<ExecStreamEvent, ApiError>> + Send>>,
    ),
    ApiError,
> {
    let default_workdir = match &req.workdir {
        Some(_) => None,
        None => session_exec_workdir(state, id).await,
    };
    let wake = req.wake.unwrap_or(true);
    let mut sandbox_req = build_exec(req, id, default_workdir)?;
    let requested_exec_id = sandbox_req
        .exec_id
        .clone()
        .unwrap_or_else(|| format!("exec:{}", state.services.entropy.uuid().simple()));
    #[cfg(feature = "exec-history")]
    let recording = history::Recording::new(&sandbox_req);
    sandbox_req.exec_id = Some(requested_exec_id.clone());

    let policy = if wake {
        WakePolicy::AllowWake
    } else {
        WakePolicy::NoWake
    };
    let sandbox_id = acquire_live_sandbox(state, id, policy, EXEC_UNBOUND).await?;

    let backend_stream = state
        .services
        .host
        .exec_stream(sandbox_id, sandbox_req)
        .await?;
    let exec_id = backend_stream.exec_id.clone();
    if exec_id != requested_exec_id {
        return Err(ApiError::Conflict(format!(
            "durable exec identity changed across host boundary: requested {requested_exec_id}, got {exec_id}"
        )));
    }

    #[cfg(feature = "exec-history")]
    let mut history = recording.attach(state, id, &exec_id).await?;
    #[cfg(not(feature = "exec-history"))]
    let clock = state.services.clock.clone();
    #[cfg(not(feature = "exec-history"))]
    let start = clock.now_mono();
    let ticket = exec_id.clone();
    let body = async_stream::stream! {
        let mut events = backend_stream.events;
        while let Some(ev) = events.next().await {
            #[cfg(feature = "exec-history")]
            history.record(&ev).await;
            match ev {
                ExecEvent::Stdout(bytes) => yield Ok(ExecStreamEvent::Stdout(bytes.to_vec())),
                ExecEvent::Stderr(bytes) => yield Ok(ExecStreamEvent::Stderr(bytes.to_vec())),
                ExecEvent::Exit(exit_status) => {
                    #[cfg(feature = "exec-history")]
                    let rusage = history.finish(exit_status).await;
                    #[cfg(not(feature = "exec-history"))]
                    let rusage = ExecRusage {
                        wall_ms: clock.now_mono().saturating_sub(start).as_millis() as u64,
                        ..ExecRusage::default()
                    };
                    yield Ok(ExecStreamEvent::Exit { exit_status, rusage });
                    return;
                }
                ExecEvent::Refused(reason) => {
                    yield Err(ApiError::Conflict(format!("exec refused: {reason}")));
                    return;
                }
            }
        }
        yield Err(ApiError::Unavailable(format!(
            "exec {ticket} backend stream ended without an Exit or Refused frame; its result may still be recoverable by re-attaching with the same exec_id"
        )));
    };
    Ok((exec_id, Box::pin(body)))
}

pub(crate) async fn cancel_exec_core(
    state: &SharedState,
    id: SessionId,
    exec_id: String,
) -> Result<(), ApiError> {
    if exec_id.is_empty() {
        return Err(ApiError::BadRequest("exec_id must not be empty".into()));
    }
    let sandbox_id = acquire_live_sandbox(state, id, WakePolicy::AllowWake, EXEC_UNBOUND).await?;
    state.services.host.cancel_exec(sandbox_id, exec_id).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::Arc;

    use async_trait::async_trait;
    use bytes::Bytes;
    use engram_core::traits::{HostClient, MetadataStore, SessionFence};
    use engram_core::types::egress::SessionEgressPolicy;
    use engram_core::types::sandbox::{
        AgentSpec, ExecRequest as HostExecRequest, ExecStream, SandboxProbe, SandboxSpec,
    };
    use engram_core::types::snapshot::SnapshotMetadata;
    use engram_core::types::{SessionSpec, SessionState};
    use engram_core::{SandboxError, SandboxId};
    use engram_sim::{ManualClock, MemBlobStorage, SimEntropy, SimMetadataStore};

    use super::*;

    struct StubExecHost {
        streams: parking_lot::Mutex<VecDeque<Vec<ExecEvent>>>,
    }

    impl StubExecHost {
        fn new(streams: impl IntoIterator<Item = Vec<ExecEvent>>) -> Self {
            Self {
                streams: parking_lot::Mutex::new(streams.into_iter().collect()),
            }
        }
    }

    #[async_trait]
    impl HostClient for StubExecHost {
        async fn create(&self, _spec: SandboxSpec) -> Result<SandboxId, SandboxError> {
            unreachable!("exec-core tests never create sandboxes")
        }

        async fn destroy(&self, _id: SandboxId, _fence: SessionFence) -> Result<(), SandboxError> {
            unreachable!("exec-core tests never destroy sandboxes")
        }

        async fn list(&self) -> Result<Vec<SandboxId>, SandboxError> {
            unreachable!("exec-core tests never list sandboxes")
        }

        async fn probe_sandbox(&self, _id: SandboxId) -> Result<SandboxProbe, SandboxError> {
            unreachable!("exec-core tests never probe sandboxes")
        }

        async fn exec_stream(
            &self,
            id: SandboxId,
            cmd: HostExecRequest,
        ) -> Result<ExecStream, SandboxError> {
            let events = self
                .streams
                .lock()
                .pop_front()
                .expect("one scripted host stream per exec call");
            Ok(ExecStream {
                sandbox_id: id,
                exec_id: cmd.exec_id.expect("coordinator supplies exec_id"),
                events: Box::pin(futures::stream::iter(events)),
            })
        }

        async fn snapshot(
            &self,
            _id: SandboxId,
            _fence: SessionFence,
        ) -> Result<SnapshotMetadata, SandboxError> {
            unreachable!("exec-core tests never snapshot sandboxes")
        }

        async fn restore(
            &self,
            _metadata: SnapshotMetadata,
            _fence: SessionFence,
        ) -> Result<SandboxId, SandboxError> {
            unreachable!("exec-core tests never restore sandboxes")
        }

        async fn start_agent(
            &self,
            _id: SandboxId,
            _agent: AgentSpec,
            _policy: SessionEgressPolicy,
            _fence: SessionFence,
        ) -> Result<(), SandboxError> {
            unreachable!("exec-core tests never start agents")
        }

        async fn guest_ip(&self, _id: SandboxId) -> Option<std::net::Ipv4Addr> {
            None
        }

        async fn bind_session(
            &self,
            _session_id: SessionId,
            _sandbox_id: SandboxId,
            _binding_epoch: u64,
        ) -> Result<(), engram_core::SandboxError> {
            Ok(())
        }

        async fn unbind_session(&self, _session_id: SessionId) {}

        async fn send_prompt(
            &self,
            _sandbox_id: SandboxId,
            _prompt_id: String,
            _text: String,
            _mode: Option<String>,
        ) -> Result<(), SandboxError> {
            unreachable!("exec-core tests never send prompts")
        }
    }

    fn exec_test_state(
        streams: impl IntoIterator<Item = Vec<ExecEvent>>,
    ) -> (SharedState, Arc<SimMetadataStore>, Arc<ManualClock>) {
        let clock = ManualClock::new();
        let entropy = Arc::new(SimEntropy::seeded(0xE103));
        let meta = SimMetadataStore::new(clock.clone(), entropy.clone());
        let blob = Arc::new(MemBlobStorage::new());
        let services = crate::Services {
            meta: meta.clone(),
            host: Arc::new(StubExecHost::new(streams)),
            host_pool: Arc::new(engram_protocol::grpc_pool::GrpcHostPool::new()),
            secrets: Arc::new(engram_secrets_dev::InMemorySecretStore::new()),
            kek: Arc::new(engram_crypto::EnvVarKeyProvider::from_bytes(
                [0u8; 32], "test:v1",
            )),
            oci: Arc::new(engram_oci::OciClient::new(Arc::new(
                engram_oci::AnonymousResolver,
            ))),
            auth_resolver: Arc::new(engram_oci::AnonymousResolver),
            blob: blob.clone(),
            chunk_store: engram_chunk_store::ChunkStore::new(blob),
            materialize_dir: None,
            clock: clock.clone(),
            entropy,
        };
        (
            Arc::new(crate::AppState::new(
                crate::CoordinatorConfig::default(),
                services,
            )),
            meta,
            clock,
        )
    }

    async fn stage_exec_session(meta: &Arc<SimMetadataStore>) -> (SessionId, SandboxId) {
        let sandbox_id = SandboxId::new();
        let session_id = meta
            .create_session(SessionSpec {
                image: "test.invalid/exec:latest".into(),
                mode: Default::default(),
            })
            .await
            .expect("create exec test session");
        meta.transition_session_created(session_id, sandbox_id)
            .await
            .expect("bind exec test sandbox");
        meta.transition_session(
            session_id,
            SessionState::Active,
            engram_core::types::BindingDisposition::Retain,
        )
        .await
        .expect("activate exec test session");
        (session_id, sandbox_id)
    }

    fn durable_req(
        exec_id: &str,
        stdout_offset: Option<u64>,
        stderr_offset: Option<u64>,
    ) -> ExecRequest {
        ExecRequest {
            command: Some("true".into()),
            argv: None,
            env: HashMap::new(),
            workdir: None,
            timeout_secs: None,
            exec_id: Some(exec_id.into()),
            stdout_offset,
            stderr_offset,
            wake: Some(false),
        }
    }

    fn event_kinds(meta: &SimMetadataStore, session_id: SessionId) -> Vec<String> {
        meta.with_db(|db| {
            db.session_events
                .get(&session_id)
                .into_iter()
                .flatten()
                .map(|event| event.kind.clone())
                .collect()
        })
    }

    #[cfg(feature = "exec-history")]
    fn exec_started_ids(meta: &SimMetadataStore, session_id: SessionId) -> Vec<String> {
        meta.with_db(|db| {
            db.session_events
                .get(&session_id)
                .into_iter()
                .flatten()
                .filter(|event| event.kind == "exec_started")
                .filter_map(|event| {
                    event
                        .payload
                        .get("exec_id")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string)
                })
                .collect()
        })
    }

    #[cfg(feature = "exec-history")]
    fn exec_completed_statuses(meta: &SimMetadataStore, session_id: SessionId) -> Vec<Option<i64>> {
        meta.with_db(|db| {
            db.session_events
                .get(&session_id)
                .into_iter()
                .flatten()
                .filter(|event| event.kind == "exec_completed")
                .map(|event| {
                    event
                        .payload
                        .get("exit_status")
                        .and_then(serde_json::Value::as_i64)
                })
                .collect()
        })
    }

    fn req(env: &[(&str, &str)], workdir: Option<&str>) -> ExecRequest {
        ExecRequest {
            command: Some("true".into()),
            argv: None,
            env: env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            workdir: workdir.map(str::to_string),
            timeout_secs: None,
            exec_id: None,
            stdout_offset: None,
            stderr_offset: None,
            wake: None,
        }
    }

    #[test]
    fn request_env_reaches_the_host_and_session_id_wins() {
        let session = SessionId::new();
        let sandbox_req = build_exec(req(&[("B", "req")], None), session, None).unwrap();
        assert_eq!(sandbox_req.env.get("B").map(String::as_str), Some("req"));
        assert_eq!(
            sandbox_req.env.get("ENGRAM_SESSION_ID").map(String::as_str),
            Some(session.to_string().as_str()),
        );
    }

    #[test]
    fn request_cannot_clobber_session_id() {
        let session = SessionId::new();
        let sandbox_req =
            build_exec(req(&[("ENGRAM_SESSION_ID", "evil")], None), session, None).unwrap();
        assert_eq!(
            sandbox_req.env.get("ENGRAM_SESSION_ID").map(String::as_str),
            Some(session.to_string().as_str()),
        );
    }

    #[test]
    fn durable_attach_fields_reach_the_host_request_unchanged() {
        let session = SessionId::new();
        let mut request = req(&[], None);
        request.exec_id = Some("exec:caller-ticket".into());
        request.stdout_offset = Some(123);
        request.stderr_offset = Some(456);
        request.wake = Some(false);
        let sandbox_req = build_exec(request, session, None).unwrap();
        assert_eq!(sandbox_req.exec_id.as_deref(), Some("exec:caller-ticket"));
        assert_eq!(sandbox_req.stdout_offset, Some(123));
        assert_eq!(sandbox_req.stderr_offset, Some(456));
        assert_eq!(sandbox_req.wake, Some(false));
    }

    #[test]
    fn workdir_defaults_to_manifest_but_request_wins() {
        let session = SessionId::new();
        // No request workdir → the manifest default applies.
        let with_default = build_exec(req(&[], None), session, Some("/workspace".into())).unwrap();
        assert_eq!(with_default.workdir.as_deref(), Some("/workspace"));
        // Request workdir wins over the manifest default.
        let overridden = build_exec(
            req(&[], Some("/tmp/here")),
            session,
            Some("/workspace".into()),
        )
        .unwrap();
        assert_eq!(overridden.workdir.as_deref(), Some("/tmp/here"));
        // Neither set → None (sandbox's own default cwd).
        let neither = build_exec(req(&[], None), session, None).unwrap();
        assert_eq!(neither.workdir, None);
    }

    #[cfg(feature = "exec-history")]
    #[tokio::test]
    async fn exec_started_is_persisted_only_for_zero_offset_attaches() {
        for (stdout_offset, stderr_offset, expected_started) in [
            (None, None, 1),
            (Some(0), Some(0), 1),
            (Some(6), Some(0), 0),
        ] {
            let (state, meta, _clock) = exec_test_state([vec![ExecEvent::Exit(Some(0))]]);
            let (session_id, _sandbox_id) = stage_exec_session(&meta).await;
            let (_exec_id, mut body) = exec_stream_core(
                &state,
                session_id,
                durable_req("exec:lifecycle", stdout_offset, stderr_offset),
            )
            .await
            .expect("start exec stream");
            while let Some(item) = body.next().await {
                item.expect("genuine exit stream is successful");
            }

            let started = event_kinds(&meta, session_id)
                .into_iter()
                .filter(|kind| kind == "exec_started")
                .count();
            assert_eq!(
                started, expected_started,
                "stdout_offset={stdout_offset:?}, stderr_offset={stderr_offset:?}"
            );
        }
    }

    #[cfg(feature = "exec-history")]
    #[tokio::test]
    async fn zero_byte_reattach_deduplicates_exec_started_by_exec_id() {
        let (state, meta, _clock) = exec_test_state([
            vec![ExecEvent::Exit(Some(0))],
            vec![ExecEvent::Exit(Some(0))],
            vec![ExecEvent::Exit(Some(0))],
        ]);
        let (session_id, _sandbox_id) = stage_exec_session(&meta).await;

        for exec_id in ["exec:zero-byte", "exec:zero-byte", "exec:different"] {
            let (_exec_id, mut body) =
                exec_stream_core(&state, session_id, durable_req(exec_id, Some(0), Some(0)))
                    .await
                    .expect("start exec stream");
            while let Some(item) = body.next().await {
                item.expect("genuine exit stream is successful");
            }
        }

        assert_eq!(
            exec_started_ids(&meta, session_id),
            vec!["exec:zero-byte", "exec:different"]
        );
    }

    #[tokio::test]
    async fn backend_end_without_exit_yields_retryable_error_and_no_completion() {
        let (state, meta, _clock) =
            exec_test_state([vec![ExecEvent::Stdout(Bytes::from_static(b"partial"))]]);
        let (session_id, _sandbox_id) = stage_exec_session(&meta).await;
        let (_exec_id, mut body) =
            exec_stream_core(&state, session_id, durable_req("exec:severed", None, None))
                .await
                .expect("start exec stream");

        assert!(matches!(
            body.next().await,
            Some(Ok(ExecStreamEvent::Stdout(bytes))) if bytes == b"partial"
        ));
        match body.next().await {
            Some(Err(ApiError::Unavailable(message))) => {
                assert!(message.contains("recoverable"));
                assert!(message.contains("same exec_id"));
            }
            other => panic!("expected retryable unavailable error, got {other:?}"),
        }
        assert!(body.next().await.is_none());

        let kinds = event_kinds(&meta, session_id);
        assert_eq!(
            kinds
                .iter()
                .filter(|kind| kind.as_str() == "exec_completed")
                .count(),
            0
        );
    }

    #[cfg(feature = "exec-history")]
    #[tokio::test]
    async fn genuine_exit_persists_exactly_one_completion() {
        let (state, meta, _clock) = exec_test_state([vec![ExecEvent::Exit(Some(7))]]);
        let (session_id, _sandbox_id) = stage_exec_session(&meta).await;
        let (_exec_id, mut body) = exec_stream_core(
            &state,
            session_id,
            durable_req("exec:completed", None, None),
        )
        .await
        .expect("start exec stream");

        assert!(matches!(
            body.next().await,
            Some(Ok(ExecStreamEvent::Exit {
                exit_status: Some(7),
                ..
            }))
        ));
        assert!(body.next().await.is_none());
        let kinds = event_kinds(&meta, session_id);
        assert_eq!(
            kinds
                .iter()
                .filter(|kind| kind.as_str() == "exec_completed")
                .count(),
            1
        );
    }

    #[cfg(feature = "exec-history")]
    #[tokio::test]
    async fn refusal_cannot_poison_later_genuine_completion_for_same_exec_id() {
        let (state, meta, _clock) = exec_test_state([
            vec![ExecEvent::Refused("first writer wins".into())],
            vec![ExecEvent::Exit(Some(0))],
        ]);
        let (session_id, _sandbox_id) = stage_exec_session(&meta).await;
        let exec_id = "exec:refusal-poisoning";

        let (_id, mut body) =
            exec_stream_core(&state, session_id, durable_req(exec_id, None, None))
                .await
                .expect("start refused exec stream");
        match body.next().await {
            Some(Err(ApiError::Conflict(message))) => {
                assert!(message.starts_with("exec refused: "), "{message}");
                assert!(message.contains("first writer wins"), "{message}");
            }
            other => panic!("expected terminal refusal error, got {other:?}"),
        }
        assert!(body.next().await.is_none());
        assert!(
            exec_completed_statuses(&meta, session_id).is_empty(),
            "a refusal must never persist exec_completed"
        );
        // The taxonomy: a refusal records NO lifecycle rows. A stray
        // exec_started here would also poison the ticket's start-dedup, so
        // the later real run's start would be suppressed.
        assert!(
            exec_started_ids(&meta, session_id).is_empty(),
            "a refusal must never persist exec_started"
        );

        let (_id, mut body) =
            exec_stream_core(&state, session_id, durable_req(exec_id, Some(0), Some(0)))
                .await
                .expect("start genuine replay stream");
        assert!(matches!(
            body.next().await,
            Some(Ok(ExecStreamEvent::Exit {
                exit_status: Some(0),
                ..
            }))
        ));
        assert!(body.next().await.is_none());
        assert_eq!(exec_completed_statuses(&meta, session_id), vec![Some(0)]);
        // The real run's start WAS recorded — the refusal did not consume
        // the dedup slot.
        assert_eq!(
            exec_started_ids(&meta, session_id),
            vec![exec_id.to_string()],
            "the genuine run must record exactly one exec_started"
        );
    }

    /// The ADR's own happy path: a checkpoint severs the delivering attach,
    /// the caller re-attaches, and the journal's Exit lands on a LATER
    /// `exec_stream_core` call. `exec_completed` must land exactly once and
    /// `wall_ms` must span from the logged `exec_started`, not just the
    /// attach segment that happened to deliver the Exit.
    #[cfg(feature = "exec-history")]
    #[tokio::test]
    async fn completed_journal_replay_deduplicates_exec_completed_with_true_wall() {
        let (state, meta, clock) = exec_test_state([
            // Attach 1: severed after partial output, no Exit.
            vec![ExecEvent::Stdout(Bytes::from_static(b"partial"))],
            // Attach 2: the journal delivers the real Exit.
            vec![ExecEvent::Exit(Some(0))],
            // Attach 3: a later caller replays the already-complete journal.
            vec![ExecEvent::Exit(Some(0))],
        ]);
        let (session_id, _sandbox_id) = stage_exec_session(&meta).await;
        let exec_id = "exec:true-wall";

        let (_id, mut body) =
            exec_stream_core(&state, session_id, durable_req(exec_id, None, None))
                .await
                .expect("start exec stream");
        assert!(matches!(
            body.next().await,
            Some(Ok(ExecStreamEvent::Stdout(bytes))) if bytes == b"partial"
        ));
        assert!(matches!(
            body.next().await,
            Some(Err(ApiError::Unavailable(_)))
        ));
        assert!(body.next().await.is_none());

        // The command keeps running in the guest for a minute before the
        // caller's re-attach picks the result up.
        clock.advance(Duration::from_secs(60));
        let (_id, mut body) =
            exec_stream_core(&state, session_id, durable_req(exec_id, Some(7), Some(0)))
                .await
                .expect("re-attach exec stream");
        match body.next().await {
            Some(Ok(ExecStreamEvent::Exit {
                exit_status: Some(0),
                rusage,
            })) => assert_eq!(
                rusage.wall_ms, 60_000,
                "wall_ms must span from the logged exec_started, not the delivering attach segment"
            ),
            other => panic!("expected the journal's Exit, got {other:?}"),
        }
        assert!(body.next().await.is_none());

        clock.advance(Duration::from_secs(10));
        let (_id, mut body) =
            exec_stream_core(&state, session_id, durable_req(exec_id, Some(7), Some(0)))
                .await
                .expect("replay exec stream");
        assert!(matches!(
            body.next().await,
            Some(Ok(ExecStreamEvent::Exit {
                exit_status: Some(0),
                ..
            }))
        ));
        assert!(body.next().await.is_none());

        let completions = event_kinds(&meta, session_id)
            .into_iter()
            .filter(|kind| kind == "exec_completed")
            .count();
        assert_eq!(
            completions, 1,
            "a replay of an already-complete journal must not append another exec_completed"
        );
    }

    /// A silent command (the ADR's non-tty `git clone`) delivers its Exit as
    /// the FIRST coordinator-level frame — agentd's wire `Started` never
    /// reaches this layer. The deferred `exec_started` must therefore be
    /// stamped with the ATTACH time, not the first-frame delivery time, or
    /// `wall_ms` collapses to ~0 for exactly the exec shape ADR 0103 exists
    /// to make durable.
    #[cfg(feature = "exec-history")]
    #[tokio::test]
    async fn silent_exec_wall_spans_from_attach_not_first_frame() {
        let (state, meta, clock) = exec_test_state([vec![ExecEvent::Exit(Some(0))]]);
        let (session_id, _sandbox_id) = stage_exec_session(&meta).await;
        let exec_id = "exec:silent-wall";

        let (_id, mut body) =
            exec_stream_core(&state, session_id, durable_req(exec_id, None, None))
                .await
                .expect("start exec stream");
        // The command runs silently for 45s before its journal Exit is the
        // first (and only) frame this attach delivers.
        clock.advance(Duration::from_secs(45));
        match body.next().await {
            Some(Ok(ExecStreamEvent::Exit {
                exit_status: Some(0),
                rusage,
            })) => assert_eq!(
                rusage.wall_ms, 45_000,
                "wall_ms must span from attach, not from the first delivered frame"
            ),
            other => panic!("expected the exit, got {other:?}"),
        }
        assert!(body.next().await.is_none());
        assert_eq!(
            exec_started_ids(&meta, session_id),
            vec![exec_id.to_string()]
        );
    }

    /// ADR 0103 "known defect" fix: output recording is
    /// observation-independent. A zero-offset re-attach replays bytes the
    /// log already holds; those bytes still STREAM to the caller but must
    /// not be recorded twice — and a chunk straddling the recorded
    /// high-water mark is trimmed at the RAW byte boundary, so the rows
    /// reconstruct the output exactly once with exact range stamps.
    #[cfg(feature = "exec-history")]
    #[tokio::test]
    async fn zero_offset_replay_records_output_rows_exactly_once() {
        let (state, meta, _clock) = exec_test_state([
            // Attach 1: "hello" lands, then severed without Exit.
            vec![ExecEvent::Stdout(Bytes::from_static(b"hello"))],
            // Attach 2 from offset 0: the journal replays everything plus
            // the tail as ONE straddling chunk, then the real Exit.
            vec![
                ExecEvent::Stdout(Bytes::from_static(b"hello world")),
                ExecEvent::Exit(Some(0)),
            ],
        ]);
        let (session_id, _sandbox_id) = stage_exec_session(&meta).await;
        let exec_id = "exec:record-once";

        let (_id, mut body) =
            exec_stream_core(&state, session_id, durable_req(exec_id, None, None))
                .await
                .expect("start exec stream");
        assert!(matches!(
            body.next().await,
            Some(Ok(ExecStreamEvent::Stdout(bytes))) if bytes == b"hello"
        ));
        assert!(matches!(
            body.next().await,
            Some(Err(ApiError::Unavailable(_)))
        ));
        assert!(body.next().await.is_none());

        let (_id, mut body) =
            exec_stream_core(&state, session_id, durable_req(exec_id, Some(0), Some(0)))
                .await
                .expect("re-attach exec stream");
        // The caller asked for byte 0, so the full replay still streams.
        assert!(matches!(
            body.next().await,
            Some(Ok(ExecStreamEvent::Stdout(bytes))) if bytes == b"hello world"
        ));
        assert!(matches!(
            body.next().await,
            Some(Ok(ExecStreamEvent::Exit {
                exit_status: Some(0),
                ..
            }))
        ));
        assert!(body.next().await.is_none());

        let rows: Vec<(String, u64, u64)> = meta.with_db(|db| {
            db.session_events
                .get(&session_id)
                .into_iter()
                .flatten()
                .filter(|event| {
                    event.kind == "stdout" && event.payload["exec_id"].as_str() == Some(exec_id)
                })
                .map(|event| {
                    (
                        event.payload["chunk"]
                            .as_str()
                            .unwrap_or_default()
                            .to_string(),
                        event.payload["bytes_start"].as_u64().unwrap_or(u64::MAX),
                        event.payload["bytes_end"].as_u64().unwrap_or(u64::MAX),
                    )
                })
                .collect()
        });
        let assembled: String = rows.iter().map(|(chunk, _, _)| chunk.as_str()).collect();
        assert_eq!(
            assembled, "hello world",
            "recorded rows must reconstruct the output exactly once, got rows {rows:?}"
        );
        assert_eq!(
            rows,
            vec![("hello".to_string(), 0, 5), (" world".to_string(), 5, 11),],
            "the straddling replay chunk must be trimmed at the recorded high-water mark"
        );
    }

    #[cfg(not(feature = "exec-history"))]
    #[tokio::test]
    async fn stream_without_recording() {
        let (state, meta, _) = exec_test_state([vec![
            ExecEvent::Stdout(Bytes::from_static(b"out")),
            ExecEvent::Stderr(Bytes::from_static(b"err")),
            ExecEvent::Exit(Some(3)),
        ]]);
        let (id, _) = stage_exec_session(&meta).await;
        let before = event_kinds(&meta, id);
        let (_, mut stream) = exec_stream_core(&state, id, durable_req("exec:live", None, None))
            .await
            .unwrap();
        assert!(matches!(stream.next().await,Some(Ok(ExecStreamEvent::Stdout(b))) if b==b"out"));
        assert!(matches!(stream.next().await,Some(Ok(ExecStreamEvent::Stderr(b))) if b==b"err"));
        assert!(matches!(
            stream.next().await,
            Some(Ok(ExecStreamEvent::Exit {
                exit_status: Some(3),
                ..
            }))
        ));
        assert_eq!(before, event_kinds(&meta, id));
    }
}
