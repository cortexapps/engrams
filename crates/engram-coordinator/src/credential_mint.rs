//! Minted inject credentials: the credential of one integration-policy inject
//! entry, minted by a local engine or by the orchestrator's connection broker.
//! The egress proxy renders it into the matched request on the host; the
//! credential never enters the guest.

use engram_core::types::egress::EgressInjectEntry;
use engram_core::types::integration::{CredentialMintSource, IntegrationInject};
use engram_core::SessionId;

use crate::error::ApiError;
use crate::state::SharedState;

/// A connector OAuth token from the sealed store.
pub(crate) struct OAuthToken {
    pub(crate) secret: String,
    pub(crate) expires_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// Resolve the sealed (and, when expired, refreshed) OAuth token of `key`.
/// `Err` carries the store's error code.
#[cfg(feature = "oauth")]
pub(crate) async fn resolve_oauth_token(
    state: &SharedState,
    key: &engram_core::types::oauth::OAuthCredentialKey,
) -> Result<OAuthToken, String> {
    state
        .oauth
        .resolve_connector_token(key)
        .await
        .map(|token| OAuthToken {
            secret: token.secret,
            expires_at: token.expires_at,
        })
        .map_err(|error| error.code().to_string())
}

/// A build without `oauth` holds no OAuth credential. Create refuses a policy
/// that names one, so only a policy persisted by a build with the feature, or
/// an integration op, reaches here.
#[cfg(not(feature = "oauth"))]
pub(crate) async fn resolve_oauth_token(
    _state: &SharedState,
    _key: &engram_core::types::oauth::OAuthCredentialKey,
) -> Result<OAuthToken, String> {
    Err(crate::feature::Feature::OAuth.disabled_message("an OAuth connector credential"))
}

/// The egress entry for one minted inject: the policy owns the gating (hosts,
/// methods, paths), the provider owns the header. `caps` holds the session's
/// bound capabilities, read on the first call. `None` (logged) when the
/// credential is not available.
pub(crate) async fn minted_inject_entry(
    state: &SharedState,
    session_id: SessionId,
    inj: &IntegrationInject,
    mint_source: &CredentialMintSource,
    caps: &mut Option<Vec<engram_core::types::Capability>>,
) -> Result<Option<EgressInjectEntry>, ApiError> {
    let caps = match caps {
        Some(caps) => caps,
        None => caps.insert(
            state
                .services
                .meta
                .get_session_capabilities(session_id)
                .await?,
        ),
    };
    let Some((h, expires_at)) = mint_inject_header(state, session_id, mint_source, caps).await
    else {
        return Ok(None);
    };
    // A connection mint returns a rendered header (name and full value; the
    // template is "{}"). The other sources return the raw token, which the
    // policy's own header name and template render, so a refresh only has to
    // supply a new raw token.
    let (header_name, header_template) = match mint_source {
        CredentialMintSource::Connection { .. } => (h.name, "{}".to_string()),
        CredentialMintSource::OauthConnector { .. }
        | CredentialMintSource::OauthUser { .. }
        | CredentialMintSource::Federated { .. } => {
            (inj.header_name.clone(), inj.header_template.clone())
        }
    };
    Ok(Some(EgressInjectEntry {
        secret: h.value,
        header_name,
        header_template,
        allow_hosts: inj.hosts.clone(),
        allow_host_patterns: Vec::new(),
        methods: inj.methods.clone(),
        path_globs: inj.path_globs.clone(),
        // The same minted token authorizes REST and GraphQL on the
        // provider's host.
        graphql_operation: inj.graphql_operation.clone(),
        graphql_field: inj.graphql_field.clone(),
        // The proxy refreshes a minted entry near `expires_at`.
        mint_source: Some(mint_source.clone()),
        expires_at: Some(expires_at),
    }))
}

/// Mint the credential of one inject entry. A local engine mints a credential
/// scoped to the session's caps and renders it into a header
/// (`Integration::inject_header`, e.g. github → `Bearer`). The orchestrator
/// mints every other source; the OAuth and `Federated` sources give the raw
/// token with an empty header name. The credential never enters the guest.
/// The `expires_at` lets the egress proxy mint again before the token goes
/// stale. `None` (logged) when the provider isn't resolvable, minting fails, or
/// the credential isn't header-injectable (e.g. AWS SigV4).
async fn mint_inject_header(
    state: &SharedState,
    session_id: SessionId,
    source: &CredentialMintSource,
    caps: &[engram_core::types::Capability],
) -> Option<(
    engram_core::traits::InjectHeader,
    chrono::DateTime<chrono::Utc>,
)> {
    let (connection_id, provider) = match source {
        CredentialMintSource::Connection {
            connection_id,
            provider,
        } => (connection_id, provider),
        // ADR 0106 addendum: connector OAuth — resolve the sealed, refreshed
        // access token. The raw token is the inject value; the entry's own
        // header template renders around it.
        CredentialMintSource::OauthConnector {
            connection_id,
            provider,
        } => {
            let key = engram_core::types::oauth::OAuthCredentialKey {
                subject_kind: engram_core::types::oauth::OAuthSubjectKind::Connector,
                subject_id: connection_id.clone(),
                provider: provider.clone(),
            };
            return match resolve_oauth_token(state, &key).await {
                Ok(token) => Some((
                    engram_core::traits::InjectHeader {
                        name: String::new(),
                        value: token.secret,
                    },
                    // A non-expiring org bundle never needs a proxy re-ask;
                    // park the refresh far out.
                    token.expires_at.unwrap_or_else(|| {
                        state.services.clock.now_utc() + chrono::Duration::days(3650)
                    }),
                )),
                Err(error) => {
                    tracing::warn!(
                        %session_id,
                        provider = %provider,
                        code = %error,
                        "connector OAuth token could not be resolved for inject"
                    );
                    None
                }
            };
        }
        // ADR 0115: a user's personal connector credential (OAuth or static
        // token). Same delivery seam as `OauthConnector`; only the subject
        // differs, stamped into the policy at compile time.
        CredentialMintSource::OauthUser {
            user_id,
            connection_id: _,
            provider,
        } => {
            let key = engram_core::types::oauth::OAuthCredentialKey {
                subject_kind: engram_core::types::oauth::OAuthSubjectKind::UserConnector,
                subject_id: user_id.clone(),
                provider: provider.clone(),
            };
            return match resolve_oauth_token(state, &key).await {
                Ok(token) => Some((
                    engram_core::traits::InjectHeader {
                        name: String::new(),
                        value: token.secret,
                    },
                    // A personal non-expiring token (PAT) re-resolves daily
                    // so a Disconnect or replacement reaches live sessions
                    // within a day — unlike org statics, this is personal
                    // credential material the user can revoke.
                    token.expires_at.unwrap_or_else(|| {
                        state.services.clock.now_utc() + chrono::Duration::hours(24)
                    }),
                )),
                Err(error) => {
                    tracing::warn!(
                        %session_id,
                        provider = %provider,
                        code = %error,
                        "user connector credential could not be resolved for inject"
                    );
                    None
                }
            };
        }
        CredentialMintSource::Federated { connection_id, .. } => {
            let (token, expires_at) = mint_remote_connection_credential(
                state,
                session_id,
                connection_id,
                engram_core::types::integration::CredentialPurpose::api(),
            )
            .await?;
            return Some((
                engram_core::traits::InjectHeader {
                    name: String::new(),
                    value: token,
                },
                expires_at,
            ));
        }
    };
    // The orchestrator mints a `Connection` entry of a provider with no local
    // engine. The entry holds no header template, so the header is rendered
    // here.
    if !state.integrations.has_local_provider(provider) {
        return mint_remote_connection_inject_header(state, session_id, connection_id).await;
    }
    let engine = state
        .integrations
        .resolve(provider, &state.services.secrets)
        .await?;
    // Scope the mint to this provider's caps; owner from a cap's `@owner/repo`.
    let scoped: Vec<engram_core::types::Capability> = caps
        .iter()
        .filter(|c| c.provider == *provider)
        .cloned()
        .collect();
    let owner = scoped
        .iter()
        .find_map(|c| c.resource.as_deref())
        .map(|r| r.split('/').next().unwrap_or(r).to_string());
    let hint = engram_core::traits::CredentialHint {
        // API injection: the integration's served-host check (e.g. github.com, NOT
        // api.github.com) skips on None — see the ADR 0056 amendment + #404.
        served_host: None,
        owner,
    };
    let cred = match engine.mint_credential(&scoped, &hint).await {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(provider, error = %e, "mint inject: minting failed; skipping injection");
            return None;
        }
    };
    let expires_at = cred.expires_at();
    match engine.inject_header(&cred) {
        Some(h) => Some((h, expires_at)),
        None => {
            tracing::warn!(
                provider,
                "mint inject: credential is not header-injectable (e.g. SigV4); skipping"
            );
            None
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionBrokerRequest<'a> {
    session_id: String,
    connection_id: &'a str,
    purpose: engram_core::types::integration::CredentialPurpose,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionBrokerResponse {
    kind: String,
    token: String,
    expires_at: String,
}

/// How long a mint may take before the caller gives up.
///
/// A re-mint is awaited inside the per-entry single-flight guard, so every
/// other guest request for that credential waits behind it. Without a timeout a
/// hung orchestrator stalls them all until the TCP connection dies. Well above
/// a real mint (one STS exchange plus one IAM call).
const CONNECTION_BROKER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The shared HTTP client for credential minting.
///
/// One client, built once. `reqwest::Client` owns a connection pool, so a fresh
/// one per mint threw the pool away and paid a new TCP + TLS handshake on every
/// call — while holding the single-flight guard.
fn connection_broker_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        engram_tls::client_builder()
            .timeout(CONNECTION_BROKER_TIMEOUT)
            .build()
            .expect("the connection broker client builds from static settings")
    })
}

/// Ask the orchestrator's generic connection broker for a short-lived
/// credential. Provider-specific exchange stays behind that broker. The
/// credential travels only between host-side processes.
async fn mint_remote_connection_inject_header(
    state: &SharedState,
    session_id: SessionId,
    connection_id: &str,
) -> Option<(
    engram_core::traits::InjectHeader,
    chrono::DateTime<chrono::Utc>,
)> {
    let (token, expires_at) = mint_remote_connection_credential(
        state,
        session_id,
        connection_id,
        engram_core::types::integration::CredentialPurpose::api(),
    )
    .await?;
    Some((
        engram_core::traits::InjectHeader {
            name: "Authorization".into(),
            value: format!("Bearer {token}"),
        },
        expires_at,
    ))
}

/// Mint one raw connection credential for a fixed host-only use.
pub(crate) async fn mint_remote_connection_credential(
    state: &SharedState,
    session_id: SessionId,
    connection_id: &str,
    purpose: engram_core::types::integration::CredentialPurpose,
) -> Option<(String, chrono::DateTime<chrono::Utc>)> {
    let Some(broker) = state.integrations.remote() else {
        tracing::warn!(
            "connection credential mint requested but the orchestrator broker is not configured \
             (ENGRAM_ORCHESTRATOR_INTERNAL_URL, ENGRAM_CONNECTION_BROKER_BEARER)"
        );
        return None;
    };
    let response = match connection_broker_client()
        .post(broker.mint_url())
        .bearer_auth(broker.bearer())
        .json(&ConnectionBrokerRequest {
            session_id: session_id.to_string(),
            connection_id,
            purpose,
        })
        .send()
        .await
    {
        Ok(response) if response.status().is_success() => response,
        Ok(response) => {
            tracing::warn!(
                %session_id,
                connection_id,
                status = %response.status(),
                "connection credential broker rejected mint request"
            );
            return None;
        }
        Err(error) => {
            tracing::warn!(
                %session_id,
                connection_id,
                %error,
                "connection credential broker request failed"
            );
            return None;
        }
    };
    let payload = match response.json::<ConnectionBrokerResponse>().await {
        Ok(payload) => payload,
        Err(error) => {
            tracing::warn!(%session_id, %error, "connection credential broker returned an invalid response");
            return None;
        }
    };
    let expires_at = match payload.expires_at.parse::<chrono::DateTime<chrono::Utc>>() {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!(%session_id, %error, "connection credential broker returned an invalid expiry");
            return None;
        }
    };
    match payload.kind.as_str() {
        "bearer" => Some((payload.token, expires_at)),
        kind => {
            tracing::warn!(%session_id, kind, "connection broker returned an unsupported credential kind");
            None
        }
    }
}

/// Refresh an inject credential with the session's bound capabilities.
/// Metadata errors stop the refresh before any credential is minted.
pub(crate) async fn refresh_inject_header(
    state: &SharedState,
    session_id: SessionId,
    source: &CredentialMintSource,
) -> Result<
    Option<(
        engram_core::traits::InjectHeader,
        chrono::DateTime<chrono::Utc>,
    )>,
    ApiError,
> {
    let caps = state
        .services
        .meta
        .get_session_capabilities(session_id)
        .await?;
    Ok(mint_inject_header(state, session_id, source, &caps).await)
}

#[cfg(test)]
mod credential_tests {
    use super::*;
    use crate::session_boot::resolve_inject_entries;
    use engram_core::types::integration::{IntegrationInject, IntegrationPolicy};
    use std::sync::Arc;

    #[tokio::test]
    async fn capability_read_failure_stops_boot_and_refresh_mints() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = crate::test_support::sim_state(meta.clone(), clock);
        let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github(
            "test-token",
        ));
        Arc::get_mut(&mut state).unwrap().integrations =
            crate::integrations::IntegrationBroker::with(forge.clone());
        let source = CredentialMintSource::Connection {
            connection_id: "test-connection".into(),
            provider: "github".into(),
        };
        let policy = IntegrationPolicy {
            injects: vec![IntegrationInject {
                hosts: vec!["api.github.com".into()],
                header_name: "Authorization".into(),
                header_template: "Bearer {}".into(),
                secret_ref: String::new(),
                mint_source: Some(source.clone()),
                methods: vec![],
                path_globs: vec![],
                graphql_operation: String::new(),
                graphql_field: String::new(),
            }],
            ..Default::default()
        };
        let session = SessionId::from(uuid::Uuid::from_u128(1));
        meta.set_outage(true);
        assert!(matches!(
            resolve_inject_entries(&state, session, Some(&policy), "test/image:v1").await,
            Err(ApiError::Internal(_))
        ));
        assert!(matches!(
            refresh_inject_header(&state, session, &source).await,
            Err(ApiError::Internal(_))
        ));
        assert!(forge.recorded_mint_caps().is_empty());
        meta.set_outage(false);
        resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        refresh_inject_header(&state, session, &source)
            .await
            .unwrap();
        assert_eq!(forge.recorded_mint_caps(), vec![vec![], vec![]]);
    }

    use crate::test_support::{FakeConnectionBroker, FAKE_BROKER_BEARER, FAKE_BROKER_EXPIRY};

    const SESSION: u128 = 7;

    fn state_with(integrations: crate::integrations::IntegrationBroker) -> SharedState {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = crate::test_support::sim_state(meta, clock);
        Arc::get_mut(&mut state).unwrap().integrations = integrations;
        state
    }

    fn policy_with(
        source: &CredentialMintSource,
        header_name: &str,
        header_template: &str,
    ) -> IntegrationPolicy {
        IntegrationPolicy {
            injects: vec![IntegrationInject {
                hosts: vec!["api.example.com".into()],
                header_name: header_name.into(),
                header_template: header_template.into(),
                secret_ref: String::new(),
                mint_source: Some(source.clone()),
                methods: vec![],
                path_globs: vec![],
                graphql_operation: String::new(),
                graphql_field: String::new(),
            }],
            ..Default::default()
        }
    }

    fn api_mint_request(connection_id: &str) -> crate::test_support::FakeBrokerRequest {
        crate::test_support::FakeBrokerRequest {
            authorization: format!("Bearer {FAKE_BROKER_BEARER}"),
            body: serde_json::json!({
                "sessionId": SessionId::from(uuid::Uuid::from_u128(SESSION)).to_string(),
                "connectionId": connection_id,
                "purpose": "api",
            }),
        }
    }

    #[tokio::test]
    async fn federated_source_gets_the_raw_token_and_keeps_the_policy_header() {
        let broker = FakeConnectionBroker::start().await;
        let state = state_with(broker.integrations());
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        let source = CredentialMintSource::Federated {
            connection_id: "conn-entra".into(),
            provider: "entra_graph".into(),
        };
        let policy = policy_with(&source, "X-Api-Token", "Token {}");

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].secret, "tok-1");
        assert_eq!(entries[0].header_name, "X-Api-Token");
        assert_eq!(entries[0].header_template, "Token {}");
        assert_eq!(entries[0].mint_source, Some(source.clone()));
        assert_eq!(
            entries[0].expires_at,
            Some(
                FAKE_BROKER_EXPIRY
                    .parse::<chrono::DateTime<chrono::Utc>>()
                    .unwrap()
            )
        );

        // A refresh supplies a new raw token; the proxy keeps the template.
        let (header, expires_at) = refresh_inject_header(&state, session, &source)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(header.name, "");
        assert_eq!(header.value, "tok-2");
        assert_eq!(
            expires_at,
            FAKE_BROKER_EXPIRY
                .parse::<chrono::DateTime<chrono::Utc>>()
                .unwrap()
        );

        assert_eq!(
            broker.requests(),
            vec![
                api_mint_request("conn-entra"),
                api_mint_request("conn-entra")
            ]
        );
    }

    /// A `Connection` entry for a provider the orchestrator mints has no
    /// template, so boot and refresh both give the rendered header.
    #[tokio::test]
    async fn connection_source_without_a_local_engine_gets_a_rendered_bearer_header() {
        let broker = FakeConnectionBroker::start().await;
        let state = state_with(broker.integrations());
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        let source = CredentialMintSource::Connection {
            connection_id: "conn-gcp".into(),
            provider: "gcp".into(),
        };
        let policy = policy_with(&source, "", "");

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].secret, "Bearer tok-1");
        assert_eq!(entries[0].header_name, "Authorization");
        assert_eq!(entries[0].header_template, "{}");

        let (header, _) = refresh_inject_header(&state, session, &source)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(header.name, "Authorization");
        assert_eq!(header.value, "Bearer tok-2");

        assert_eq!(
            broker.requests(),
            vec![api_mint_request("conn-gcp"), api_mint_request("conn-gcp")]
        );
    }

    #[tokio::test]
    async fn a_provider_with_a_mint_kind_never_reaches_the_orchestrator_broker() {
        let broker = FakeConnectionBroker::start().await;
        // `github` has a mint kind and no configured secret.
        let state = state_with(broker.integrations());
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        let source = CredentialMintSource::Connection {
            connection_id: "conn-github".into(),
            provider: "github".into(),
        };
        let policy = policy_with(&source, "", "");

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert!(entries.is_empty());
        assert!(refresh_inject_header(&state, session, &source)
            .await
            .unwrap()
            .is_none());
        assert!(broker.requests().is_empty());
    }

    #[tokio::test]
    async fn a_remote_mint_without_a_configured_broker_gives_no_entry() {
        let state = state_with(crate::integrations::IntegrationBroker::new());
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        for source in [
            CredentialMintSource::Federated {
                connection_id: "conn-entra".into(),
                provider: "entra_graph".into(),
            },
            CredentialMintSource::Connection {
                connection_id: "conn-gcp".into(),
                provider: "gcp".into(),
            },
        ] {
            let policy = policy_with(&source, "Authorization", "Bearer {}");
            // No entry means the upstream host stays unreachable.
            assert!(
                resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
                    .await
                    .unwrap()
                    .is_empty()
            );
            assert!(refresh_inject_header(&state, session, &source)
                .await
                .unwrap()
                .is_none());
        }
    }
}
