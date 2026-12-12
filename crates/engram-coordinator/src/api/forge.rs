//! ADRs 0023, 0106 and 0107: the in-session credential-control seam.
//!
//! It carries the session's opaque OAuth cache operations, reachable over
//! transports that share one auth + dispatch core:
//!
//! - **HTTP** (`POST /sessions/:id/credential-control`): the ProcessBackend
//!   / `--mode=all` loopback path. Mounted OUTSIDE the deployment bearer
//!   layer; authed in-handler by the per-session broker token.
//! - **vsock** ([`handle_vsock_connection`]): the Firecracker path. The
//!   FC backend's forge listener fires this for each in-guest dial; we
//!   read a [`ForgeRequest`], run the same core, write a [`ForgeResponse`].
//!
//! Either way the guest holds only a session-scoped broker token, never a
//! deployment token. OAuth operations select no subject/provider from guest
//! input: the coordinator resolves the durable session binding. git
//! credentials do not use this seam: the egress proxy injects them.

use axum::extract::{Path, State};
use axum::Json;
use engram_core::traits::HarnessByteStream;
use engram_core::types::ids::SessionId;
use engram_harness_proto::{read_msg, write_msg, ForgeOp, ForgeRequest, ForgeResponse};

use crate::state::SharedState;

// ---- host-facing forwarder (Firecracker split mode) --------------------

/// `POST /api/hosts/forge` — ADR 0023 split-mode forge forwarding.
///
/// On a split deployment the FC host can't run the forge `ForgeSink`
/// locally: the sink needs the coord's OAuth store + the broker-token
/// map, and the closure can't cross the coord↔host gRPC boundary
/// (`RemoteHostClient::set_forge_sink` is a no-op). So the host-agent
/// reads the in-guest [`ForgeRequest`] off the vsock stream and POSTs it
/// here; we run the exact same [`process_request`] core as the vsock
/// path and return the [`ForgeResponse`].
///
/// Mounted in the bearer-authed `/api/hosts/*` group (host identity).
/// The per-session broker token still rides in the body and is validated
/// by `process_request`, so this is not a way to bypass session scoping —
/// it's the same two-factor check the in-process path applies.
pub async fn forge_forward(
    State(state): State<SharedState>,
    Json(req): Json<ForgeRequest>,
) -> Json<ForgeResponse> {
    Json(process_request(&state, req).await)
}

/// Process-backend equivalent of the one-shot guest control channel. The
/// broker token is session-scoped; the path id must also match the framed
/// request so callers cannot accidentally cross session boundaries.
pub async fn credential_control(
    State(state): State<SharedState>,
    Path(id): Path<SessionId>,
    Json(req): Json<ForgeRequest>,
) -> Json<ForgeResponse> {
    if id != req.session_id {
        return Json(ForgeResponse::Error {
            message: "session mismatch".into(),
        });
    }
    Json(process_request(&state, req).await)
}

// ---- vsock transport (Firecracker) -------------------------------------

/// Handle one in-guest forge connection: read a [`ForgeRequest`], run
/// the shared core, write a [`ForgeResponse`]. Wired as the FC backend's
/// `ForgeSink` in `lib.rs`. Errors (including auth) come back as
/// `ForgeResponse::Error` rather than dropping the connection, so the
/// in-guest helper gets a usable message.
pub async fn handle_vsock_connection(state: SharedState, mut stream: HarnessByteStream) {
    let req: ForgeRequest = match read_msg(&mut stream).await {
        Ok(r) => r,
        Err(e) => {
            tracing::debug!(error = %e, "forge vsock: malformed request");
            return;
        }
    };
    let resp = process_request(&state, req).await;
    if let Err(e) = write_msg(&mut stream, &resp).await {
        tracing::debug!(error = %e, "forge vsock: response write failed");
    }
}

async fn process_request(state: &SharedState, req: ForgeRequest) -> ForgeResponse {
    if !crate::api::session_auth::authorize_broker_token(state, req.session_id, &req.broker_token)
        .await
    {
        return ForgeResponse::Error {
            message: "invalid or missing credential broker token".into(),
        };
    }
    match req.op {
        ForgeOp::FetchCredential { .. } => ForgeResponse::Error {
            message: "git credentials are injected by the egress proxy".into(),
        },
        ForgeOp::FetchOAuthCredential => match state.oauth.fetch_session(req.session_id).await {
            Ok((provider, version, opaque_bundle)) => ForgeResponse::OAuthCredential {
                provider,
                version,
                opaque_bundle,
            },
            Err(error) => ForgeResponse::Error {
                message: error.code().into(),
            },
        },
        ForgeOp::UpdateOAuthCredential {
            expected_version,
            opaque_bundle,
        } => match state
            .oauth
            .update_session(req.session_id, expected_version, &opaque_bundle)
            .await
        {
            Ok((provider, version, opaque_bundle)) => ForgeResponse::OAuthCredential {
                provider,
                version,
                opaque_bundle,
            },
            Err(error) => ForgeResponse::Error {
                message: error.code().into(),
            },
        },
        ForgeOp::ReportOAuthCredentialBroken {
            expected_version,
            reason,
        } => {
            // The guest picks the reason from a fixed set; cap it anyway so a
            // compromised guest cannot write unbounded text into the row.
            let reason: String = reason.chars().take(200).collect();
            match state
                .oauth
                .report_session_broken(req.session_id, expected_version, &reason)
                .await
            {
                Ok(()) => ForgeResponse::OAuthCredentialBroken,
                Err(error) => ForgeResponse::Error {
                    message: error.code().into(),
                },
            }
        }
    }
}
