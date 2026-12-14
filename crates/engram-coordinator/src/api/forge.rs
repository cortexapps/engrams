//! ADRs 0023, 0106 and 0107: the in-session credential-control seam.
//!
//! It carries the session's opaque OAuth cache operations. A request is
//! authorized as the session of the VM that dialled: the backend's per-VM
//! vsock listener names the calling sandbox, and the coordinator acts for
//! the non-terminal session bound to it. The session a guest names in its
//! request must be that one; the guest holds no credential for this seam.
//! OAuth operations select no subject/provider from guest input either: the
//! coordinator resolves the durable session binding. git credentials do
//! not use this seam: the egress proxy injects them.
//!
//! - **vsock, in-process host** ([`handle_vsock_connection`]): the
//!   coordinator's local backend fires it for each guest dial.
//! - **split mode** ([`forge_forward`]): the host-agent reads the request
//!   off the vsock stream, adds the calling sandbox and the session its
//!   own binding store names, and forwards it.

use axum::extract::{Path, State};
use axum::Json;
#[cfg(feature = "embedded-host")]
use engram_core::traits::HarnessByteStream;
use engram_core::types::ids::SessionId;
use engram_core::{HostId, SandboxId};
#[cfg(feature = "embedded-host")]
use engram_harness_proto::{read_msg, write_msg};
use engram_harness_proto::{ForgeOp, ForgeRequest, ForgeResponse};

use crate::state::SharedState;

/// `POST /api/hosts/{id}/sessions/{session_id}/sandboxes/{sandbox_id}/credential-control`
/// — split-mode forwarding. The host-agent names the calling sandbox and the
/// session its binding store holds for it; the coordinator checks both
/// against the session's current binding before it runs the operation.
/// Mounted in the bearer-authed `/api/hosts/*` group.
pub async fn forge_forward(
    State(state): State<SharedState>,
    Path((host_id, session_id, sandbox_id)): Path<(HostId, SessionId, SandboxId)>,
    Json(req): Json<ForgeRequest>,
) -> Json<ForgeResponse> {
    Json(process_request(&state, host_id, sandbox_id, Some(session_id), req).await)
}

/// Handle one in-guest connection on the in-process host: read a
/// [`ForgeRequest`], run the shared core, write a [`ForgeResponse`].
/// Errors (including a refusal) come back as `ForgeResponse::Error`
/// rather than dropping the connection, so the guest gets a usable
/// message.
#[cfg(feature = "embedded-host")]
pub async fn handle_vsock_connection(
    state: SharedState,
    host_id: HostId,
    sandbox_id: SandboxId,
    mut stream: HarnessByteStream,
) {
    let req: ForgeRequest = match read_msg(&mut stream).await {
        Ok(r) => r,
        Err(e) => {
            tracing::debug!(error = %e, "forge vsock: malformed request");
            return;
        }
    };
    let resp = process_request(&state, host_id, sandbox_id, None, req).await;
    if let Err(e) = write_msg(&mut stream, &resp).await {
        tracing::debug!(error = %e, "forge vsock: response write failed");
    }
}

async fn process_request(
    state: &SharedState,
    host_id: HostId,
    sandbox_id: SandboxId,
    host_session: Option<SessionId>,
    req: ForgeRequest,
) -> ForgeResponse {
    let session_id = match crate::api::host_http::guest_session(
        state,
        host_id,
        sandbox_id,
        host_session,
        req.session_id,
    )
    .await
    {
        Ok(session_id) => session_id,
        Err(message) => {
            return ForgeResponse::Error {
                message: message.into(),
            }
        }
    };
    match req.op {
        ForgeOp::FetchCredential { .. } => ForgeResponse::Error {
            message: "git credentials are injected by the egress proxy".into(),
        },
        ForgeOp::FetchOAuthCredential => {
            match state.providers.oauth.fetch_session(session_id).await {
                Ok((provider, version, opaque_bundle)) => ForgeResponse::OAuthCredential {
                    provider,
                    version,
                    opaque_bundle,
                },
                Err(error) => ForgeResponse::Error {
                    message: error.code().into(),
                },
            }
        }
        ForgeOp::UpdateOAuthCredential {
            expected_version,
            opaque_bundle,
        } => match state
            .providers
            .oauth
            .update_session(session_id, expected_version, &opaque_bundle)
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
                .providers
                .oauth
                .report_session_broken(session_id, expected_version, &reason)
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
