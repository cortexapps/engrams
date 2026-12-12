//! In-process integration tests for the app-gRPC surface (ADR 0051).
//! The coordinator's web-facing REST surface is gone; the
//! orchestrator drives the coordinator exclusively over the four tonic
//! services in `grpc_app/` (SessionService, ShellRelayService,
//! FleetService, ImageService). This file is the gRPC replacement for the
//! REST coverage that `tests/api.rs` used to carry over `tower::oneshot`
//! against `api::router`.
//!
//! It serves the real `grpc_app::server` router on an ephemeral
//! 127.0.0.1 port and drives real tonic clients through it, exercising:
//!   - bearer auth: valid / missing / wrong → Unauthenticated; a server
//!     configured with ZERO tokens fails closed (the deliberate opposite
//!     of the old axum empty-list dev bypass);
//!   - SessionService create → get → list → delete round-trips;
//!   - bad-UUID → InvalidArgument, not-found → NotFound error mapping;
//!   - FleetService list_hosts + get_storage_summary;
//!   - ImageService list_enabled_images.
//!
//! The metadata store is `engram_sim::SimMetadataStore` (ADR 0098 D4) —
//! the conformance-tested in-memory `MetadataStore` — so create / get /
//! list / delete round-trips (and the op-log-driven DeleteSession) are
//! exercised against the same observable semantics PostgresStore has.

// tests drive a live system; wall clock/OS entropy here is input, not a decision source (ADR 0098 D1)
#![allow(clippy::disallowed_methods)]

use engram_core::types::BindingDisposition;
use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use engram_coordinator::{grpc_app, AppState, CoordinatorConfig, Services};
use engram_core::traits::MetadataStore;
use engram_core::types::outbox::OutboxRow;
use engram_core::types::{SessionSpec, SessionState};
use engram_core::SessionId;
use engram_protocol::app;
use engram_protocol::app::session_service_server::SessionService as _;
use engram_sandbox_process::ProcessBackend;
use engram_secrets_dev::InMemorySecretStore;
use engram_sim::{SimEntropy, SimMetadataStore};

// ADR 0098 D4: the hand-rolled `MockMetadataStore` (a self-contained copy
// of tests/api.rs's) is retired onto the conformance-tested
// `SimMetadataStore`. Sessions are staged through REAL store calls; the
// event log and outbox are read back through the store's own state
// (helpers below) rather than a mock's raw HashMaps.

fn sim_meta() -> Arc<SimMetadataStore> {
    SimMetadataStore::new(
        Arc::new(engram_core::traits::SystemClock::new()),
        Arc::new(SimEntropy::seeded(0x6A9C)),
    )
}

/// Every persisted event for `sid` as `(kind, payload)` — the faithful
/// store keeps them in its event log like PG does (the retired mock
/// exposed a raw HashMap).
fn session_events(meta: &SimMetadataStore, sid: SessionId) -> Vec<(String, serde_json::Value)> {
    meta.with_db(|db| {
        db.session_events
            .get(&sid)
            .into_iter()
            .flatten()
            .map(|e| (e.kind.clone(), e.payload.clone()))
            .collect()
    })
}

/// The outbox keyed by prompt_id (the store's own table).
fn outbox_rows(meta: &SimMetadataStore) -> std::collections::BTreeMap<String, OutboxRow> {
    meta.with_db(|db| db.outbox.clone())
}

// ---------------------------------------------------------------------
// Fixture: a fully-wired AppState over in-memory components, mirroring
// tests/api.rs::build_app_with_tokens. The REST `auth_tokens` and the
// app-gRPC `app_grpc_tokens` get the same list. An empty list fails closed.
// ---------------------------------------------------------------------

/// Token the test server is configured with — the happy-path credential.
const TEST_TOKEN: &str = "test-app-grpc-token";

fn test_state(app_grpc_tokens: Vec<String>) -> (Arc<AppState>, Arc<SimMetadataStore>) {
    let meta = sim_meta();
    let sandbox_dir = tempfile::tempdir().expect("sandbox tempdir").keep();
    let blob = || {
        Arc::new(engram_storage_local::LocalBlobStorage::new(
            std::env::temp_dir().join("engram-blobs-test"),
        ))
    };
    let services = Services {
        meta: meta.clone(),
        host: Arc::new(engram_host_agent::LocalHostClient::with_noop_hub(Arc::new(
            ProcessBackend::new(sandbox_dir),
        ))),
        secrets: Arc::new(InMemorySecretStore::new()),
        kek: Arc::new(engram_crypto::EnvVarKeyProvider::from_bytes(
            [0u8; 32], "test:v1",
        )),
        oci: Arc::new(engram_oci::OciClient::new(Arc::new(
            engram_oci::AnonymousResolver,
        ))),
        auth_resolver: Arc::new(engram_oci::AnonymousResolver),
        blob: blob(),
        chunk_store: engram_chunk_store::ChunkStore::new(blob()),
        host_pool: Arc::new(engram_protocol::grpc_pool::GrpcHostPool::new()),
        materialize_dir: None,
        clock: Arc::new(engram_core::traits::SystemClock::new()),
        entropy: Arc::new(engram_core::traits::OsEntropy),
    };
    let cfg = CoordinatorConfig {
        default_image_version: "warm-bootstrap".into(),
        auth_tokens: app_grpc_tokens.clone(),
        app_grpc_tokens,
        ..CoordinatorConfig::default()
    };
    (Arc::new(AppState::new(cfg, services)), meta)
}

/// Bring up the app-gRPC server on an ephemeral port; returns the dial
/// address and the join handle so the caller can `abort()` it.
async fn serve(state: Arc<AppState>) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");
    let incoming = tonic::transport::server::TcpIncoming::from(listener).with_nodelay(Some(true));
    let handle = tokio::spawn(async move {
        let _ = grpc_app::server(state).serve_with_incoming(incoming).await;
    });
    (addr, handle)
}

/// Dial the app-gRPC server at `addr` and return a connected channel.
async fn dial(addr: std::net::SocketAddr) -> tonic::transport::Channel {
    tonic::transport::Endpoint::from_shared(format!("http://{addr}"))
        .expect("endpoint uri")
        .connect()
        .await
        .expect("dial app gRPC")
}

/// tonic interceptor that stamps `Authorization: Bearer <token>` onto
/// every outbound request.
#[allow(clippy::result_large_err)]
fn bearer(
    token: &'static str,
) -> impl FnMut(tonic::Request<()>) -> Result<tonic::Request<()>, tonic::Status> + Clone {
    move |mut req: tonic::Request<()>| {
        req.metadata_mut().insert(
            "authorization",
            format!("Bearer {token}").parse().expect("ascii header"),
        );
        Ok(req)
    }
}

/// Minimal `EnabledImage` row for the ImageService list + update tests
/// (ADR 0080: the summary's `config` mirrors the row's image_config).
/// `suggested_vcpus` is set because `ImageConfig::validate` requires it
/// (ADR 0048), so an UpdateImage that round-trips this config validates
/// AND diffs clean against the row (no phantom `resources` change).
/// Stage `enabled_image(uri)` faithfully: `enabled_images.base_snapshot_id`
/// is NOT NULL + FK to `snapshots` in PG (migration 0038) and SimMeta
/// asserts it — record the session-less template base snapshot first
/// (migration 0028), exactly as the enable pipeline does.
async fn stage_enabled_image(meta: &dyn MetadataStore, uri: &str) {
    let now = Utc::now();
    let base_id = engram_core::SnapshotId::new();
    meta.record_snapshot(engram_core::types::snapshot::SnapshotRecord {
        id: base_id,
        session_id: None,
        host_id: None,
        image_version: format!("{uri}#base"),
        size_bytes: 0,
        created_at: now,
        last_accessed_at: now,
        swap_manifest: None,
        disk_manifest: None,
        memory_manifest: None,
        recoverable: true,
        aux_bundles: Vec::new(),
        events_cursor: None,
        fc_snapshot_version: None,
    })
    .await
    .expect("stage template base snapshot");
    let mut img = enabled_image(uri);
    img.base_snapshot_id = Some(base_id);
    // Denormalized manifest pair: NOT NULL since migration 0043.
    img.base_snapshot_disk_manifest = Some(engram_core::types::manifest::ManifestRef::new());
    img.base_snapshot_memory_manifest = Some(engram_core::types::manifest::ManifestRef::new());
    meta.upsert_enabled_image(img)
        .await
        .expect("seed enabled image");
}

fn enabled_image(uri: &str) -> engram_core::types::EnabledImage {
    let now = Utc::now();
    engram_core::types::EnabledImage {
        id: uuid::Uuid::new_v4(),
        image_uri: uri.to_string(),
        image_config: engram_core::types::image::ImageConfig {
            name: "test".into(),
            resources: engram_core::types::image::ResourceHints {
                suggested_vcpus: Some(1),
                ..Default::default()
            },
            ..Default::default()
        },
        oci_defaults: Default::default(),
        manifest_digest: "sha256:0000".to_string(),
        disk_manifest: None,
        base_snapshot_id: None,
        base_snapshot_disk_manifest: None,
        base_snapshot_memory_manifest: None,
        last_refreshed_at: now,
        created_at: now,
        updated_at: None,
        soft_deleted_at: None,
    }
}

// =====================================================================
// Auth (ADR 0051 §5) — replaces tests/api.rs auth_* REST middleware tests
// =====================================================================

/// Happy path: a server configured with `TEST_TOKEN`, called with a
/// matching bearer, passes auth on every service. Proves each of the
/// four services is mounted and answering against the in-memory state.
#[tokio::test]
async fn app_grpc_valid_bearer_reaches_every_service() {
    let (state, _meta) = test_state(vec![TEST_TOKEN.into()]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;

    // SessionService.ListSessions — empty against fresh state.
    let resp = app::session_service_client::SessionServiceClient::with_interceptor(
        channel.clone(),
        bearer(TEST_TOKEN),
    )
    .list_sessions(app::ListSessionsRequest::default())
    .await
    .expect("ListSessions must succeed with a valid bearer");
    assert!(
        resp.into_inner().sessions.is_empty(),
        "fresh state has no sessions"
    );

    // FleetService.ListHosts — empty.
    let resp = app::fleet_service_client::FleetServiceClient::with_interceptor(
        channel.clone(),
        bearer(TEST_TOKEN),
    )
    .list_hosts(app::ListHostsRequest::default())
    .await
    .expect("FleetService ListHosts must succeed");
    assert!(resp.into_inner().hosts.is_empty(), "no hosts");

    // ImageService.ListEnabledImages — empty.
    let resp = app::image_service_client::ImageServiceClient::with_interceptor(
        channel.clone(),
        bearer(TEST_TOKEN),
    )
    .list_enabled_images(app::ListEnabledImagesRequest::default())
    .await
    .expect("ImageService ListEnabledImages must succeed");
    assert!(resp.into_inner().images.is_empty(), "no images");

    // ShellRelayService.Relay — an empty inbound stream returns
    // InvalidArgument (no open frame), proving the service is mounted and
    // the auth check passed (we'd see Unauthenticated otherwise).
    let outbound = tokio_stream::iter(Vec::<app::RelayShellRequest>::new());
    let err = app::shell_relay_service_client::ShellRelayServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    )
    .relay(outbound)
    .await
    .expect_err("Relay: empty stream must return InvalidArgument (no open frame)");
    assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");

    server.abort();
}

/// On a token-configured server, a call with no bearer and a call with
/// the wrong bearer are both rejected `Unauthenticated`. Replaces the
/// REST `auth_rejects_*` middleware tests.
#[tokio::test]
async fn app_grpc_rejects_missing_and_wrong_bearer() {
    let (state, _meta) = test_state(vec![TEST_TOKEN.into()]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;

    // No Authorization metadata at all.
    let err = app::session_service_client::SessionServiceClient::new(channel.clone())
        .list_sessions(app::ListSessionsRequest::default())
        .await
        .expect_err("missing bearer must be refused");
    assert_eq!(err.code(), tonic::Code::Unauthenticated, "{err:?}");

    // A bearer that isn't in the allow-list.
    let err = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer("not-the-token"),
    )
    .list_sessions(app::ListSessionsRequest::default())
    .await
    .expect_err("wrong bearer must be refused");
    assert_eq!(err.code(), tonic::Code::Unauthenticated, "{err:?}");

    server.abort();
}

/// Fail-closed: a server built with ZERO configured tokens rejects
/// everything — even a syntactically valid bearer. The deliberate
/// opposite of the retired axum surface's empty-list dev bypass.
#[tokio::test]
async fn app_grpc_fails_closed_with_no_tokens_configured() {
    let (state, _meta) = test_state(vec![]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;

    let err = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    )
    .list_sessions(app::ListSessionsRequest::default())
    .await
    .expect_err("fail-closed: no tokens means reject everything");
    assert_eq!(err.code(), tonic::Code::Unauthenticated, "{err:?}");

    server.abort();
}

// =====================================================================
// SessionService CRUD — replaces the REST get/list/delete + error-mapping
// tests in tests/api.rs (the create path needs a live sandbox/host and is
// covered by the gated grpc_smoke.rs against a real stack).
// =====================================================================

/// Seed two sessions directly via the MetadataStore (the create RPC needs
/// a live sandbox), then drive GetSession / ListSessions / DeleteSession
/// over gRPC and assert the round-trips. Replaces REST
/// `get_session_*` / `list_sessions_*` / `delete_session_*`.
#[tokio::test]
async fn session_get_list_delete_round_trip() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);

    // Seed a live (Active) session and a terminal one so ListSessions
    // (live-only) filtering is exercised.
    let live_id = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".to_string(),
            mode: Default::default(),
        })
        .await
        .expect("seed live session");
    // Drive it to Active so list_active_sessions returns it.
    for target in [SessionState::Created, SessionState::Active] {
        meta.transition_session(live_id, target, BindingDisposition::Retain)
            .await
            .expect("transition to active");
    }

    let dead_id = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".to_string(),
            mode: Default::default(),
        })
        .await
        .expect("seed dead session");
    for target in [
        SessionState::Created,
        SessionState::Active,
        SessionState::Completed,
    ] {
        meta.transition_session(dead_id, target, BindingDisposition::Retain)
            .await
            .expect("transition to completed");
    }

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    // ---- GetSession on the live id ----
    let got = client
        .get_session(app::GetSessionRequest {
            session_id: live_id.to_string(),
        })
        .await
        .expect("GetSession must succeed")
        .into_inner()
        .session
        .expect("session must be present");
    assert_eq!(got.id, live_id.to_string(), "GetSession id mismatch");
    assert_eq!(got.image, "localhost:5001/demo:warm", "image mismatch");

    // ---- ListSessions returns only the live row ----
    let list = client
        .list_sessions(app::ListSessionsRequest::default())
        .await
        .expect("ListSessions must succeed")
        .into_inner();
    let ids: Vec<String> = list
        .sessions
        .iter()
        .filter_map(|item| item.session.as_ref().map(|s| s.id.clone()))
        .collect();
    assert!(
        ids.contains(&live_id.to_string()),
        "live session must be listed; got {ids:?}"
    );
    assert!(
        !ids.contains(&dead_id.to_string()),
        "completed session must NOT be in the live list; got {ids:?}"
    );

    // ---- DeleteSession transitions to terminal (row persists) ----
    client
        .delete_session(app::DeleteSessionRequest {
            session_id: live_id.to_string(),
        })
        .await
        .expect("DeleteSession must succeed");

    // The row still exists, now terminal, and no longer in the live list.
    let post = client
        .get_session(app::GetSessionRequest {
            session_id: live_id.to_string(),
        })
        .await
        .expect("GetSession after delete must still return the row")
        .into_inner()
        .session
        .expect("row persists after delete");
    assert!(
        matches!(
            post.status.as_str(),
            "completed" | "failed" | "dead" | "host_lost"
        ),
        "deleted session must be terminal, got {:?}",
        post.status
    );

    server.abort();
}

fn complete_tool_call_service(state: Arc<AppState>) -> grpc_app::AppSessionService {
    grpc_app::AppSessionService {
        state,
        auth: Arc::new(grpc_app::auth::BearerAuth::new(vec![TEST_TOKEN.into()])),
    }
}

fn complete_tool_call_request(
    message: app::CompleteToolCallRequest,
) -> tonic::Request<app::CompleteToolCallRequest> {
    let mut req = tonic::Request::new(message);
    req.metadata_mut().insert(
        "authorization",
        format!("Bearer {TEST_TOKEN}")
            .parse()
            .expect("ascii header"),
    );
    req
}

#[tokio::test]
async fn complete_tool_call_appends_submitted_event_and_enqueues_outbox() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    let session_id = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".into(),
            mode: Default::default(),
        })
        .await
        .expect("seed session");
    let service = complete_tool_call_service(state);

    service
        .complete_tool_call(complete_tool_call_request(app::CompleteToolCallRequest {
            session_id: session_id.to_string(),
            tool_call_id: "call_1".into(),
            result_json: r#" { "saved": true } "#.into(),
        }))
        .await
        .expect("CompleteToolCall must succeed");

    let events = session_events(&meta, session_id);
    let submitted = events
        .iter()
        .find(|(kind, _)| kind == "tool_result_submitted")
        .expect("tool_result_submitted event");
    assert_eq!(submitted.1["tool_call_id"], "call_1");
    assert_eq!(submitted.1["result_json"], r#" { "saved": true } "#);

    let outbox = outbox_rows(&meta);
    let outbox_id = engram_core::types::outbox::tool_result_outbox_id(session_id, "call_1");
    let row = outbox.get(&outbox_id).expect("tool result outbox row");
    assert_eq!(row.kind, engram_core::types::outbox::OutboxKind::ToolResult);
    assert_eq!(row.payload["tool_call_id"], "call_1");
    assert_eq!(row.payload["result_json"], r#" { "saved": true } "#);
}

#[tokio::test]
async fn complete_tool_call_rejects_empty_tool_call_id() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    let session_id = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".into(),
            mode: Default::default(),
        })
        .await
        .expect("seed session");
    let service = complete_tool_call_service(state);

    let err = service
        .complete_tool_call(complete_tool_call_request(app::CompleteToolCallRequest {
            session_id: session_id.to_string(),
            tool_call_id: String::new(),
            result_json: "{}".into(),
        }))
        .await
        .expect_err("empty tool_call_id must be rejected");
    assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");
    assert!(outbox_rows(&meta).is_empty());
}

#[tokio::test]
async fn complete_tool_call_rejects_terminal_session() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    let session_id = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".into(),
            mode: Default::default(),
        })
        .await
        .expect("seed session");
    for target in [
        SessionState::Created,
        SessionState::Active,
        SessionState::Completed,
    ] {
        meta.transition_session(session_id, target, BindingDisposition::Retain)
            .await
            .expect("transition session");
    }
    let service = complete_tool_call_service(state);

    let err = service
        .complete_tool_call(complete_tool_call_request(app::CompleteToolCallRequest {
            session_id: session_id.to_string(),
            tool_call_id: "call_1".into(),
            result_json: "{}".into(),
        }))
        .await
        .expect_err("terminal session must be rejected");
    assert_eq!(err.code(), tonic::Code::FailedPrecondition, "{err:?}");
    assert!(outbox_rows(&meta).is_empty());
}

#[tokio::test]
async fn complete_tool_call_is_idempotent_on_tool_call_id() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    let session_id = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".into(),
            mode: Default::default(),
        })
        .await
        .expect("seed session");
    let service = complete_tool_call_service(state);

    // A genuine retry resends IDENTICAL bytes; the tool_call_id-derived
    // prompt_id dedupes it to one outbox row. (The retired mock accepted a
    // same-id retry carrying a DIFFERENT payload and let the first win; the
    // faithful store — matching PostgresStore's ON CONFLICT + payload
    // compare — rejects that as a Conflict, so this scenario resends the
    // same payload, which is what a real retry does.)
    for _ in 0..2 {
        service
            .complete_tool_call(complete_tool_call_request(app::CompleteToolCallRequest {
                session_id: session_id.to_string(),
                tool_call_id: "call_1".into(),
                result_json: r#"{"saved":true}"#.into(),
            }))
            .await
            .expect("identical CompleteToolCall retry must succeed");
    }

    let outbox = outbox_rows(&meta);
    assert_eq!(outbox.len(), 1, "prompt_id uniqueness must dedupe retries");
    let outbox_id = engram_core::types::outbox::tool_result_outbox_id(session_id, "call_1");
    assert_eq!(
        outbox[&outbox_id].payload["result_json"], r#"{"saved":true}"#,
        "the deduped row carries the submitted result"
    );
}

#[tokio::test]
async fn complete_tool_call_namespaces_outbox_identity_by_session() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    let first = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".into(),
            mode: Default::default(),
        })
        .await
        .expect("seed first session");
    let second = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".into(),
            mode: Default::default(),
        })
        .await
        .expect("seed second session");
    let service = complete_tool_call_service(state);

    for session_id in [first, second] {
        service
            .complete_tool_call(complete_tool_call_request(app::CompleteToolCallRequest {
                session_id: session_id.to_string(),
                tool_call_id: "shared-call".into(),
                result_json: r#"{"saved":true}"#.into(),
            }))
            .await
            .expect("same call id in another session must succeed");
    }

    let outbox = outbox_rows(&meta);
    assert!(
        outbox.contains_key(&engram_core::types::outbox::tool_result_outbox_id(
            first,
            "shared-call"
        ))
    );
    assert!(
        outbox.contains_key(&engram_core::types::outbox::tool_result_outbox_id(
            second,
            "shared-call"
        ))
    );
}

/// GetSession with a malformed (non-UUID) session id maps to
/// InvalidArgument; an unknown-but-valid UUID maps to NotFound. Replaces
/// REST `get_session_returns_400_for_malformed_id` /
/// `get_session_returns_404_for_unknown_id`.
#[tokio::test]
async fn session_get_bad_uuid_and_not_found_mapping() {
    let (state, _meta) = test_state(vec![TEST_TOKEN.into()]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let err = client
        .get_session(app::GetSessionRequest {
            session_id: "not-a-uuid".to_string(),
        })
        .await
        .expect_err("malformed id must error");
    assert_eq!(
        err.code(),
        tonic::Code::InvalidArgument,
        "malformed session id → InvalidArgument: {err:?}"
    );

    let unknown = SessionId::new();
    let err = client
        .get_session(app::GetSessionRequest {
            session_id: unknown.to_string(),
        })
        .await
        .expect_err("unknown id must error");
    assert_eq!(
        err.code(),
        tonic::Code::NotFound,
        "unknown session id → NotFound: {err:?}"
    );

    server.abort();
}

/// CreateSession against an image that is not enabled returns
/// InvalidArgument (the image gate runs before any sandbox work).
/// Replaces REST `create_session_with_unknown_image_returns_400`.
#[tokio::test]
async fn create_session_unknown_image_is_invalid_argument() {
    let (state, _meta) = test_state(vec![TEST_TOKEN.into()]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let err = client
        .create_session(app::CreateSessionRequest {
            capabilities: Vec::new(),
            integration_policy_json: String::new(),
            requested_session_id: None,
            selected_skills: Vec::new(),
            apps: Vec::new(),
            image_uri: "localhost:5001/never-enabled:warm".into(),
            mode: "agent".into(),
            prompt: None,
            harness_env: HashMap::new(),
            secrets: HashMap::new(),
            oauth_credential: None,
            prompt_id: None,
            // ADR 0062: unused — this create fails at the unknown-image lookup
            // before harness resolution.
            harness: None,
            harness_mode: None,
            labels: Default::default(),
            policy: None,
        })
        .await
        .expect_err("non-enabled image must error");
    assert_eq!(
        err.code(),
        tonic::Code::InvalidArgument,
        "non-enabled image → InvalidArgument: {err:?}"
    );

    server.abort();
}

/// Labels are a create-time contract: a violation is InvalidArgument
/// that names the labels, and it is checked before the image lookup.
#[tokio::test]
async fn create_session_invalid_labels_is_invalid_argument() {
    let (state, _meta) = test_state(vec![TEST_TOKEN.into()]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let too_many: HashMap<String, String> = (0..=engram_core::types::labels::MAX_LABELS)
        .map(|i| (format!("k{i}"), "v".to_string()))
        .collect();
    for labels in [
        HashMap::from([("Team".to_string(), "a".to_string())]),
        HashMap::from([(String::new(), "a".to_string())]),
        HashMap::from([(
            "team".to_string(),
            "v".repeat(engram_core::types::labels::MAX_LABEL_VALUE_BYTES + 1),
        )]),
        too_many,
    ] {
        let err = client
            .create_session(app::CreateSessionRequest {
                image_uri: "localhost:5001/never-enabled:warm".into(),
                mode: "agent".into(),
                labels,
                ..Default::default()
            })
            .await
            .expect_err("invalid labels must error");
        assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");
        assert!(err.message().contains("label"), "{err:?}");
    }

    server.abort();
}

fn timestamp(at: chrono::DateTime<Utc>) -> prost_types::Timestamp {
    prost_types::Timestamp {
        seconds: at.timestamp(),
        nanos: at.timestamp_subsec_nanos() as i32,
    }
}

fn git_policy(value: &str, expires_at: Option<prost_types::Timestamp>) -> app::SessionPolicy {
    app::SessionPolicy {
        network: Some(app::NetworkPolicy {
            default: app::NetworkDefault::Deny as i32,
            allow_hosts: vec!["git.example.test".into()],
        }),
        credentials: vec![app::Credential {
            hosts: vec!["git.example.test".into()],
            header_name: "Authorization".into(),
            r#match: None,
            source: Some(app::credential::Source::StaticHeader(app::StaticHeader {
                value: value.into(),
                expires_at,
            })),
        }],
    }
}

/// The typed policy is a create-time contract: each violation is
/// InvalidArgument, checked before the image lookup, and no message echoes
/// the credential value.
#[tokio::test]
async fn create_session_invalid_policy_is_invalid_argument() {
    let (state, _meta) = test_state(vec![TEST_TOKEN.into()]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let past = timestamp(Utc::now() - chrono::Duration::minutes(1));
    let mut uncovered = git_policy("Bearer t1", None);
    uncovered.network.as_mut().unwrap().allow_hosts = vec!["pkg.example.test".into()];
    let mut wildcard = git_policy("Bearer t1", None);
    wildcard.network.as_mut().unwrap().allow_hosts = vec!["*.example.test".into()];
    wildcard.credentials[0].hosts = vec!["*.example.test".into()];
    let mut no_source = git_policy("Bearer t1", None);
    no_source.credentials[0].source = None;
    let mut allow_all = git_policy("Bearer t1", None);
    allow_all.network.as_mut().unwrap().default = app::NetworkDefault::Allow as i32;
    let mut bad_match = git_policy("Bearer t1", None);
    bad_match.credentials[0].r#match = Some(app::RequestMatch {
        methods: vec![],
        path_globs: vec!["no-slash".into()],
    });
    let cases = [
        // One request may not carry two policy sources.
        (
            git_policy("Bearer t1", None),
            r#"{"network":{"allow_hosts":["git.example.test"]}}"#,
            "not both",
        ),
        (
            git_policy(
                "Bearer t1",
                Some(prost_types::Timestamp {
                    seconds: 0,
                    nanos: -1,
                }),
            ),
            "",
            "not a valid time",
        ),
        (git_policy("Bearer t1", Some(past)), "", "expires_at"),
        (uncovered, "", "not covered"),
        (
            git_policy("Bearer t1\r\nX-Injected: 1", None),
            "",
            "visible ASCII",
        ),
        (wildcard, "", "wildcard"),
        (no_source, "", "no source"),
        (allow_all, "", "ALLOW"),
        (bad_match, "", "path_globs"),
    ];
    for (policy, policy_json, expected) in cases {
        let err = client
            .create_session(app::CreateSessionRequest {
                image_uri: "localhost:5001/never-enabled:warm".into(),
                mode: "dev_vm".into(),
                integration_policy_json: policy_json.into(),
                policy: Some(policy),
                ..Default::default()
            })
            .await
            .expect_err("an invalid policy must error");
        assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");
        assert!(err.message().contains(expected), "{expected}: {err:?}");
        assert!(!err.message().contains("Bearer t1"), "{err:?}");
    }

    // A JSON policy may not name a per-session value either.
    let err = client
        .create_session(app::CreateSessionRequest {
            image_uri: "localhost:5001/never-enabled:warm".into(),
            mode: "dev_vm".into(),
            integration_policy_json: r#"{"injects":[{"hosts":["git.example.test"],
                "header_name":"Authorization","header_template":"{}",
                "session_value":"0"}]}"#
                .into(),
            ..Default::default()
        })
        .await
        .expect_err("a JSON session_value must error");
    assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");

    server.abort();
}

/// A create with a typed policy persists a policy that names the value by
/// key and a sealed row that holds it. Neither the persisted policy, the sealed
/// row, GetSession, nor the event log shows the value.
#[tokio::test]
async fn create_session_with_a_typed_policy_seals_the_value() {
    const VALUE: &str = "Basic dXNlcjpzZWNyZXQtdDE=";
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    stage_enabled_image(meta.as_ref(), "localhost:5001/demo:warm").await;
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let expires_at = timestamp(Utc::now() + chrono::Duration::hours(1));
    let created = client
        .create_session(app::CreateSessionRequest {
            image_uri: "localhost:5001/demo:warm".into(),
            mode: "dev_vm".into(),
            policy: Some(git_policy(VALUE, Some(expires_at))),
            ..Default::default()
        })
        .await
        .expect("create with a typed policy")
        .into_inner();
    // No host is registered, so the session queues with its write set
    // committed.
    assert_eq!(created.status, "queued", "{created:?}");
    let sid: SessionId = uuid::Uuid::parse_str(&created.session_id)
        .expect("session id")
        .into();

    let policy_json = meta
        .get_session_integration_policy(sid)
        .await
        .expect("policy read")
        .expect("policy persisted");
    assert!(!policy_json.contains(VALUE), "{policy_json}");
    let policy = engram_core::types::IntegrationPolicy::parse(&policy_json)
        .expect("policy parses")
        .expect("policy present");
    assert_eq!(policy.network.allow_hosts, vec!["git.example.test"]);
    assert_eq!(policy.injects.len(), 1);
    assert_eq!(policy.injects[0].session_value.as_deref(), Some("0"));
    assert!(policy.injects[0].expires_at.is_some());

    let sealed = meta
        .get_session_credential_values(sid)
        .await
        .expect("sealed read")
        .expect("sealed row persisted");
    let needle = VALUE.as_bytes();
    assert!(!sealed.ciphertext.windows(needle.len()).any(|w| w == needle));

    let got = client
        .get_session(app::GetSessionRequest {
            session_id: sid.to_string(),
        })
        .await
        .expect("GetSession")
        .into_inner();
    assert!(!format!("{got:?}").contains(VALUE));
    for event in meta
        .list_session_events_since(sid, -1, 1000)
        .await
        .expect("events")
    {
        let shown = format!("{event:?}");
        assert!(!shown.contains(VALUE), "{shown}");
    }

    // Deleting the session ends it, and the terminal session holds no value.
    client
        .delete_session(app::DeleteSessionRequest {
            session_id: sid.to_string(),
        })
        .await
        .expect("DeleteSession");
    assert!(meta.get_session(sid).await.unwrap().status.is_terminal());
    assert!(meta
        .get_session_credential_values(sid)
        .await
        .expect("sealed read")
        .is_none());

    server.abort();
}

/// ListSessions returns each session's labels and keeps only the sessions
/// that hold every pair of the selector; an empty selector lists all; an
/// invalid selector is InvalidArgument.
#[tokio::test]
async fn list_sessions_filters_by_label_selector() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);

    let seed = |pairs: &[(&str, &str)]| {
        let labels: engram_core::types::SessionLabels = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect::<std::collections::BTreeMap<_, _>>()
            .try_into()
            .expect("valid labels");
        let meta = meta.clone();
        async move {
            let sid = SessionId::new();
            meta.reserve_and_persist_create(
                engram_core::traits::SessionCreateWriteSet {
                    session_id: sid,
                    spec: SessionSpec {
                        image: "localhost:5001/demo:warm".to_string(),
                        mode: Default::default(),
                    },
                    mem_budget_mib: 1024,
                    cpu_budget_vcpus: 1,
                    sealed_secrets: None,
                    sealed_credential_values: None,
                    capabilities: Vec::new(),
                    integration_policy_json: None,
                    runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
                        Vec::new(),
                        None,
                        None,
                        Vec::new(),
                    ),
                    oauth_binding: None,
                    labels,
                },
                &[],
                0,
            )
            .await
            .expect("seed session");
            // No hosts, so the row is queued; drive it into the active set.
            for target in [
                SessionState::Pending,
                SessionState::Created,
                SessionState::Active,
            ] {
                meta.transition_session(sid, target, BindingDisposition::Retain)
                    .await
                    .expect("transition to active");
            }
            sid
        }
    };
    let a = seed(&[("team", "a"), ("job", "j1")]).await;
    let b = seed(&[("team", "a"), ("job", "j2")]).await;
    let c = seed(&[]).await;

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );
    let list = |pairs: &[(&str, &str)]| {
        let label_selector = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let mut client = client.clone();
        async move {
            client
                .list_sessions(app::ListSessionsRequest { label_selector })
                .await
        }
    };
    let ids = |resp: app::ListSessionsResponse| {
        resp.sessions
            .into_iter()
            .filter_map(|item| item.session.map(|s| s.id))
            .collect::<std::collections::BTreeSet<_>>()
    };

    let all = list(&[]).await.expect("unfiltered list").into_inner();
    let listed_a = all
        .sessions
        .iter()
        .filter_map(|item| item.session.as_ref())
        .find(|s| s.id == a.to_string())
        .expect("a is listed");
    assert_eq!(
        listed_a.labels,
        HashMap::from([
            ("team".to_string(), "a".to_string()),
            ("job".to_string(), "j1".to_string()),
        ])
    );
    assert_eq!(
        ids(all),
        [a, b, c].iter().map(ToString::to_string).collect()
    );
    assert_eq!(
        ids(list(&[("team", "a")]).await.expect("team=a").into_inner()),
        [a, b].iter().map(ToString::to_string).collect()
    );
    assert_eq!(
        ids(list(&[("team", "a"), ("job", "j1")])
            .await
            .expect("team=a,job=j1")
            .into_inner()),
        [a.to_string()].into_iter().collect()
    );
    assert!(ids(list(&[("team", "b")]).await.expect("team=b").into_inner()).is_empty());

    let err = list(&[("Team", "a")])
        .await
        .expect_err("invalid selector must error");
    assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");

    let got = client
        .get_session(app::GetSessionRequest {
            session_id: a.to_string(),
        })
        .await
        .expect("GetSession")
        .into_inner()
        .session
        .expect("session present");
    assert_eq!(got.labels.get("job").map(String::as_str), Some("j1"));

    server.abort();
}

// =====================================================================
// FleetService — replaces REST storage_summary + (implicit) hosts list.
// =====================================================================

/// FleetService.ListHosts (empty) and GetStorageSummary (zeros) on a
/// fresh fleet. Replaces REST `storage_summary_zeros_on_empty_fleet`.
#[tokio::test]
async fn fleet_list_hosts_and_storage_summary() {
    let (state, _meta) = test_state(vec![TEST_TOKEN.into()]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::fleet_service_client::FleetServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let hosts = client
        .list_hosts(app::ListHostsRequest::default())
        .await
        .expect("ListHosts must succeed")
        .into_inner();
    assert!(hosts.hosts.is_empty(), "fresh fleet: no hosts");

    let summary = client
        .get_storage_summary(app::GetStorageSummaryRequest::default())
        .await
        .expect("GetStorageSummary must succeed")
        .into_inner();
    assert_eq!(summary.snapshots, 0, "empty fleet: no snapshots");
    assert_eq!(summary.gc_pending, 0, "empty fleet: no GC backlog");

    server.abort();
}

// =====================================================================
// ImageService — replaces REST enabled-images list.
// =====================================================================

/// ImageService.ListEnabledImages reflects an upserted enabled image.
/// Replaces REST list-enabled-images coverage.
#[tokio::test]
async fn image_list_enabled_images_reflects_store() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);

    // Empty to start.
    {
        let (addr, server) = serve(state.clone()).await;
        let channel = dial(addr).await;
        let mut client = app::image_service_client::ImageServiceClient::with_interceptor(
            channel,
            bearer(TEST_TOKEN),
        );
        let resp = client
            .list_enabled_images(app::ListEnabledImagesRequest::default())
            .await
            .expect("ListEnabledImages must succeed")
            .into_inner();
        assert!(resp.images.is_empty(), "no images enabled yet");
        server.abort();
    }

    // Seed an enabled image and assert it surfaces over gRPC.
    stage_enabled_image(meta.as_ref(), "localhost:5001/demo:warm").await;

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::image_service_client::ImageServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );
    let resp = client
        .list_enabled_images(app::ListEnabledImagesRequest::default())
        .await
        .expect("ListEnabledImages must succeed")
        .into_inner();
    let uris: Vec<&str> = resp.images.iter().map(|i| i.image_uri.as_str()).collect();
    assert!(
        uris.contains(&"localhost:5001/demo:warm"),
        "enabled image must be listed; got {uris:?}"
    );

    server.abort();
}

// =====================================================================
// ImageService.UpdateImage (ADR 0080 phase 2b) — the mutability split:
// cheap fields (name/description/env/workdir) apply in place with NO
// job; resources/warm diffs are gated behind allow_recapture. The
// allow_recapture=true arm enqueues a real enable job (registry pull),
// so it's covered by the e2e stack, not here.
// =====================================================================

const UPDATE_URI: &str = "localhost:5001/demo:warm";

/// The proto twin of `enabled_image(...)`'s stored config — round-trips
/// clean (validates, and diffs empty against the seeded row). Tests
/// tweak fields off this base.
fn update_base_config() -> app::ImageConfig {
    app::ImageConfig {
        name: "test".into(),
        description: None,
        env: HashMap::new(),
        workdir: None,
        resources: Some(app::ImageResources {
            suggested_memory_mib: None,
            suggested_vcpus: Some(1),
            suggested_disk_gib: None,
            suggested_swap_mib: None,
        }),
        warm: None,
    }
}

fn update_request(config: app::ImageConfig, allow_recapture: bool) -> app::UpdateImageRequest {
    app::UpdateImageRequest {
        image_uri: UPDATE_URI.to_string(),
        config: Some(config),
        allow_recapture,
    }
}

/// Cheap edit (name/description only): succeeds WITHOUT allow_recapture,
/// returns NO job, and the store's row config is replaced in place.
#[tokio::test]
async fn image_update_cheap_edit_applies_in_place_without_job() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    stage_enabled_image(meta.as_ref(), UPDATE_URI).await;

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::image_service_client::ImageServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let edited = app::ImageConfig {
        name: "renamed".into(),
        description: Some("now with a description".into()),
        ..update_base_config()
    };
    let resp = client
        .update_image(update_request(edited, false))
        .await
        .expect("cheap edit must succeed without allow_recapture")
        .into_inner();
    assert!(
        resp.job.is_none(),
        "cheap edit must NOT enqueue a recapture job; got {resp:?}"
    );

    // The row's config was replaced in place (the cheap-edit write path).
    let row = meta
        .get_enabled_image(UPDATE_URI)
        .await
        .expect("get row")
        .expect("row still enabled");
    assert_eq!(row.image_config.name, "renamed", "name must be updated");
    assert_eq!(
        row.image_config.description.as_deref(),
        Some("now with a description"),
        "description must be updated"
    );
    assert_eq!(
        row.image_config.resources.suggested_vcpus,
        Some(1),
        "untouched resources must round-trip verbatim"
    );

    server.abort();
}

/// Capture-affecting edits (resources / warm) WITHOUT allow_recapture →
/// FailedPrecondition naming the offending field, and the row is left
/// untouched.
#[tokio::test]
async fn image_update_capture_affecting_diff_requires_allow_recapture() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    stage_enabled_image(meta.as_ref(), UPDATE_URI).await;

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::image_service_client::ImageServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    // resources diff: bump suggested_vcpus 1 → 2.
    let resources_edit = app::ImageConfig {
        resources: Some(app::ImageResources {
            suggested_vcpus: Some(2),
            ..Default::default()
        }),
        ..update_base_config()
    };
    let err = client
        .update_image(update_request(resources_edit, false))
        .await
        .expect_err("resources diff without allow_recapture must be refused");
    assert_eq!(err.code(), tonic::Code::FailedPrecondition, "{err:?}");
    assert!(
        err.message().contains("resources"),
        "gate must name the `resources` field: {}",
        err.message()
    );

    // warm diff: add a [warm] hook.
    let warm_edit = app::ImageConfig {
        warm: Some(app::ImageWarmConfig {
            command: vec!["true".into()],
            timeout_secs: None,
            workdir: None,
            env: Vec::new(),
            network: None,
        }),
        ..update_base_config()
    };
    let err = client
        .update_image(update_request(warm_edit, false))
        .await
        .expect_err("warm diff without allow_recapture must be refused");
    assert_eq!(err.code(), tonic::Code::FailedPrecondition, "{err:?}");
    assert!(
        err.message().contains("warm"),
        "gate must name the `warm` field: {}",
        err.message()
    );

    // Neither refused edit touched the row.
    let row = meta
        .get_enabled_image(UPDATE_URI)
        .await
        .expect("get row")
        .expect("row still enabled");
    assert_eq!(
        row.image_config,
        enabled_image(UPDATE_URI).image_config,
        "a refused capture-affecting edit must leave the config untouched"
    );

    server.abort();
}

/// UpdateImage against a uri that isn't enabled → NotFound (editing a
/// disabled image is a re-enable's job, not an update's).
#[tokio::test]
async fn image_update_unknown_uri_is_not_found() {
    let (state, _meta) = test_state(vec![TEST_TOKEN.into()]);
    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::image_service_client::ImageServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let err = client
        .update_image(update_request(update_base_config(), false))
        .await
        .expect_err("update of a never-enabled uri must error");
    assert_eq!(err.code(), tonic::Code::NotFound, "{err:?}");

    server.abort();
}

/// Structurally invalid configs → InvalidArgument before any store work:
/// missing config, empty name, and a missing `[resources] suggested_vcpus`
/// (required, ADR 0048).
#[tokio::test]
async fn image_update_invalid_config_is_invalid_argument() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    stage_enabled_image(meta.as_ref(), UPDATE_URI).await;

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::image_service_client::ImageServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    // No config at all (the field is required — full replace).
    let err = client
        .update_image(app::UpdateImageRequest {
            image_uri: UPDATE_URI.to_string(),
            config: None,
            allow_recapture: false,
        })
        .await
        .expect_err("missing config must error");
    assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");

    // Empty name.
    let err = client
        .update_image(update_request(
            app::ImageConfig {
                name: "".into(),
                ..update_base_config()
            },
            false,
        ))
        .await
        .expect_err("empty name must error");
    assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");

    // Missing suggested_vcpus (ADR 0048: a declaration, not a hint).
    let err = client
        .update_image(update_request(
            app::ImageConfig {
                resources: None,
                ..update_base_config()
            },
            false,
        ))
        .await
        .expect_err("missing suggested_vcpus must error");
    assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");

    server.abort();
}

// =====================================================================
// ListSessionEvents (ADR 0060 P1) — the unary bounded read of the event
// log that the SessionIngestWorkflow pump walks forward. Unfiltered:
// curation is the consumer's concern.
// =====================================================================

/// Page through five events: assert each batch's idxs + the returned
/// `next_after_idx` cursor, and that a read at the tail returns nothing and
/// echoes the cursor rather than rewinding.
#[tokio::test]
async fn session_list_events_paginates() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);

    let sid = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".to_string(),
            mode: Default::default(),
        })
        .await
        .expect("seed session");

    // idx 0..=4 on the log.
    for kind in [
        "run_started",
        "user_question",
        "file_shared",
        "integration_asset",
        "run_completed",
    ] {
        meta.append_session_event(sid, kind, serde_json::json!({ "k": kind }))
            .await
            .expect("append event");
    }

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    // ---- Page 1: from the start (after_idx unset), limit 3 → idx 0,1,2 ----
    let p1 = client
        .list_session_events(app::ListSessionEventsRequest {
            session_id: sid.to_string(),
            after_idx: None,
            before_idx: None,
            limit: Some(3),
            kinds: vec![],
            tool_names: vec![],
        })
        .await
        .expect("ListSessionEvents page 1")
        .into_inner();
    assert_eq!(
        p1.events.iter().map(|e| e.idx).collect::<Vec<_>>(),
        vec![Some(0), Some(1), Some(2)],
        "page 1 idxs"
    );
    assert_eq!(p1.next_after_idx, 2, "page 1 cursor = last returned idx");

    // ---- Page 2: after_idx 2, limit 10 → the remaining idx 3,4 ----
    let p2 = client
        .list_session_events(app::ListSessionEventsRequest {
            session_id: sid.to_string(),
            after_idx: Some(p1.next_after_idx),
            before_idx: None,
            limit: Some(10),
            kinds: vec![],
            tool_names: vec![],
        })
        .await
        .expect("ListSessionEvents page 2")
        .into_inner();
    assert_eq!(
        p2.events.iter().map(|e| e.idx).collect::<Vec<_>>(),
        vec![Some(3), Some(4)],
        "page 2 idxs"
    );
    assert_eq!(p2.next_after_idx, 4, "page 2 cursor");
    assert_eq!(
        p2.events[1].kind, "run_completed",
        "kinds pass through verbatim (unfiltered)"
    );

    // ---- Page 3: at the tail → empty, cursor echoes (no rewind) ----
    let p3 = client
        .list_session_events(app::ListSessionEventsRequest {
            session_id: sid.to_string(),
            after_idx: Some(p2.next_after_idx),
            before_idx: None,
            limit: Some(10),
            kinds: vec![],
            tool_names: vec![],
        })
        .await
        .expect("ListSessionEvents page 3")
        .into_inner();
    assert!(p3.events.is_empty(), "tail read returns nothing");
    assert_eq!(p3.next_after_idx, 4, "tail cursor echoes, never rewinds");

    server.abort();
}

/// The windowed read over the real RPC: a BACKWARD page (the transcript
/// opens on the tail and backfills upward), the two filters, and the
/// one-direction rule. The store-level semantics are pinned by the
/// conformance suite; this pins the wiring — request fields → core →
/// store — and the error code a client branches on.
#[tokio::test]
async fn session_list_events_windows_backward_and_filters() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);

    let sid = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".to_string(),
            mode: Default::default(),
        })
        .await
        .expect("seed session");

    // idx 0..=4: two plain messages around three tool events.
    for (kind, payload) in [
        ("agent_message", serde_json::json!({"text": "planning"})),
        ("tool_call_requested", serde_json::json!({"name": "Edit"})),
        (
            "tool_call_started",
            serde_json::json!({"tool_name": "Edit"}),
        ),
        ("tool_call_requested", serde_json::json!({"name": "Bash"})),
        ("agent_message", serde_json::json!({"text": "done"})),
    ] {
        meta.append_session_event(sid, kind, payload)
            .await
            .expect("append event");
    }

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );
    let req = |before: Option<i64>, limit: i64, kinds: Vec<String>, tools: Vec<String>| {
        app::ListSessionEventsRequest {
            session_id: sid.to_string(),
            after_idx: None,
            before_idx: before,
            limit: Some(limit),
            kinds,
            tool_names: tools,
        }
    };

    // ---- Backward from the tail: the NEWEST 2, still oldest-first ----
    let last = client
        .list_session_events(req(Some(i64::MAX), 2, vec![], vec![]))
        .await
        .expect("newest page")
        .into_inner();
    assert_eq!(
        last.events.iter().map(|e| e.idx).collect::<Vec<_>>(),
        vec![Some(3), Some(4)],
        "a backward page arrives re-ascended"
    );

    // ---- One page further up, anchored on the first idx just seen ----
    let older = client
        .list_session_events(req(Some(3), 2, vec![], vec![]))
        .await
        .expect("older page")
        .into_inner();
    assert_eq!(
        older.events.iter().map(|e| e.idx).collect::<Vec<_>>(),
        vec![Some(1), Some(2)],
        "the next page up is contiguous with the one below it"
    );

    // ---- kinds narrows the read; tool_names spares the nameless kinds ----
    let messages = client
        .list_session_events(req(None, 100, vec!["agent_message".into()], vec![]))
        .await
        .expect("kind-filtered page")
        .into_inner();
    assert_eq!(
        messages.events.iter().map(|e| e.idx).collect::<Vec<_>>(),
        vec![Some(0), Some(4)],
        "only the selected kind"
    );

    let edits = client
        .list_session_events(req(None, 100, vec![], vec!["Edit".into()]))
        .await
        .expect("tool-filtered page")
        .into_inner();
    assert_eq!(
        edits.events.iter().map(|e| e.idx).collect::<Vec<_>>(),
        vec![Some(0), Some(1), Some(2), Some(4)],
        "the Bash call is gone; the two messages carry no tool name, so they stay"
    );

    // ---- A page walks ONE way ----
    let err = client
        .list_session_events(app::ListSessionEventsRequest {
            session_id: sid.to_string(),
            after_idx: Some(0),
            before_idx: Some(4),
            limit: Some(10),
            kinds: vec![],
            tool_names: vec![],
        })
        .await
        .expect_err("both cursors is a caller bug");
    assert_eq!(err.code(), tonic::Code::InvalidArgument, "{err:?}");

    server.abort();
}

/// ADR 0105 end-to-end: `StreamEvents` must deliver a transcript LONGER
/// than the replay page size over the real RPC.
///
/// Failure mode: if the replay takes ONE capped page, every event behind it
/// becomes unreachable: not returned by the read (past the limit) and not
/// on the live bus (already published). The web
/// transcript, Slack and every CLI watcher share this RPC, so the coverage
/// belongs at the transport, not just on the merge function.
///
/// The unit tests in `api::events` pin the state machine (page boundaries,
/// the live seam, read failure, bus lag). This pins the wiring: handler →
/// `events_core` → `merged_event_stream` → proto frames.
#[tokio::test]
async fn session_stream_events_replays_past_one_page() {
    // Must exceed api::events::REPLAY_PAGE (500) or the test is vacuous.
    const TOTAL: i64 = 1200;

    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);

    let sid = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm".to_string(),
            mode: Default::default(),
        })
        .await
        .expect("seed session");

    for n in 0..TOTAL {
        meta.append_session_event(sid, "agent_message", serde_json::json!({ "n": n }))
            .await
            .expect("append event");
    }

    let (addr, server) = serve(state).await;
    let channel = dial(addr).await;
    let mut client = app::session_service_client::SessionServiceClient::with_interceptor(
        channel,
        bearer(TEST_TOKEN),
    );

    let mut stream = client
        .stream_events(app::StreamEventsRequest {
            session_id: sid.to_string(),
            since: None,
            durable_only: false,
        })
        .await
        .expect("StreamEvents opens")
        .into_inner();

    // Collect exactly the replay. The stream stays open on the live tail
    // afterwards, so bound the wait: before ADR 0105 this stalled at 500
    // and would otherwise hang instead of naming the defect.
    let mut idxs = Vec::with_capacity(TOTAL as usize);
    for _ in 0..TOTAL {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(10), stream.message())
            .await
            .expect("StreamEvents stalled before the log tail — replay stopped short")
            .expect("stream error")
            .expect("stream ended before the log tail");
        idxs.push(frame.idx.expect("durable replay frame carries an idx"));
    }

    let expected: Vec<i64> = (0..TOTAL).collect();
    assert_eq!(
        idxs, expected,
        "the whole log arrives over the RPC, in idx order, no gap and no dup"
    );

    server.abort();
}

#[tokio::test]
async fn admin_pause_resume_preserves_state_and_error_mapping() {
    let (state, meta) = test_state(vec![TEST_TOKEN.into()]);
    let service = grpc_app::AppSessionService {
        state: state.clone(),
        auth: Arc::new(grpc_app::auth::BearerAuth::new(vec![TEST_TOKEN.into()])),
    };
    let sid = meta
        .create_session(SessionSpec {
            image: "test-image".into(),
            mode: Default::default(),
        })
        .await
        .unwrap();

    async fn invoke(
        service: &grpc_app::AppSessionService,
        pause: bool,
        id: &str,
        token: Option<&str>,
    ) -> Result<(String, String), tonic::Status> {
        let mut metadata = tonic::metadata::MetadataMap::new();
        if let Some(token) = token {
            metadata.insert("authorization", format!("Bearer {token}").parse().unwrap());
        }
        if pause {
            let mut req = tonic::Request::new(app::PauseSessionRequest {
                session_id: id.into(),
            });
            *req.metadata_mut() = metadata;
            let result = service.pause_session(req).await?.into_inner();
            Ok((result.session_id, result.note))
        } else {
            let mut req = tonic::Request::new(app::ResumeSessionRequest {
                session_id: id.into(),
            });
            *req.metadata_mut() = metadata;
            let result = service.resume_session(req).await?.into_inner();
            Ok((result.session_id, result.note))
        }
    }

    for pause in [true, false] {
        for token in [None, Some("wrong")] {
            assert_eq!(
                invoke(&service, pause, "invalid", token)
                    .await
                    .unwrap_err()
                    .code(),
                tonic::Code::Unauthenticated
            );
        }
        assert_eq!(
            invoke(&service, pause, "bad/id?query", Some(TEST_TOKEN))
                .await
                .unwrap_err()
                .code(),
            tonic::Code::InvalidArgument
        );
        for id in [sid, SessionId::new()] {
            let error = invoke(&service, pause, &id.to_string(), Some(TEST_TOKEN))
                .await
                .unwrap_err();
            assert_eq!(error.code(), tonic::Code::FailedPrecondition);
            assert_eq!(
                error.metadata().get("engram-error-slug").unwrap(),
                "conflict"
            );
        }
    }

    use engram_core::types::sandbox::{CpuLimit, DiskLimit, MemoryLimit, SandboxSpec};
    let sandbox = state
        .services
        .host
        .create(SandboxSpec {
            image: "test-image".into(),
            rootfs_source: None,
            image_uri: None,
            rootfs_manifest: None,
            cpu: CpuLimit { vcpus: 1 },
            memory: MemoryLimit { max_mib: 256 },
            disk: DiskLimit { max_gib: 1 },
            ttl: None,
            env: HashMap::new(),
            workdir: None,
            network: Default::default(),
            aux_ro_drives: Vec::new(),
            swap_mib: None,
            swap_source: None,
            swap_manifest: None,
        })
        .await
        .unwrap();
    meta.rebind_session(sid, engram_core::HostId::new(), sandbox)
        .await
        .unwrap();
    for target in [SessionState::Created, SessionState::Active] {
        meta.transition_session(sid, target, BindingDisposition::Retain)
            .await
            .unwrap();
    }
    let before = meta.get_session(sid).await.unwrap();
    for (pause, note) in [(true, "paused"), (false, "resumed")] {
        let response = invoke(&service, pause, &sid.to_string(), Some(TEST_TOKEN))
            .await
            .unwrap();
        assert_eq!(response, (sid.to_string(), note.into()));
        use tower::ServiceExt as _;
        let operation = if pause { "pause" } else { "resume" };
        let http = engram_coordinator::api::router(state.clone())
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/admin/sessions/{sid}/{operation}"))
                    .header("authorization", format!("Bearer {TEST_TOKEN}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(http.status(), axum::http::StatusCode::OK);
        let body = axum::body::to_bytes(http.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({"session_id": sid.to_string(), "note": note})
        );
        let after = meta.get_session(sid).await.unwrap();
        assert_eq!(after.status, before.status);
        assert_eq!(after.sandbox_id, before.sandbox_id);
        assert_eq!(after.last_active_at, before.last_active_at);
        assert_eq!(after.park_rung, before.park_rung);
    }

    // A stale binding reaches the host and retains the HTTP core's Internal error.
    meta.rebind_session(
        sid,
        engram_core::HostId::new(),
        engram_core::SandboxId::new(),
    )
    .await
    .unwrap();
    for pause in [true, false] {
        let error = invoke(&service, pause, &sid.to_string(), Some(TEST_TOKEN))
            .await
            .unwrap_err();
        assert_eq!(error.code(), tonic::Code::Internal);
        assert_eq!(
            error.metadata().get("engram-error-slug").unwrap(),
            "internal"
        );
    }
}
