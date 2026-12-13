//! HTTP API tests for routing, status, authentication, broker access,
//! and heartbeat persistence against the real router and simulated metadata.

// tests drive a live system; wall clock/OS entropy here is input, not a decision source (ADR 0098 D1)
#![allow(clippy::disallowed_methods)]

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use chrono::Utc;
use engram_coordinator::{api, AppState, CoordinatorConfig, Services};
use engram_core::traits::MetadataStore;
use engram_core::types::{HostRecord, HostStatus};
use engram_core::{HostId, SessionId};
use engram_harness_proto::{ForgeOp, ForgeRequest};
use engram_sandbox_process::ProcessBackend;
use engram_secrets_dev::InMemorySecretStore;
use engram_sim::{SimEntropy, SimMetadataStore};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

// Sessions are staged through real `SimMetadataStore` calls, never a
// hand-rolled mock.

fn sim_meta() -> Arc<SimMetadataStore> {
    SimMetadataStore::new(
        Arc::new(engram_core::traits::SystemClock::new()),
        Arc::new(SimEntropy::seeded(0xA912)),
    )
}

// ---------------------------------------------------------------------
// Fixture: build a fully-wired axum router against in-memory components.
// ---------------------------------------------------------------------

async fn build_app(meta: Arc<SimMetadataStore>) -> axum::Router {
    TestFixture::new(meta, InMemorySecretStore::new()).await.app
}

/// Like `build_app` but seeds the bearer-token allow-list. Used by the
/// auth middleware tests. Other fixtures explicitly enable the development bypass.
fn build_app_with_tokens(meta: Arc<SimMetadataStore>, tokens: Vec<String>) -> axum::Router {
    let sandbox_dir = tempfile::tempdir().expect("sandbox tempdir").keep();
    let services = Services {
        meta,
        host: Arc::new(engram_host_agent::LocalHostClient::with_noop_hub(Arc::new(
            ProcessBackend::new(sandbox_dir),
        ))),
        secrets: Arc::new(InMemorySecretStore::new()),
        kek: Arc::new(engram_crypto::EnvVarKeyProvider::from_bytes(
            [0u8; 32], "test:v1",
        )),
        oci: std::sync::Arc::new(engram_oci::OciClient::new(std::sync::Arc::new(
            engram_oci::AnonymousResolver,
        ))),
        auth_resolver: std::sync::Arc::new(engram_oci::AnonymousResolver),
        blob: std::sync::Arc::new(engram_storage_local::LocalBlobStorage::new(
            std::env::temp_dir().join("engram-blobs-test"),
        )),
        chunk_store: engram_chunk_store::ChunkStore::new(std::sync::Arc::new(
            engram_storage_local::LocalBlobStorage::new(
                std::env::temp_dir().join("engram-blobs-test"),
            ),
        )),
        host_pool: std::sync::Arc::new(engram_protocol::grpc_pool::GrpcHostPool::new()),
        materialize_dir: None,
        clock: Arc::new(engram_core::traits::SystemClock::new()),
        entropy: Arc::new(engram_core::traits::OsEntropy),
    };
    let cfg = CoordinatorConfig {
        default_image_version: "warm-bootstrap".into(),
        auth_tokens: tokens,
        ..CoordinatorConfig::default()
    };
    let state = Arc::new(AppState::new(cfg, services));
    api::router(state)
}

/// ADR 0023: build a router with a seeded session bound to a sandbox on a
/// host. Returns the router, the session, the host and the sandbox.
async fn build_forge_app() -> (axum::Router, SessionId, HostId, engram_core::SandboxId) {
    let meta = sim_meta();
    let session_id = meta
        .create_session(engram_core::types::session::SessionSpec {
            image: "cortexapps/engrams:warm-bootstrap".to_string(),
            mode: Default::default(),
        })
        .await
        .expect("seed session");
    let host_id = HostId::new();
    let sandbox_id = engram_core::SandboxId::new();
    meta.with_db_mut(|db| {
        let row = db.sessions.get_mut(&session_id).unwrap();
        row.session.host_id = Some(host_id);
        row.session.sandbox_id = Some(sandbox_id);
    });
    let sandbox_dir = tempfile::tempdir().expect("sandbox tempdir").keep();
    let services = Services {
        meta,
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
        blob: Arc::new(engram_storage_local::LocalBlobStorage::new(
            std::env::temp_dir().join("engram-blobs-test"),
        )),
        chunk_store: engram_chunk_store::ChunkStore::new(Arc::new(
            engram_storage_local::LocalBlobStorage::new(
                std::env::temp_dir().join("engram-blobs-test"),
            ),
        )),
        host_pool: Arc::new(engram_protocol::grpc_pool::GrpcHostPool::new()),
        materialize_dir: None,
        clock: Arc::new(engram_core::traits::SystemClock::new()),
        entropy: Arc::new(engram_core::traits::OsEntropy),
    };
    let cfg = CoordinatorConfig {
        allow_insecure_internal_auth: true,
        default_image_version: "warm-bootstrap".into(),
        ..CoordinatorConfig::default()
    };
    let state = Arc::new(AppState::new(cfg, services));
    (api::router(state), session_id, host_id, sandbox_id)
}

fn oauth_fetch(session_id: SessionId) -> ForgeRequest {
    ForgeRequest {
        session_id,
        broker_token: String::new(),
        op: ForgeOp::FetchOAuthCredential,
    }
}

async fn forward_forge(
    app: &axum::Router,
    host: HostId,
    session: SessionId,
    sandbox: engram_core::SandboxId,
    req: ForgeRequest,
) -> serde_json::Value {
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri(format!(
                    "/api/v1/hosts/{host}/sessions/{session}/sandboxes/{sandbox}/credential-control"
                ))
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&req).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    body_json(resp.into_body()).await
}

/// Split-mode forwarding: the host names the calling sandbox and the
/// session its binding store holds. The request runs for the session the
/// sandbox is bound to, and is refused when the guest or the host names
/// another one.
#[tokio::test]
async fn forge_forward_acts_for_the_calling_sandbox_session() {
    let (app, sid, host, sandbox) = build_forge_app().await;
    let not_this = "the request names a session the calling sandbox does not serve";

    // The calling VM's own session: the op runs (no OAuth credential is
    // bound to it, which is the op's own answer, not a refusal).
    let v = forward_forge(&app, host, sid, sandbox, oauth_fetch(sid)).await;
    assert_ne!(v["Error"]["message"], not_this, "got {v:?}");
    assert!(v.get("Error").is_some(), "got {v:?}");

    // The guest names another session.
    let v = forward_forge(&app, host, sid, sandbox, oauth_fetch(SessionId::new())).await;
    assert_eq!(v["Error"]["message"], not_this, "got {v:?}");

    // The host's binding store names another session.
    let other = SessionId::new();
    let v = forward_forge(&app, host, other, sandbox, oauth_fetch(other)).await;
    assert_eq!(v["Error"]["message"], not_this, "got {v:?}");

    // A sandbox no session binds, or the right sandbox on another host.
    for (h, sb) in [
        (host, engram_core::SandboxId::new()),
        (HostId::new(), sandbox),
    ] {
        let v = forward_forge(&app, h, sid, sb, oauth_fetch(sid)).await;
        assert_eq!(
            v["Error"]["message"], "no session binds the calling sandbox",
            "got {v:?}"
        );
    }
}

#[tokio::test]
async fn forge_oauth_fetch_cannot_use_a_guest_token_to_change_sessions() {
    let (app, session, host, sandbox) = build_forge_app().await;
    let mut request = oauth_fetch(SessionId::new());
    request.broker_token = "legacy-token".into();
    let body = forward_forge(&app, host, session, sandbox, request).await;
    assert_eq!(
        body["Error"]["message"],
        "the request names a session the calling sandbox does not serve",
    );
}

#[tokio::test]
async fn a_bound_guest_cannot_fetch_git_credentials() {
    let (app, session, host, sandbox) = build_forge_app().await;
    let request = ForgeRequest {
        session_id: session,
        broker_token: "legacy-token".into(),
        op: ForgeOp::FetchCredential {
            host: "github.com".into(),
            owner: None,
        },
    };
    let body = forward_forge(&app, host, session, sandbox, request).await;
    assert_eq!(
        body["Error"]["message"],
        "git credentials are injected by the egress proxy",
    );
}

/// Fully-wired axum router over in-memory components, exposing the
/// pinned in-process host id (the heartbeat test targets it).
struct TestFixture {
    app: axum::Router,
    /// ADR 0015 M5: the single in-process host the fixture registers +
    /// seeds a fresh Ready row for.
    test_host_id: HostId,
}

impl TestFixture {
    async fn new(meta: Arc<SimMetadataStore>, secrets: InMemorySecretStore) -> Self {
        // Separate tempdirs for each on-disk component so they can't
        // accidentally collide. All leak (`keep()`) because the axum
        // router needs to outlive this function — the OS cleans up
        // `/tmp` later.
        let sandbox_dir = tempfile::tempdir().expect("sandbox tempdir").keep();
        // Match production wiring: the host-side PooledBackend wraps
        // the real backend so the chunked-OCI / image-cache / egress
        // helpers fire the same way the multi-host setup runs them.
        let raw: Arc<dyn engram_core::traits::SandboxBackend> =
            Arc::new(ProcessBackend::new(sandbox_dir));
        let backend: Arc<dyn engram_core::traits::SandboxBackend> =
            Arc::new(engram_host_agent::pooled_backend::PooledBackend::new(raw));
        let services = Services {
            meta: meta.clone(),
            host: Arc::new(engram_host_agent::LocalHostClient::with_noop_hub(backend)),
            secrets: Arc::new(secrets),
            kek: Arc::new(engram_crypto::EnvVarKeyProvider::from_bytes(
                [0u8; 32], "test:v1",
            )),
            oci: std::sync::Arc::new(engram_oci::OciClient::new(std::sync::Arc::new(
                engram_oci::AnonymousResolver,
            ))),
            auth_resolver: std::sync::Arc::new(engram_oci::AnonymousResolver),
            blob: std::sync::Arc::new(engram_storage_local::LocalBlobStorage::new(
                std::env::temp_dir().join("engram-blobs-test"),
            )),
            chunk_store: engram_chunk_store::ChunkStore::new(std::sync::Arc::new(
                engram_storage_local::LocalBlobStorage::new(
                    std::env::temp_dir().join("engram-blobs-test"),
                ),
            )),
            host_pool: std::sync::Arc::new(engram_protocol::grpc_pool::GrpcHostPool::new()),
            materialize_dir: None,
            clock: Arc::new(engram_core::traits::SystemClock::new()),
            entropy: Arc::new(engram_core::traits::OsEntropy),
        };
        let cfg = CoordinatorConfig {
            allow_insecure_internal_auth: true,
            default_image_version: "warm-bootstrap".into(),
            ..CoordinatorConfig::default()
        };
        let host_registry = Arc::new(engram_coordinator::HostRegistry::new(meta.clone()));
        let test_host_id = HostId::new();
        host_registry.register(test_host_id, services.host.clone());
        // ADR 0047: placement + the heartbeat handler read host ROWS —
        // seed a fresh, Ready row for the test host through the real
        // upsert path.
        meta.upsert_host(HostRecord {
            id: test_host_id,
            hostname: "api-test-host".into(),
            cloud_metadata: Default::default(),
            capacity: engram_core::types::HostCapacity {
                total_gb: 0,
                used_gb: 0,
                total_mib: 16_384,
                used_mib: 0,
                running_sandboxes: 0,
            },
            utilization: Default::default(),
            status: HostStatus::Ready,
            last_heartbeat_at: Utc::now(),
            host_addr: None,
            ready_images: Vec::new(),
            current_bundles: Vec::new(),
            sandbox_bundles: Vec::new(),
            cordoned: false,
            cordon_owner: None,
            cordon_reason: None,
            retire_requested_at: None,
            retired_at: None,
            total_vcpus: 0,
            wire_version: 0,
            stages_images: false,
            capabilities: engram_core::types::host::HostCapabilities::default(),
            lease_expires_at: None,
            lease_state: Default::default(),
            lease_epoch: 0,
        })
        .await
        .expect("seed test host row");
        let state = Arc::new(AppState::new_with_registry(cfg, services, host_registry));
        Self {
            app: api::router(state),
            test_host_id,
        }
    }
}

async fn body_json(body: Body) -> Value {
    let bytes = body.collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap_or_else(|e| {
        panic!(
            "response body was not valid JSON: {e}; body = {:?}",
            String::from_utf8_lossy(&bytes)
        )
    })
}

fn json_request(method: Method, uri: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap()
}

// ---------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------

// ---------------------------------------------------------------------
// Bearer-token middleware
// ---------------------------------------------------------------------

// The deployment bearer protects host ingestion and internal control routes.

const INTERNAL_ROUTE: &str = "/api/v1/hosts/register";

#[tokio::test]
async fn auth_rejects_internal_request_without_authorization_header() {
    let app = build_app_with_tokens(sim_meta(), vec!["alpha".into()]);
    let resp = app
        .oneshot(json_request(Method::POST, INTERNAL_ROUTE, json!({})))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    let v = body_json(resp.into_body()).await;
    assert_eq!(v["error"], "unauthorized");
}

#[tokio::test]
async fn auth_rejects_wrong_token_on_internal_route() {
    let app = build_app_with_tokens(sim_meta(), vec!["alpha".into()]);
    let resp = app
        .oneshot(
            Request::post(INTERNAL_ROUTE)
                .header("authorization", "Bearer beta")
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    let v = body_json(resp.into_body()).await;
    assert!(v["message"].as_str().unwrap().contains("invalid"));
}

#[tokio::test]
async fn auth_rejects_non_bearer_scheme_on_internal_route() {
    let app = build_app_with_tokens(sim_meta(), vec!["alpha".into()]);
    let resp = app
        .oneshot(
            Request::post(INTERNAL_ROUTE)
                .header("authorization", "Basic YWxwaGE=")
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn auth_valid_bearer_passes_internal_gate() {
    // A valid token clears the bearer layer; the handler then runs (and may
    // reject the empty body) — the point is it is NOT 401.
    let app = build_app_with_tokens(sim_meta(), vec!["alpha".into()]);
    let resp = app
        .oneshot(
            Request::post(INTERNAL_ROUTE)
                .header("authorization", "Bearer alpha")
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_ne!(
        resp.status(),
        StatusCode::UNAUTHORIZED,
        "valid bearer must clear the internal gate"
    );
}

#[tokio::test]
async fn auth_lets_healthz_through_without_token() {
    // Liveness probes don't carry secrets — `/healthz` must stay
    // outside the auth layer even when auth is enabled.
    let app = build_app_with_tokens(sim_meta(), vec!["alpha".into()]);
    let resp = app
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
}

#[tokio::test]
async fn healthz_returns_ok_status_and_version() {
    let app = build_app(sim_meta()).await;
    let resp = app
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let v = body_json(resp.into_body()).await;
    assert_eq!(v["status"], "ok");
    assert!(v["version"].is_string());
}

#[tokio::test]
async fn unknown_route_returns_404() {
    let app = build_app(sim_meta()).await;
    let resp = app
        .oneshot(Request::get("/nope").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
}

/// Heartbeat persistence failures return 5xx so the host retries.
#[tokio::test]
async fn heartbeat_persist_failure_returns_5xx_not_swallowed_200() {
    let store = sim_meta();
    let f = TestFixture::new(store.clone(), InMemorySecretStore::new()).await;
    let host_id = f.test_host_id;
    let app = f.app;

    let hb_body = json!({
        "capacity": { "total_mib": 16384u64, "used_mib": 0u64, "running_sandboxes": 0u32 },
    });

    store.set_outage(true);
    let resp = app
        .clone()
        .oneshot(json_request(
            Method::POST,
            &format!("/api/v1/hosts/{host_id}/heartbeat"),
            hb_body.clone(),
        ))
        .await
        .unwrap();
    assert!(
        resp.status().is_server_error(),
        "persist failure must surface as 5xx so the host backs off; got {}",
        resp.status()
    );

    // A healthy store accepts the same heartbeat.
    store.set_outage(false);
    let resp = app
        .oneshot(json_request(
            Method::POST,
            &format!("/api/v1/hosts/{host_id}/heartbeat"),
            hb_body,
        ))
        .await
        .unwrap();
    assert_eq!(
        resp.status(),
        StatusCode::OK,
        "healthy persist should ack 200",
    );
}

#[tokio::test]
async fn empty_auth_configuration_rejects_internal_requests() {
    let app = build_app_with_tokens(sim_meta(), vec![]);
    let response = app
        .oneshot(
            Request::post("/api/v1/hosts/register")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}
