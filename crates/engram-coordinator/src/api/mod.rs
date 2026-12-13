use axum::middleware;
use axum::routing::{get, post};
use axum::Router;

use crate::state::SharedState;

pub(crate) mod admin;
pub mod auth;
pub(crate) mod enabled_images;
pub(crate) mod events;
pub mod exec;
#[cfg(feature = "integrations")]
pub(crate) mod forge;
mod health;
pub mod host_http;
pub(crate) mod hosts;
#[cfg(feature = "harness")]
pub(crate) mod interrupt;
#[cfg(feature = "harness")]
pub(crate) mod prompt;
pub(crate) mod registries;
pub(crate) mod session_files;
pub(crate) mod sessions;
pub(crate) mod sessions_inspect;
#[cfg(feature = "durability")]
pub mod snapshot;
pub(crate) mod storage;
pub(crate) mod upload;

pub fn router(state: SharedState) -> Router {
    // The orchestrator uses app-gRPC. HTTP serves host ingestion, in-guest
    // forge requests, health probes, and the admin pause/resume routes for
    // orchestrators that do not call the app-gRPC methods. While those routes
    // exist, ENGRAM_AUTH_TOKENS must include the orchestrator's bearer.
    let auth_state = auth::AuthState::new(
        state.cfg.auth_tokens.clone(),
        state.cfg.allow_insecure_internal_auth,
    );
    auth_state.log_unauthenticated_posture();

    // ADR 0031 internal control-plane: host → coord ingestion. Machine
    // traffic authenticated by the deployment bearer (`require_bearer`).
    // pause/resume live here (not a human surface) behind the same bearer.
    let internal = Router::new();
    #[cfg(feature = "durability")]
    let internal = internal
        // In-place freeze / unfreeze for orchestrators that do not use app-gRPC.
        .route("/admin/sessions/{id}/pause", post(admin::pause_session))
        .route("/admin/sessions/{id}/resume", post(admin::resume_session));
    let internal = internal
        .route(&FLEET.host_path("register"), post(host_http::register))
        .route(
            &FLEET.host_path("{id}/heartbeat"),
            post(host_http::heartbeat),
        )
        // ADR 0116 A-D2: the host's SIGTERM-ladder handoff belt (the
        // operator's authoritative declaration rides app-gRPC instead).
        .route("/hosts/{id}/handoff", post(host_http::handoff));
    #[cfg(feature = "integrations")]
    let internal = internal.route(
        "/hosts/{id}/sessions/{session_id}/sandboxes/{sandbox_id}/credential-control",
        post(forge::forge_forward),
    );
    let internal = internal
        .route(
            "/hosts/{id}/sessions/{session_id}/sandboxes/{sandbox_id}/upload",
            post(upload::upload_forward),
        )
        .route(
            "/hosts/{id}/auth/resolve-registry",
            post(host_http::resolve_registry_auth),
        )
        .route(
            "/hosts/{id}/capture-jobs/{job_id}/claim",
            post(host_http::claim_capture_job),
        )
        .route(
            "/hosts/{id}/sessions/{session_id}/sandboxes/{sandbox_id}/ownership",
            get(host_http::sandbox_ownership),
        )
        // ADR 0090: the unknown-binding form (teardown reconciler).
        .route(
            "/hosts/{id}/sandboxes/{sandbox_id}/owner",
            get(host_http::sandbox_owner),
        );
    #[cfg(feature = "integrations")]
    let internal = internal
        // WS4: the egress proxy re-mints a near-expiry inject credential.
        .route(
            "/hosts/{id}/sessions/{session_id}/inject/refresh",
            post(host_http::refresh_inject),
        );
    #[cfg(feature = "harness")]
    let internal = internal.route(
        "/sessions/{id}/harness-events",
        post(host_http::harness_event_ingest),
    );
    #[cfg(feature = "integrations")]
    let internal = internal.route(
        "/sessions/{id}/integration-asset",
        post(host_http::integration_asset_ingest),
    );
    let internal = internal.layer(middleware::from_fn_with_state(
        auth_state,
        auth::require_bearer,
    ));

    // `/healthz` + `/readyz` stay at root so k8s + the GCP LB health
    // checks don't have to know the `/api/v1` prefix.
    Router::new()
        .route("/healthz", get(health::healthz))
        .route("/readyz", get(health::readyz))
        .nest("/api/v1", internal)
        .with_state(state)
}

const FLEET: engram_protocol::heartbeat::FleetCapabilities =
    engram_protocol::heartbeat::FleetCapabilities {
        durability: cfg!(feature = "durability"),
        harness: cfg!(feature = "harness"),
        integrations: cfg!(feature = "integrations"),
    };
