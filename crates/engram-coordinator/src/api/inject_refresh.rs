//! `POST /api/hosts/:id/sessions/:session_id/inject/refresh`: the host's
//! egress proxy gets a fresh minted inject credential before the current one
//! expires.

use axum::extract::{Path, State};
use axum::Json;
use chrono::{DateTime, Utc};
use engram_core::{HostId, SessionId};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::state::SharedState;

#[derive(Deserialize)]
pub struct RefreshInjectRequest {
    /// Immutable host-side authority stored on the inject entry at boot.
    pub mint_source: engram_core::types::integration::CredentialMintSource,
    #[serde(default)]
    pub purpose: engram_core::types::integration::CredentialPurpose,
}

#[derive(Serialize)]
pub struct RefreshInjectResponse {
    /// The header the credential renders into (unchanged across a refresh, but
    /// returned so the proxy needn't assume the scheme).
    pub header_name: String,
    /// The freshly rendered header value (e.g. `Bearer ghs_…`) — the proxy
    /// substitutes it verbatim. Host-side only; never reaches the guest.
    pub secret: String,
    /// When the new credential expires (drives the proxy's next refresh).
    pub expires_at: DateTime<Utc>,
}

/// Refresh a credential for a non-terminal session bound to the requesting host.
pub async fn refresh_inject(
    State(state): State<SharedState>,
    Path((host_id, session_id)): Path<(HostId, SessionId)>,
    Json(req): Json<RefreshInjectRequest>,
) -> Result<Json<RefreshInjectResponse>, ApiError> {
    let session = state.services.meta.get_session(session_id).await?;
    // Check ownership first, so that a host cannot read the state of a
    // session that it does not run.
    if session.host_id != Some(host_id) {
        return Err(ApiError::Forbidden(format!(
            "session {session_id} is not assigned to host {host_id}"
        )));
    }
    if session.status.is_terminal() {
        return Err(ApiError::Conflict(format!(
            "session {session_id} is terminal ({})",
            session.status.as_str()
        )));
    }
    // A host-only purpose exists only for a source the orchestrator mints.
    let remote_connection = {
        use engram_core::types::integration::CredentialMintSource as Source;
        match &req.mint_source {
            Source::Federated { connection_id, .. } => Some(connection_id),
            Source::Connection {
                connection_id,
                provider,
            } if !state.integrations.has_local_provider(provider) => Some(connection_id),
            Source::Connection { .. }
            | Source::OauthConnector { .. }
            | Source::OauthUser { .. } => None,
        }
    };
    let (header_name, secret, expires_at) = if req.purpose.as_str() == "api" {
        let (header, expires_at) =
            crate::credential_mint::refresh_inject_header(&state, session_id, &req.mint_source)
                .await?
                .ok_or_else(|| {
                    ApiError::Internal(format!(
                        "inject refresh for {:?} on session {session_id} could not be minted",
                        req.mint_source
                    ))
                })?;
        (header.name, header.value, expires_at)
    } else if let Some(connection_id) = remote_connection {
        let (token, expires_at) = crate::credential_mint::mint_remote_connection_credential(
            &state,
            session_id,
            connection_id,
            req.purpose.clone(),
        )
        .await
        .ok_or_else(|| ApiError::Internal("host credential could not be minted".into()))?;
        (String::new(), token, expires_at)
    } else {
        return Err(ApiError::BadRequest(
            "credential purpose is invalid for source".into(),
        ));
    };
    tracing::debug!(
        %host_id,
        %session_id,
        source = ?req.mint_source,
        purpose = ?req.purpose,
        %expires_at,
        "minted host-side connection credential",
    );
    Ok(Json(RefreshInjectResponse {
        header_name,
        secret,
        expires_at,
    }))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use engram_core::SessionState;

    use super::*;
    use crate::test_support::sim_state;

    #[tokio::test]
    async fn refresh_requires_a_bound_nonterminal_session() {
        use engram_core::traits::MetadataStore;
        use engram_core::types::integration::{CredentialMintSource, CredentialPurpose};
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = sim_state(meta.clone(), clock);
        let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github(
            "test-token",
        ));
        Arc::get_mut(&mut state).unwrap().integrations =
            crate::integrations::IntegrationBroker::with(forge.clone());
        let session = meta
            .create_session(engram_core::types::session::SessionSpec {
                image: "test/image:v1".into(),
                mode: Default::default(),
            })
            .await
            .unwrap();
        let host = HostId::from(uuid::Uuid::from_u128(1));
        let other = HostId::from(uuid::Uuid::from_u128(2));
        let missing = SessionId::from(uuid::Uuid::from_u128(3));
        let request = || {
            Json(RefreshInjectRequest {
                mint_source: CredentialMintSource::Connection {
                    connection_id: "test-connection".into(),
                    provider: "github".into(),
                },
                purpose: CredentialPurpose::default(),
            })
        };
        let call =
            |host, session| refresh_inject(State(state.clone()), Path((host, session)), request());
        assert!(matches!(
            call(host, missing).await,
            Err(ApiError::NotFound(_))
        ));
        assert!(matches!(
            call(host, session).await,
            Err(ApiError::Forbidden(_))
        ));
        meta.assign_session_host(session, Some(host)).await.unwrap();
        assert!(matches!(
            call(other, session).await,
            Err(ApiError::Forbidden(_))
        ));
        for status in [
            SessionState::Completed,
            SessionState::Failed,
            SessionState::Dead,
        ] {
            meta.with_db_mut(|db| db.sessions.get_mut(&session).unwrap().session.status = status);
            assert!(matches!(
                call(host, session).await,
                Err(ApiError::Conflict(_))
            ));
            assert!(matches!(
                call(other, session).await,
                Err(ApiError::Forbidden(_))
            ));
        }
        let remote_request = || {
            Json(RefreshInjectRequest {
                mint_source: CredentialMintSource::Connection {
                    connection_id: "test-connection".into(),
                    provider: "gcp".into(),
                },
                purpose: CredentialPurpose::new("tunnel"),
            })
        };
        assert!(matches!(
            refresh_inject(
                State(state.clone()),
                Path((host, session)),
                remote_request()
            )
            .await,
            Err(ApiError::Conflict(_))
        ));
        meta.with_db_mut(|db| {
            db.sessions.get_mut(&session).unwrap().session.status = SessionState::Active
        });
        assert!(matches!(
            refresh_inject(
                State(state.clone()),
                Path((other, session)),
                remote_request()
            )
            .await,
            Err(ApiError::Forbidden(_))
        ));
        assert!(matches!(
            refresh_inject(
                State(state.clone()),
                Path((host, missing)),
                remote_request()
            )
            .await,
            Err(ApiError::NotFound(_))
        ));
        assert!(forge.recorded_mint_caps().is_empty());
        let response = call(host, session).await.unwrap();
        assert!(!response.secret.is_empty());
        assert_eq!(forge.recorded_mint_caps().len(), 1);
        meta.set_outage(true);
        assert!(matches!(
            call(host, session).await,
            Err(ApiError::Internal(_))
        ));
        assert_eq!(forge.recorded_mint_caps().len(), 1);
    }

    /// A host-only purpose (a Cloud SQL tunnel login) returns the raw token
    /// for both remote sources, and is refused for a source the orchestrator
    /// does not mint.
    #[tokio::test]
    async fn a_host_only_purpose_mints_the_raw_token_for_remote_sources() {
        use crate::test_support::{FakeConnectionBroker, FAKE_BROKER_EXPIRY};
        use engram_core::traits::MetadataStore;
        use engram_core::types::integration::{CredentialMintSource, CredentialPurpose};
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = sim_state(meta.clone(), clock);
        let broker = FakeConnectionBroker::start().await;
        Arc::get_mut(&mut state).unwrap().integrations = broker.integrations();
        let session = meta
            .create_session(engram_core::types::session::SessionSpec {
                image: "test/image:v1".into(),
                mode: Default::default(),
            })
            .await
            .unwrap();
        let host = HostId::from(uuid::Uuid::from_u128(1));
        meta.assign_session_host(session, Some(host)).await.unwrap();
        let call = |mint_source| {
            refresh_inject(
                State(state.clone()),
                Path((host, session)),
                Json(RefreshInjectRequest {
                    mint_source,
                    purpose: CredentialPurpose::new("cloud_sql_login"),
                }),
            )
        };

        for (index, mint_source) in [
            CredentialMintSource::Federated {
                connection_id: "conn-new".into(),
                provider: "gcp".into(),
            },
            CredentialMintSource::Connection {
                connection_id: "conn-old".into(),
                provider: "gcp".into(),
            },
        ]
        .into_iter()
        .enumerate()
        {
            let response = call(mint_source).await.unwrap();
            assert_eq!(response.header_name, "");
            assert_eq!(response.secret, format!("tok-{}", index + 1));
            assert_eq!(
                response.expires_at,
                FAKE_BROKER_EXPIRY.parse::<DateTime<Utc>>().unwrap()
            );
        }
        let requests = broker.requests();
        assert_eq!(
            requests
                .iter()
                .map(|request| (
                    request.body["connectionId"].as_str().unwrap(),
                    request.body["purpose"].as_str().unwrap()
                ))
                .collect::<Vec<_>>(),
            vec![
                ("conn-new", "cloud_sql_login"),
                ("conn-old", "cloud_sql_login")
            ]
        );

        for local in [
            CredentialMintSource::OauthConnector {
                connection_id: "conn-linear".into(),
                provider: "linear".into(),
            },
            CredentialMintSource::Connection {
                connection_id: "conn-github".into(),
                provider: "github".into(),
            },
        ] {
            assert!(matches!(call(local).await, Err(ApiError::BadRequest(_))));
        }
        assert_eq!(broker.requests().len(), 2);
    }
}
