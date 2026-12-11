//! ADRs 0023 and 0106 in-session credential-control seam.
//!
//! One operation the in-guest `GIT_ASKPASS` helper invokes — mint a fresh
//! git clone/push credential — reachable over two transports that share the
//! same auth + dispatch core:
//!
//! - **HTTP** (`GET /sessions/:id/git-credential`): the ProcessBackend /
//!   `--mode=all` loopback path. Mounted OUTSIDE the deployment bearer
//!   layer; authed in-handler by the per-session broker token.
//! - **vsock** ([`handle_vsock_connection`]): the Firecracker path. The
//!   FC backend's forge listener fires this for each in-guest dial; we
//!   read a [`ForgeRequest`], run the same core, write a [`ForgeResponse`].
//!
//! Either way the guest holds only a session-scoped broker token, never a
//! deployment token. OAuth operations select no subject/provider from guest
//! input: the coordinator resolves the durable session binding.
//!
//! ADR 0056 P3 folded PR-open onto the egress inject+observe plane, so this
//! seam now carries ONLY the git credential — the one delivery the egress
//! interceptor can't header-inject (git speaks a credential-helper protocol,
//! not a header-authed HTTP API).

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use engram_core::traits::{CredentialHint, HarnessByteStream, Integration, ScopedCredential};
use engram_core::types::ids::SessionId;
use engram_harness_proto::{read_msg, write_msg, ForgeOp, ForgeRequest, ForgeResponse};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::state::SharedState;

// ---- shared auth + dispatch core (HTTP + vsock) ------------------------

/// Why a forge request was denied. Maps onto an HTTP status (HTTP path)
/// or a `ForgeResponse::Error` message (vsock path).
enum Denied {
    NoForge,
    BadToken,
}

impl Denied {
    fn message(&self) -> &'static str {
        match self {
            Self::NoForge => "no git forge is configured",
            Self::BadToken => "invalid or missing forge token",
        }
    }
}

impl From<Denied> for ApiError {
    fn from(d: Denied) -> Self {
        match d {
            Denied::NoForge => ApiError::Unsupported(d.message().into()),
            Denied::BadToken => ApiError::Unauthorized(d.message().into()),
        }
    }
}

/// Verify the per-session broker token (constant-time) and return the
/// configured forge. Layers the forge-configured check on top of the
/// shared [`crate::api::session_auth::authorize_broker_token`].
async fn authorize(
    state: &SharedState,
    session: SessionId,
    token: &str,
) -> Result<Arc<dyn Integration>, Denied> {
    let integration = state
        .integrations
        .resolve("github", &state.services.secrets)
        .await
        .ok_or(Denied::NoForge)?;
    if crate::api::session_auth::authorize_broker_token(state, session, token).await {
        Ok(integration)
    } else {
        Err(Denied::BadToken)
    }
}

/// Mint a credential, rejecting a host that doesn't match the forge.
///
/// ADR 0056 (Plane A): the token is scoped to the session's bound capabilities
/// — read them from PG and hand them to the mint, which clamps the GitHub App
/// permissions to exactly what the profile granted (filtering to its own
/// provider). An empty set falls back to the provider's default scopes.
async fn op_fetch_credential(
    state: &SharedState,
    session: SessionId,
    integration: &Arc<dyn Integration>,
    host: Option<String>,
    owner: Option<String>,
) -> Result<ScopedCredential, String> {
    let caps = state
        .services
        .meta
        .get_session_capabilities(session)
        .await
        .map_err(|e| format!("read session capabilities: {e}"))?;
    // The git remote host (e.g. github.com); the integration validates it against
    // its own served host. This is the one caller that legitimately sets it.
    let hint = CredentialHint {
        served_host: host.filter(|s| !s.is_empty()),
        owner: owner.filter(|s| !s.is_empty()),
    };
    integration
        .mint_credential(&caps, &hint)
        .await
        .map_err(|e| format!("mint git credential: {e}"))
}

/// Extract a `Bearer <token>` value from the `Authorization` header.
fn bearer(headers: &HeaderMap) -> Option<String> {
    let v = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?;
    crate::auth::extract_bearer_token(v).map(str::to_string)
}

// ---- HTTP transport ----------------------------------------------------

#[derive(Deserialize)]
pub struct GitCredentialQuery {
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
}

#[derive(Serialize)]
pub struct GitCredentialResponse {
    pub username: String,
    pub password: String,
    pub expires_at: String,
}

/// `GET /sessions/:id/git-credential` — mint a fresh installation
/// credential. The guest fetches per git op, so token expiry is
/// invisible in-guest.
pub async fn git_credential(
    State(state): State<SharedState>,
    Path(id): Path<SessionId>,
    Query(q): Query<GitCredentialQuery>,
    headers: HeaderMap,
) -> Result<Json<GitCredentialResponse>, ApiError> {
    let token =
        bearer(&headers).ok_or_else(|| ApiError::Unauthorized("missing forge token".into()))?;
    let integration = authorize(&state, id, &token).await?;
    let cred = op_fetch_credential(&state, id, &integration, q.host, q.owner)
        .await
        .map_err(ApiError::Internal)?;
    let ScopedCredential::Basic {
        username,
        password,
        expires_at,
    } = cred
    else {
        return Err(ApiError::Internal(
            "github mint returned a non-basic credential".into(),
        ));
    };
    Ok(Json(GitCredentialResponse {
        username,
        password,
        expires_at: expires_at.to_rfc3339(),
    }))
}

// ---- host-facing forwarder (Firecracker split mode) --------------------

/// `POST /api/hosts/forge` — ADR 0023 split-mode forge forwarding.
///
/// On a split deployment the FC host can't run the forge `ForgeSink`
/// locally: the sink needs the coord's `GitForge` + the broker-token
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
        ForgeOp::FetchCredential { host, owner } => {
            let integration = match state
                .integrations
                .resolve("github", &state.services.secrets)
                .await
            {
                Some(integration) => integration,
                None => {
                    return ForgeResponse::Error {
                        message: Denied::NoForge.message().into(),
                    }
                }
            };
            match op_fetch_credential(state, req.session_id, &integration, Some(host), owner).await
            {
                Ok(ScopedCredential::Basic {
                    username, password, ..
                }) => ForgeResponse::Credential { username, password },
                Ok(_) => ForgeResponse::Error {
                    message: "github mint returned a non-basic credential".into(),
                },
                Err(message) => ForgeResponse::Error { message },
            }
        }
        #[cfg(not(feature = "oauth"))]
        ForgeOp::FetchOAuthCredential
        | ForgeOp::UpdateOAuthCredential { .. }
        | ForgeOp::ReportOAuthCredentialBroken { .. } => ForgeResponse::Error {
            message: crate::feature::Feature::OAuth.disabled_message("an OAuth session credential"),
        },
        #[cfg(feature = "oauth")]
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
        #[cfg(feature = "oauth")]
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
        #[cfg(feature = "oauth")]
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

// ---- session env ------------------------------------------------------

/// The env the in-guest git credential helper needs, when the session holds a
/// capability for a git-forge provider. Nothing otherwise.
pub(crate) async fn inject_env(
    state: &SharedState,
    session_id: SessionId,
    env: &mut HashMap<String, String>,
) -> Result<(), ApiError> {
    // ADR 0056 P2: a git-forge provider is one that resolves a mint engine
    // AND declares a git-forge host (`Integration::git_forge_host`).
    let caps = state
        .services
        .meta
        .get_session_capabilities(session_id)
        .await?;
    // The session's bound caps that belong to a git-forge provider.
    let mut git_caps: Vec<&engram_core::types::Capability> = Vec::new();
    let mut seen: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for provider in caps.iter().map(|c| c.provider.as_str()) {
        if !seen.insert(provider) {
            continue;
        }
        let is_git_forge = state
            .integrations
            .resolve(provider, &state.services.secrets)
            .await
            .and_then(|e| e.git_forge_host())
            .is_some();
        if is_git_forge {
            git_caps.extend(caps.iter().filter(|c| c.provider == provider));
        }
    }
    if git_caps.is_empty() {
        return Ok(());
    }
    let token = crate::api::sessions::get_or_mint_broker_token(state, session_id)
        .await
        .ok_or_else(|| ApiError::Internal("session broker token resolution failed".into()))?;
    env.insert("ENGRAM_FORGE_TOKEN".into(), token);
    // Owner hint: the org segment of the first git-forge capability that scopes a
    // resource (`github:contents:write@owner/repo` → `owner`). Omitted otherwise —
    // the single-installation App resolves the installation without it.
    if let Some(owner) = git_caps.iter().find_map(|c| {
        c.resource
            .as_deref()
            .and_then(|r| r.split('/').next())
            .filter(|o| !o.is_empty())
    }) {
        env.insert("ENGRAM_FORGE_OWNER".into(), owner.to_string());
    }
    // Where the in-guest helper reaches the forge endpoints. HostTcp
    // (ProcessBackend / `--mode=all`): the guest shares host networking,
    // so it hits the coord on loopback. Vsock (Firecracker): the helper
    // uses the agentd forge-request bridge instead (ADR 0023 §5), so no
    // HTTP URL is injected here.
    if let Some(ep) = crate::api::sessions::loopback_endpoint(state) {
        env.insert("ENGRAM_FORGE_ENDPOINT".into(), ep);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_extracts_only_bearer_scheme() {
        use axum::http::{header::AUTHORIZATION, HeaderValue};
        let mut h = HeaderMap::new();
        h.insert(AUTHORIZATION, HeaderValue::from_static("Bearer tok123"));
        assert_eq!(bearer(&h).as_deref(), Some("tok123"));
        assert!(bearer(&HeaderMap::new()).is_none());
        let mut basic = HeaderMap::new();
        basic.insert(AUTHORIZATION, HeaderValue::from_static("Basic tok123"));
        assert!(bearer(&basic).is_none());
    }

    #[tokio::test]
    async fn capability_read_failure_prevents_credential_minting() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock);
        let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github(
            "test-token",
        ));
        let engine: Arc<dyn Integration> = forge.clone();
        let session = SessionId::from(uuid::Uuid::from_u128(1));
        meta.set_outage(true);
        let error = op_fetch_credential(&state, session, &engine, None, None)
            .await
            .unwrap_err();
        assert!(error.starts_with("read session capabilities:"), "{error}");
        assert!(forge.recorded_mint_caps().is_empty());
        meta.set_outage(false);
        op_fetch_credential(&state, session, &engine, None, None)
            .await
            .unwrap();
        assert_eq!(forge.recorded_mint_caps(), vec![vec![]]);
    }
}
