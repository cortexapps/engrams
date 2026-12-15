//! Provider-backed credentials and their refresh policy.
pub mod integration_ops;
pub mod integrations;
pub mod oauth;
pub mod oauth_client_credentials;
pub(crate) mod oauth_consent;
pub(crate) mod oauth_metadata;
pub mod oauth_redirect;
pub mod oauth_refresh;
pub mod oauth_service_account;
pub mod org_secrets;
use crate::{egress::injections::ResolvedHeader, error::ApiError, state::SharedState};
use engram_core::types::integration::{CredentialMintSource, CredentialPurpose};
use engram_core::SessionId;

pub struct CredentialProviders {
    pub integrations: crate::integrations::IntegrationBroker,
    pub oauth: std::sync::Arc<crate::oauth::OAuthManager>,
}

impl CredentialProviders {
    pub(crate) fn new(services: &crate::Services) -> Self {
        Self {
            integrations: crate::integrations::IntegrationBroker::new(),
            oauth: crate::oauth::OAuthManager::new(
                services.meta.clone(),
                services.kek.clone(),
                services.clock.clone(),
                services.entropy.clone(),
                services.secrets.clone(),
            ),
        }
    }

    pub(crate) fn start_workers(&self, shutdown: tokio::sync::watch::Receiver<bool>) {
        oauth::spawn_cleanup(self.oauth.clone(), shutdown.clone());
        oauth_refresh::spawn_connector_refresh(
            self.oauth.clone(),
            self.integrations.remote().cloned(),
            shutdown,
        );
    }
}

/// The git host twin of each forge API credential in the session's policy:
/// one entry per distinct credential source on a forge's API host, on the
/// forge's git host, with the same source rendered as git's Basic form. It
/// matches every request to the git host; the forge decides what the
/// credential may do. A twin is derived only when the stored network policy
/// already reaches the git host, because the entry makes its host reachable,
/// and only when no other entry sets `Authorization` on every request there.
pub(crate) fn git_twins(
    integrations: &crate::integrations::IntegrationBroker,
    policy: Option<&engram_core::types::IntegrationPolicy>,
) -> Vec<engram_core::types::IntegrationInject> {
    let Some(policy) = policy else {
        return Vec::new();
    };
    let reaches = |host: &str| {
        matches!(
            policy.network.default,
            engram_core::types::image::NetworkDefault::Allow
        ) || engram_egress_proxy::HostList::from_manifest(
            &policy.network.allow_hosts,
            &policy.network.allow_host_patterns,
        )
        .is_ok_and(|allowed| allowed.matches(host))
    };
    let mut twins: Vec<engram_core::types::IntegrationInject> = Vec::new();
    for inj in &policy.injects {
        // A session value is a whole header value, with no token to render.
        if inj.mint_source.is_none() && inj.secret_ref.trim().is_empty() {
            continue;
        }
        let Some(git) = inj.hosts.iter().find_map(|h| integrations.git_host(h)) else {
            continue;
        };
        let twin = engram_core::types::IntegrationInject {
            mcp_tool: String::new(),
            hosts: vec![git.host.to_string()],
            header_name: "Authorization".into(),
            header_template: engram_core::types::header_template::basic_template(git.basic_user),
            secret_ref: inj.secret_ref.clone(),
            mint_source: inj.mint_source.clone(),
            session_value: None,
            methods: Vec::new(),
            path_globs: Vec::new(),
            graphql_operation: String::new(),
            graphql_field: String::new(),
        };
        // An entry that sets the header on every request to the git host (a
        // stored one, or an earlier twin) leaves the twin nothing to do. Where
        // a stored entry covers only some requests, the proxy lets it win on
        // those and sends the twin on the rest.
        let taken = policy
            .injects
            .iter()
            .chain(&twins)
            .filter(|other| covers_every_request(other))
            .any(|other| crate::session_credentials::sets_same_header(&twin, other));
        if reaches(git.host) && !taken {
            twins.push(twin);
        }
    }
    twins
}

/// An entry with no method, path or GraphQL rule matches every request to its
/// hosts.
fn covers_every_request(entry: &engram_core::types::IntegrationInject) -> bool {
    entry.methods.is_empty()
        && entry.path_globs.is_empty()
        && entry.graphql_operation.is_empty()
        && entry.graphql_field.is_empty()
}

/// Whether the session's stored policy holds `source` for `purpose`: a git
/// purpose needs a git host twin with that source, any other purpose an
/// inject entry or a tunnel with it. A host can ask only for credentials its
/// session's policy names.
pub(crate) fn policy_holds_source(
    integrations: &crate::integrations::IntegrationBroker,
    policy: Option<&engram_core::types::IntegrationPolicy>,
    source: &CredentialMintSource,
    purpose: &CredentialPurpose,
) -> bool {
    let Some(stored) = policy else {
        return false;
    };
    if *purpose == CredentialPurpose::git() {
        return git_twins(integrations, policy)
            .iter()
            .any(|twin| twin.mint_source.as_ref() == Some(source));
    }
    stored
        .all_injects()
        .filter_map(|inj| inj.mint_source.as_ref())
        .chain(stored.tunnels.iter().filter_map(|t| t.mint_source.as_ref()))
        .any(|held| held == source)
}

/// A minted credential: the header (or the raw token, with an empty name) and
/// when the proxy mints it again.
pub(crate) type MintedHeader = (
    engram_core::traits::InjectHeader,
    chrono::DateTime<chrono::Utc>,
);

/// The reason a broker mint failed; the broker client logs the details.
const BROKER_MINT_FAILED: &str = "the connection broker could not mint the credential";

/// Mint the credential of one inject entry. A local engine mints a credential
/// scoped to the session's caps. For the API purpose it renders the credential
/// into a header (`Integration::inject_header`, e.g. github → `Bearer`); for
/// the git purpose it gives the raw Basic password, which the entry's template
/// renders. The orchestrator mints every other source; the OAuth and
/// `Federated` sources give the raw token with an empty header name. The
/// credential never enters the guest. The `expires_at` lets the egress proxy
/// mint again before the token goes stale. The error says why the provider
/// isn't resolvable, minting failed, or the credential isn't
/// header-injectable (e.g. AWS SigV4).
pub(crate) async fn mint_inject_header(
    state: &SharedState,
    session_id: SessionId,
    source: &CredentialMintSource,
    purpose: &CredentialPurpose,
    caps: &[engram_core::types::Capability],
) -> Result<MintedHeader, String> {
    let git = *purpose == CredentialPurpose::git();
    let (connection_id, provider) = match source {
        CredentialMintSource::Connection {
            connection_id,
            provider,
        } => (connection_id, provider),
        CredentialMintSource::OauthBinding {
            revision,
            provider,
            endpoint,
        } => {
            if *purpose != CredentialPurpose::api() {
                return Err("Invalid OAuth purpose".into());
            }
            let lease = state.services.clock.now_utc() + chrono::Duration::minutes(5);
            let oauth = &state.providers.oauth;
            let token = oauth
                .bound_token(
                    state.providers.integrations.remote(),
                    provider,
                    revision,
                    endpoint,
                )
                .await
                .map_err(|_| "MCP authorization unavailable".to_string())?;
            let now = state.services.clock.now_utc();

            let until = token.expires_at.map_or(lease, |expires| expires.min(lease));
            if until <= now {
                return Err("MCP authorization expired".into());
            }
            return Ok((
                engram_core::traits::InjectHeader {
                    name: String::new(),
                    value: token.secret,
                },
                until,
            ));
        }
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
            return match state.providers.oauth.resolve_connector_token(&key).await {
                Ok(token) => Ok((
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
                        code = error.code(),
                        "connector OAuth token could not be resolved for inject"
                    );
                    Err(format!(
                        "the connector OAuth token could not be resolved ({})",
                        error.code()
                    ))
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
            return match state.providers.oauth.resolve_connector_token(&key).await {
                Ok(token) => Ok((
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
                        code = error.code(),
                        "user connector credential could not be resolved for inject"
                    );
                    Err(format!(
                        "the user's connector credential could not be resolved ({})",
                        error.code()
                    ))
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
            .await
            .ok_or(BROKER_MINT_FAILED)?;
            return Ok((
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
    if !state.providers.integrations.has_local_provider(provider) {
        if git {
            let (token, expires_at) = mint_remote_connection_credential(
                state,
                session_id,
                connection_id,
                CredentialPurpose::api(),
            )
            .await
            .ok_or(BROKER_MINT_FAILED)?;
            return Ok((
                engram_core::traits::InjectHeader {
                    name: String::new(),
                    value: token,
                },
                expires_at,
            ));
        }
        return mint_remote_connection_inject_header(state, session_id, connection_id)
            .await
            .ok_or_else(|| BROKER_MINT_FAILED.to_string());
    }
    let engine = state
        .providers
        .integrations
        .resolve(provider, &state.services.secrets)
        .await
        .ok_or_else(|| format!("the {provider} credentials are not configured"))?;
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
    let hint = engram_core::traits::CredentialHint { owner };
    let cred = match engine.mint_credential(&scoped, &hint).await {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(provider, error = %e, "mint inject: minting failed; skipping injection");
            return Err(format!("minting failed: {e}"));
        }
    };
    let expires_at = cred.expires_at();
    if git {
        let raw = match cred {
            engram_core::traits::ScopedCredential::Basic { password, .. } => password,
            engram_core::traits::ScopedCredential::Bearer { token, .. } => token,
            engram_core::traits::ScopedCredential::AwsSts { .. } => {
                tracing::warn!(
                    provider,
                    "mint inject: credential has no raw token; skipping"
                );
                return Err("the credential has no raw token".into());
            }
        };
        return Ok((
            engram_core::traits::InjectHeader {
                name: String::new(),
                value: raw,
            },
            expires_at,
        ));
    }
    match engine.inject_header(&cred) {
        Some(h) => Ok((h, expires_at)),
        None => {
            tracing::warn!(
                provider,
                "mint inject: credential is not header-injectable (e.g. SigV4); skipping"
            );
            Err("the credential is not header-injectable".into())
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

/// The shared client reuses connections across credential mints.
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
    let Some(broker) = state.providers.integrations.remote() else {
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
    purpose: &CredentialPurpose,
) -> Result<Result<MintedHeader, String>, ApiError> {
    let caps = state
        .services
        .meta
        .get_session_capabilities(session_id)
        .await?;
    Ok(mint_inject_header(state, session_id, source, purpose, &caps).await)
}

pub(crate) async fn prepare_injections<'a>(
    state: &'a SharedState,
    session_id: SessionId,
    policy: Option<&engram_core::types::IntegrationPolicy>,
) -> Result<(Vec<engram_core::types::IntegrationInject>, MintBatch<'a>), ApiError> {
    let needs_mint = policy.is_some_and(|p| p.all_injects().any(|i| i.mint_source.is_some()));
    let batch = MintBatch::new(state, session_id, needs_mint).await?;
    let derived = git_twins(&state.providers.integrations, policy);
    Ok((derived, batch))
}

/// Cache successful and failed API mints for one policy resolution.
pub(crate) struct MintBatch<'a> {
    state: &'a SharedState,
    session_id: SessionId,
    caps: Vec<engram_core::types::Capability>,
    minted: Vec<(&'a CredentialMintSource, Option<MintedHeader>)>,
}
impl<'a> MintBatch<'a> {
    async fn new(
        state: &'a SharedState,
        session_id: SessionId,
        needs_mint: bool,
    ) -> Result<Self, ApiError> {
        // ADR 0056 amendment: mint entries scope their token to the session's bound
        // capabilities. Fetch them once, only when a mint entry is actually present.
        let caps = if needs_mint {
            state
                .services
                .meta
                .get_session_capabilities(session_id)
                .await?
        } else {
            Vec::new()
        };
        Ok(Self {
            state,
            session_id,
            caps,
            minted: Vec::new(),
        })
    }
    pub(crate) async fn resolve(
        &mut self,
        inj: &engram_core::types::IntegrationInject,
        mint_source: &'a CredentialMintSource,
        purpose: &CredentialPurpose,
    ) -> Option<ResolvedHeader> {
        let state = self.state;
        let session_id = self.session_id;
        // Minted: the GATING is policy-owned (this entry's hosts/methods/paths).
        // The scoped credential never enters the guest.
        let (header, expires_at) = if *purpose == CredentialPurpose::git() {
            // A git entry starts with no credential and already stale: the
            // proxy mints on first use, so boot and resume make no mint
            // call, and until a mint succeeds the proxy refuses the
            // entry's requests instead of sending them unauthenticated.
            (
                engram_core::traits::InjectHeader {
                    name: String::new(),
                    value: String::new(),
                },
                state.services.clock.now_utc(),
            )
        } else {
            let result = match self
                .minted
                .iter()
                .find(|(source, _)| *source == mint_source)
            {
                Some((_, result)) => result.clone(),
                None => {
                    let result =
                        mint_inject_header(state, session_id, mint_source, purpose, &self.caps)
                            .await
                            .ok();
                    self.minted.push((mint_source, result.clone()));
                    result
                }
            };
            // The mint already logged the failure. Other entries can still succeed.
            result?
        };
        // An API-purpose `Connection` mint returns the provider's rendered
        // header (the template collapses to "{}"). Every other mint returns
        // the RAW token: the entry's own header name and template render
        // around it, and a refresh only has to supply a new raw token.
        let (header_name, header_template) = match mint_source {
            CredentialMintSource::Connection { .. } if *purpose == CredentialPurpose::api() => {
                (header.name, "{}".to_string())
            }
            CredentialMintSource::Connection { .. }
            | CredentialMintSource::OauthConnector { .. }
            | CredentialMintSource::OauthBinding { .. }
            | CredentialMintSource::OauthUser { .. }
            | CredentialMintSource::Federated { .. } => {
                (inj.header_name.clone(), inj.header_template.clone())
            }
        };
        Some(ResolvedHeader {
            value: header.value,
            name: header_name,
            template: header_template,
            refresh: Some((mint_source.clone(), expires_at)),
        })
    }
}
