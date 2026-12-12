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

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use engram_core::traits::{CredentialHint, HarnessByteStream, Integration, ScopedCredential};
use engram_core::types::ids::SessionId;
use engram_core::types::Capability;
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

/// Why a git credential was not minted.
#[derive(Debug)]
enum FetchError {
    /// The session's capabilities do not allow the request.
    Denied(String),
    /// A store read or the mint failed.
    Failed(String),
}

impl FetchError {
    fn into_message(self) -> String {
        match self {
            Self::Denied(m) | Self::Failed(m) => m,
        }
    }
}

/// The forge accounts a session may use: the owner of each resource-scoped
/// capability in `caps`, in capability order. The first one is the default.
pub(crate) fn session_forge_owners<'a>(
    caps: impl IntoIterator<Item = &'a Capability>,
) -> impl Iterator<Item = &'a str> {
    caps.into_iter().filter_map(Capability::resource_owner)
}

/// The owner a git credential is minted under. The session must hold a
/// capability for `provider`. A requested owner must be one of the session's
/// forge owners (compared without case, as forge account names are); the
/// capability's spelling is used. With no requested owner the session's
/// default owner is used. `None` means the session's capabilities name no
/// owner and the integration picks its default installation.
fn credential_owner(
    caps: &[Capability],
    provider: &str,
    requested: Option<&str>,
) -> Result<Option<String>, String> {
    let forge_caps: Vec<&Capability> = caps.iter().filter(|c| c.provider == provider).collect();
    if forge_caps.is_empty() {
        return Err(format!(
            "this session has no {provider} capability; add one to its profile to use git"
        ));
    }
    let mut owners = session_forge_owners(forge_caps);
    match requested {
        None => Ok(owners.next().map(str::to_string)),
        Some(requested) => owners
            .find(|o| o.eq_ignore_ascii_case(requested))
            .map(|o| Some(o.to_string()))
            .ok_or_else(|| {
                format!("owner `{requested}` is not in this session's {provider} capabilities")
            }),
    }
}

/// Mint a git credential for the session's capabilities, under an owner they
/// name. The integration rejects a host it does not serve.
async fn op_fetch_credential(
    state: &SharedState,
    session: SessionId,
    integration: &Arc<dyn Integration>,
    host: Option<String>,
    owner: Option<String>,
) -> Result<ScopedCredential, FetchError> {
    let caps = state
        .services
        .meta
        .get_session_capabilities(session)
        .await
        .map_err(|e| FetchError::Failed(format!("read session capabilities: {e}")))?;
    let owner = credential_owner(
        &caps,
        integration.provider(),
        owner.as_deref().filter(|s| !s.is_empty()),
    )
    .map_err(FetchError::Denied)?;
    let hint = CredentialHint {
        // The git remote host; the integration checks it against its own.
        served_host: host.filter(|s| !s.is_empty()),
        owner,
    };
    integration
        .mint_credential(&caps, &hint)
        .await
        .map_err(|e| FetchError::Failed(format!("mint git credential: {e}")))
}

use crate::api::session_auth::bearer;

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
        .map_err(|e| match e {
            FetchError::Denied(m) => ApiError::Forbidden(m),
            FetchError::Failed(m) => ApiError::Internal(m),
        })?;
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
                Err(e) => ForgeResponse::Error {
                    message: e.into_message(),
                },
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use engram_core::traits::MetadataStore;

    fn caps(specs: &[&str]) -> Vec<Capability> {
        specs
            .iter()
            .map(|s| Capability::parse(s).unwrap())
            .collect()
    }

    struct Fixture {
        state: SharedState,
        meta: Arc<engram_sim::SimMetadataStore>,
        forge: Arc<engram_git_dev::StaticGitHubIntegration>,
        engine: Arc<dyn Integration>,
    }

    fn fixture() -> Fixture {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = crate::test_support::sim_state(meta.clone(), clock);
        let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github(
            "test-token",
        ));
        Arc::get_mut(&mut state).expect("sole owner").integrations =
            crate::integrations::IntegrationBroker::with(forge.clone());
        let engine: Arc<dyn Integration> = forge.clone();
        Fixture {
            state,
            meta,
            forge,
            engine,
        }
    }

    #[test]
    fn owner_requires_a_capability_for_the_provider() {
        let err = credential_owner(&[], "github", None).unwrap_err();
        assert!(err.contains("no github capability"), "{err}");
        let other = caps(&["datadog:logs:read@acme/app"]);
        assert!(credential_owner(&other, "github", None).is_err());
        assert!(credential_owner(&other, "github", Some("acme")).is_err());
    }

    #[test]
    fn owner_defaults_to_the_first_capability_owner() {
        let bound = caps(&[
            "datadog:logs:read@metrics/x",
            "github:pulls:write",
            "github:contents:write@acme/app",
            "github:contents:read@other/lib",
        ]);
        assert_eq!(
            credential_owner(&bound, "github", None).unwrap().as_deref(),
            Some("acme")
        );
        let unscoped = caps(&["github:contents:write"]);
        assert_eq!(credential_owner(&unscoped, "github", None).unwrap(), None);
    }

    #[test]
    fn owner_request_must_match_a_capability_owner() {
        let bound = caps(&[
            "github:contents:write@acme/app",
            "github:contents:read@other/lib",
        ]);
        for (requested, owner) in [("acme", "acme"), ("ACME", "acme"), ("other", "other")] {
            assert_eq!(
                credential_owner(&bound, "github", Some(requested))
                    .unwrap()
                    .as_deref(),
                Some(owner)
            );
        }
        let err = credential_owner(&bound, "github", Some("intruder")).unwrap_err();
        assert!(err.contains("`intruder`"), "{err}");
        // An unscoped capability names no owner, so it allows no requested owner.
        let unscoped = caps(&["github:contents:write"]);
        assert!(credential_owner(&unscoped, "github", Some("acme")).is_err());
    }

    /// The gate selects the owner only: the mint gets every capability the
    /// session holds, as it did before the gate.
    #[tokio::test]
    async fn mint_receives_every_session_capability() {
        let f = fixture();
        let session = SessionId::from(uuid::Uuid::from_u128(4));
        let bound = caps(&[
            "github:contents:write@acme/app",
            "github:contents:read@other/lib",
            "github:pulls:write",
            "datadog:logs:read",
        ]);
        f.meta
            .bind_session_capabilities(session, &bound)
            .await
            .unwrap();
        op_fetch_credential(&f.state, session, &f.engine, None, Some("other".into()))
            .await
            .unwrap();
        assert_eq!(f.forge.recorded_mint_caps(), vec![bound]);
        assert_eq!(f.forge.recorded_mint_owners(), vec![Some("other".into())]);
    }

    #[tokio::test]
    async fn capability_read_failure_prevents_credential_minting() {
        let f = fixture();
        let session = SessionId::from(uuid::Uuid::from_u128(1));
        f.meta
            .bind_session_capabilities(session, &caps(&["github:contents:read"]))
            .await
            .unwrap();
        f.meta.set_outage(true);
        let error = op_fetch_credential(&f.state, session, &f.engine, None, None)
            .await
            .unwrap_err()
            .into_message();
        assert!(error.starts_with("read session capabilities:"), "{error}");
        assert!(f.forge.recorded_mint_caps().is_empty());
        f.meta.set_outage(false);
        op_fetch_credential(&f.state, session, &f.engine, None, None)
            .await
            .unwrap();
        assert_eq!(
            f.forge.recorded_mint_caps(),
            vec![caps(&["github:contents:read"])]
        );
    }

    #[tokio::test]
    async fn session_without_git_capability_is_denied_before_the_mint() {
        let f = fixture();
        let session = SessionId::from(uuid::Uuid::from_u128(2));
        let err = op_fetch_credential(&f.state, session, &f.engine, None, None)
            .await
            .unwrap_err();
        assert!(matches!(err, FetchError::Denied(_)), "{err:?}");
        assert!(f.forge.recorded_mint_caps().is_empty());
    }

    /// The vsock sink reads the guest frame and answers on the same stream;
    /// the capability gate applies there like on the HTTP routes.
    #[tokio::test]
    async fn vsock_sink_denies_a_session_without_git_capability() {
        let f = fixture();
        let session = SessionId::from(uuid::Uuid::from_u128(3));
        f.state.git_broker_tokens.insert(session, "tok".to_string());
        let (mut guest, host) = tokio::io::duplex(64 * 1024);
        let serve = tokio::spawn(handle_vsock_connection(f.state.clone(), Box::pin(host)));
        let request = |owner: Option<&str>| ForgeRequest {
            session_id: session,
            broker_token: "tok".into(),
            op: ForgeOp::FetchCredential {
                host: "github.com".into(),
                owner: owner.map(str::to_string),
            },
        };
        write_msg(&mut guest, &request(None)).await.unwrap();
        let resp: ForgeResponse = read_msg(&mut guest).await.unwrap();
        serve.await.unwrap();
        let ForgeResponse::Error { message } = resp else {
            panic!("expected a denial, got {resp:?}");
        };
        assert!(message.contains("no github capability"), "{message}");
        assert!(f.forge.recorded_mint_caps().is_empty());

        f.meta
            .bind_session_capabilities(session, &caps(&["github:contents:write@acme/app"]))
            .await
            .unwrap();
        let resp = process_request(&f.state, request(Some("intruder"))).await;
        assert!(matches!(resp, ForgeResponse::Error { .. }), "{resp:?}");
        let resp = process_request(&f.state, request(Some("acme"))).await;
        assert!(matches!(resp, ForgeResponse::Credential { .. }), "{resp:?}");
        assert_eq!(
            f.forge.recorded_mint_owners(),
            vec![Some("acme".to_string())]
        );
    }
}
