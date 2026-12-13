//! Resolve session credentials independently of restoration, then bind the guest address.
mod policy_secrets;

#[cfg(feature = "integrations")]
pub(crate) use crate::providers::queued_policy;
#[cfg(not(feature = "integrations"))]
pub(crate) use load_session_policy as queued_policy;
/// Load the persisted session policy. Lookup and parse errors block resume.
pub(crate) async fn load_session_policy(
    state: &SharedState,
    session_id: SessionId,
) -> Result<Option<engram_core::types::IntegrationPolicy>, ApiError> {
    match state
        .services
        .meta
        .get_session_integration_policy(session_id)
        .await?
    {
        Some(json) => engram_core::types::IntegrationPolicy::parse(&json)
            .map_err(|e| ApiError::Internal(format!("session policy: {e}"))),
        None => Ok(None),
    }
}

use crate::{error::ApiError, state::SharedState};
use engram_core::types::{
    egress::{
        AppEndpoint, EgressInjectEntry, EgressObserveEntry, EgressSecretEntry, SessionEgressPolicy,
    },
    image::{NetworkPolicy, SecretMode},
    integration::{
        CredentialMintSource, CredentialPurpose, GuestService, IntegrationPolicy, SessionTunnel,
    },
};
#[cfg(feature = "harness")]
use engram_core::{traits::SecretContext, types::session::split_image_ref};
use engram_core::{HostId, SandboxId, SessionId};
pub(crate) use policy_secrets::{resolve_explicit_secret_ref, resolve_policy_secrets};
#[cfg(test)]
use std::collections::HashMap;

/// A resume without a guest IP uses an unregistered policy.
#[cfg(feature = "harness")]
pub(crate) fn placeholder_egress_policy(
    session_id: SessionId,
    sandbox_id: SandboxId,
) -> engram_core::types::egress::SessionEgressPolicy {
    ResolvedEgressPolicy::new(None, vec![], vec![], vec![]).bind(
        session_id,
        sandbox_id,
        std::net::Ipv4Addr::UNSPECIFIED,
    )
}

pub(crate) struct EgressPlan {
    pub image: String,
    pub policy: Option<IntegrationPolicy>,
    pub secrets: Vec<EgressSecretEntry>,
    pub apps: Vec<AppEndpoint>,
}

impl EgressPlan {
    pub async fn resolve(
        self,
        state: &SharedState,
        id: SessionId,
    ) -> Result<ResolvedEgressPolicy, ApiError> {
        let injects = resolve_inject_entries(state, id, self.policy.as_ref(), &self.image).await?;
        Ok(ResolvedEgressPolicy::new(
            self.policy,
            self.secrets,
            injects,
            self.apps,
        ))
    }
}

pub(crate) struct ResolvedEgressPolicy {
    network: NetworkPolicy,
    secrets: Vec<EgressSecretEntry>,
    injects: Vec<EgressInjectEntry>,
    observes: Vec<EgressObserveEntry>,
    guest_services: Vec<GuestService>,
    tunnels: Vec<SessionTunnel>,
    apps: Vec<AppEndpoint>,
}

impl ResolvedEgressPolicy {
    fn new(
        policy: Option<IntegrationPolicy>,
        secrets: Vec<EgressSecretEntry>,
        injects: Vec<EgressInjectEntry>,
        apps: Vec<AppEndpoint>,
    ) -> Self {
        let observes = build_observe_entries(policy.as_ref());
        let policy = policy.unwrap_or_default();
        Self {
            network: policy.network,
            secrets,
            injects,
            observes,
            guest_services: policy.guest_services,
            tunnels: policy.tunnels,
            apps,
        }
    }

    pub fn bind_create(
        mut self,
        session_id: SessionId,
        sandbox_id: SandboxId,
        host_id: HostId,
        guest_ip: Option<std::net::Ipv4Addr>,
    ) -> Result<SessionEgressPolicy, ApiError> {
        if let Some(ip) = guest_ip {
            return Ok(self.bind(session_id, sandbox_id, ip));
        }
        #[cfg(not(feature = "integrations"))]
        if !self.injects.is_empty() {
            return Err(ApiError::Unavailable(
                "guest IP unavailable for header injection".into(),
            ));
        }
        // Backends without a guest address retain only the allowlist and guest services.
        tracing::warn!(%session_id, %sandbox_id, %host_id,
            dropped_secrets = self.secrets.len(), dropped_injects = self.injects.len(),
            "no guest IP for this sandbox; registering a DEGRADED egress policy (unspecified IP, no secrets, no injects) — the proxy will reject all guest traffic as UnknownGuest and brokered credentials will not substitute");
        self.secrets.clear();
        self.injects.clear();
        self.observes.clear();
        self.tunnels.clear();
        self.apps.clear();
        Ok(self.bind(session_id, sandbox_id, std::net::Ipv4Addr::UNSPECIFIED))
    }

    fn bind(
        self,
        session_id: SessionId,
        sandbox_id: SandboxId,
        guest_ip: std::net::Ipv4Addr,
    ) -> SessionEgressPolicy {
        SessionEgressPolicy {
            session_id,
            sandbox_id,
            guest_ip,
            network_allow_hosts: self.network.allow_hosts,
            network_allow_host_patterns: self.network.allow_host_patterns,
            allow_all: false,
            secrets: self.secrets,
            injects: self.injects,
            observes: self.observes,
            guest_services: self.guest_services,
            tunnels: self.tunnels,
            apps: self.apps,
            secret_mode: SecretMode::Broker,
        }
    }
}

#[cfg(feature = "harness")]
pub(crate) async fn build_resume_egress_policy(
    state: &SharedState,
    session_id: SessionId,
    sandbox_id: engram_core::SandboxId,
    image: &str,
) -> Result<Option<engram_core::types::egress::SessionEgressPolicy>, ApiError> {
    let Some(guest_ip) = state.services.host.guest_ip(sandbox_id).await else {
        return Ok(None);
    };
    // ADR 0057: re-read the persisted session policy once → network + secrets +
    // injects (resolved host-side) + observes (pure), so a resumed session
    // re-derives its whole egress policy on the new host (same as create).
    let policy = crate::egress::load_session_policy(state, session_id).await?;
    let (repo, tag) = split_image_ref(image);
    let secret_ctx = SecretContext {
        repo,
        image_tag: tag,
    };
    let (_policy_env, egress_secrets) =
        resolve_policy_secrets(state, policy.as_ref(), &secret_ctx, session_id).await?;
    let injects = resolve_inject_entries(state, session_id, policy.as_ref(), image).await?;
    // The guest already knows the hostnames persisted on first activation.
    let apps = state
        .services
        .meta
        .get_session_runtime_spec(session_id)
        .await?
        .map(|rs| rs.apps)
        .unwrap_or_default();
    Ok(Some(
        ResolvedEgressPolicy::new(policy, egress_secrets, injects, apps)
            .bind(session_id, sandbox_id, guest_ip),
    ))
}

/// ADR 0080 (wire v13): the capture flavor of egress assembly — build the
/// `SessionEgressPolicy` a `[warm]` hook runs under from the image
/// config's `warm.network`, or `None` when the image grants no egress (→
/// the capture stays egress-less; the default for every non-opted-in
/// image). One builder for sessions and captures alike: the host's own
/// `capture_egress_policy` (which duplicated this posture mapping from
/// `WarmConfig.network`) is retired.
///
/// `default = "allow"` → allow-all (dev posture: no agent runs at
/// capture, so the in-session threat model doesn't apply); `default =
/// "deny"` + non-empty lists → a scoped allowlist; `deny` with no hosts →
/// `None`. `SecretMode::Literal` = SNI-filter only (no MITM): the warm
/// hook talks to the real upstreams over unbroken TLS; no secrets /
/// injects / observes — those are session policy, never capture policy.
///
/// The sandbox-dependent identity half is left as placeholders: the
/// capture VM is created INSIDE the host's `build_base_snapshot`, so the
/// host stamps `sandbox_id` + `guest_ip` at registration.
///
/// ADR 0084 P1b: `session_id` is now the CALLER's to supply (was
/// `SessionId::new()` — a fresh random id every call). Capture is a
/// durable job that can be reassigned/retried under the SAME `job_id`;
/// the claim endpoint calls this with [`synthetic_capture_session_id`]
/// so every claim of the same job registers (and tears down) under the
/// identical host-registry key instead of leaking one egress entry per
/// attempt.
pub(crate) fn assemble_capture_egress_policy(
    network: &engram_core::types::image::NetworkPolicy,
    session_id: SessionId,
) -> Option<engram_core::types::egress::SessionEgressPolicy> {
    let allow_all = matches!(
        network.default,
        engram_core::types::image::NetworkDefault::Allow
    );
    // A deny-default policy that lists no hosts grants nothing — there's
    // no egress to register, so leave the capture egress-less.
    if !allow_all && network.allow_hosts.is_empty() && network.allow_host_patterns.is_empty() {
        return None;
    }
    Some(engram_core::types::egress::SessionEgressPolicy {
        session_id,
        // Stamped by the host at registration (the capture VM doesn't
        // exist yet when this is assembled).
        sandbox_id: SandboxId(uuid::Uuid::nil()),
        guest_ip: std::net::Ipv4Addr::UNSPECIFIED,
        network_allow_hosts: network.allow_hosts.clone(),
        network_allow_host_patterns: network.allow_host_patterns.clone(),
        allow_all,
        secrets: Vec::new(),
        injects: Vec::new(),
        observes: Vec::new(),
        guest_services: Vec::new(),
        tunnels: Vec::new(),
        // A capture VM hosts no session apps.
        apps: Vec::new(),
        secret_mode: engram_core::types::image::SecretMode::Literal,
    })
}

/// ADR 0084 P1b: deterministic synthetic `SessionId` for a capture job's
/// egress registration, stable across every claim of the same `job_id`
/// (a stage-deadline reassign bumps `epoch` but keeps `job_id` fixed, and
/// a retried claim of the SAME epoch — e.g. the host retrying a failed
/// HTTP round trip — must key identically too). Derived via truncated
/// SHA-256 of the job id (same recipe as [`HostId::from_node_name`]), not
/// an RFC-4122 v5 UUID — this crate has no v5 dependency and `SessionId`
/// is opaque, so any stable derivation is equally valid.
pub(crate) fn synthetic_capture_session_id(job_id: engram_core::types::CaptureJobId) -> SessionId {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("engram-capture-session:{job_id}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    SessionId(uuid::Uuid::from_bytes(bytes))
}

/// ADR 0056 (Phase 4): translate an integration policy's response-observation
/// specs into host-side egress entries. Unlike injections these carry no
/// secret (the asset map operates on the response), so this is a pure copy —
/// no `SecretStore` lookup, hence sync.
fn build_observe_entries(
    integration_policy: Option<&engram_core::types::IntegrationPolicy>,
) -> Vec<engram_core::types::egress::EgressObserveEntry> {
    let Some(policy) = integration_policy else {
        return Vec::new();
    };
    policy
        .observes
        .iter()
        .map(|o| engram_core::types::egress::EgressObserveEntry {
            allow_hosts: o.hosts.clone(),
            allow_host_patterns: Vec::new(),
            methods: o.methods.clone(),
            path_globs: o.path_globs.clone(),
            provider: o.provider.clone(),
            asset_kind: o.asset_kind.clone(),
            surface: o.surface.clone(),
            success_status_class: o.success_status_class.clone(),
            // ADR 0059: GraphQL observe gating/success ride straight through (no
            // secret to resolve — the asset map is pure).
            success_no_graphql_errors: o.success_no_graphql_errors,
            graphql_operation: o.graphql_operation.clone(),
            graphql_field: o.graphql_field.clone(),
            data: o.data.clone(),
            fetchable: o.fetchable.clone(),
            url_fallback: o.url_fallback.clone(),
        })
        .collect()
}

/// Resolve the host-side inject entries: the stored policy's entries, then a
/// git host twin of each forge API credential (derived on every build, never
/// stored). Capability read errors and a session value the session does not
/// hold stop the boot. Other invalid entries and unavailable credentials are
/// logged and omitted.
async fn resolve_inject_entries(
    state: &SharedState,
    session_id: SessionId,
    integration_policy: Option<&engram_core::types::IntegrationPolicy>,
    image: &str,
) -> Result<Vec<engram_core::types::egress::EgressInjectEntry>, ApiError> {
    let stored: &[engram_core::types::IntegrationInject] =
        integration_policy.map_or(&[], |p| p.injects.as_slice());
    let has_no_source = |i: &engram_core::types::IntegrationInject| {
        i.mint_source.is_none() && i.session_value.is_none() && i.secret_ref.trim().is_empty()
    };
    let structurally_invalid = stored.iter().filter(|i| has_no_source(i)).count();
    if structurally_invalid > 0 {
        tracing::warn!(
            %session_id,
            entries = structurally_invalid,
            "integration policy carries inject entries with no mint_source, \
             session_value, or secret_ref; skipping them (policy-shape defect)",
        );
    }
    // Opened only when an entry names one, so other sessions pay no KEK call.
    let session_values = if stored.iter().any(|i| i.session_value.is_some()) {
        Some(
            crate::session_credentials::load(state, session_id)
                .await?
                .ok_or_else(|| {
                    ApiError::Internal(
                        "session policy names header values the session does not hold".into(),
                    )
                })?,
        )
    } else {
        None
    };
    let (repo, image_tag) = {
        let (r, t) = engram_core::types::session::split_image_ref(image);
        (r.to_string(), t.to_string())
    };
    let ctx = engram_core::traits::SecretContext {
        repo: &repo,
        image_tag: &image_tag,
    };
    #[cfg(feature = "integrations")]
    let mut batch = crate::providers::MintBatch::new(state, session_id, stored).await?;
    #[cfg(feature = "integrations")]
    let derived = crate::providers::git_twins(&state.providers.integrations, integration_policy);
    let entries = stored.iter().map(|inj| (inj, CredentialPurpose::api()));
    #[cfg(feature = "integrations")]
    let entries = entries.chain(derived.iter().map(|inj| (inj, CredentialPurpose::git())));
    let mut out = Vec::with_capacity(stored.len());
    for (inj, purpose) in entries {
        let entry = |secret: String,
                     header_name: String,
                     header_template: String,
                     mint_source: Option<CredentialMintSource>,
                     expires_at: Option<chrono::DateTime<chrono::Utc>>| {
            engram_core::types::egress::EgressInjectEntry {
                secret,
                header_name,
                header_template,
                allow_hosts: inj.hosts.clone(),
                allow_host_patterns: Vec::new(),
                methods: inj.methods.clone(),
                path_globs: inj.path_globs.clone(),
                // ADR 0059: GraphQL gating rides through for every source.
                graphql_operation: inj.graphql_operation.clone(),
                graphql_field: inj.graphql_field.clone(),
                // WS4: a minted entry is refreshable — the proxy re-mints via
                // its InjectRefresher near `expires_at`, for `purpose`.
                mint_source,
                expires_at,
                purpose: purpose.clone(),
            }
        };
        #[cfg(not(feature = "integrations"))]
        if inj.mint_source.is_some() {
            return Err(ApiError::BadRequest(
                "credential providers are unavailable".into(),
            ));
        }
        #[cfg(feature = "integrations")]
        if let Some(mint_source) = &inj.mint_source {
            let Some(header) = batch.resolve(inj, mint_source, &purpose).await else {
                continue;
            };
            out.push(entry(
                header.value,
                header.name,
                header.template,
                Some(mint_source.clone()),
                Some(header.expires_at),
            ));
            continue;
        }
        if let Some(key) = &inj.session_value {
            // A value the API caller gave at create, from the sealed row.
            let secret = session_values
                .as_ref()
                .and_then(|values| values.get(key))
                .ok_or_else(|| {
                    ApiError::Internal(format!(
                        "session policy names header value `{key}`, which the session \
                         does not hold"
                    ))
                })?;
            out.push(entry(
                secret.to_string(),
                inj.header_name.clone(),
                inj.header_template.clone(),
                None,
                None,
            ));
        } else if !inj.secret_ref.trim().is_empty() {
            // Static secret: value from the SecretStore, header from the config.
            let secret = match resolve_explicit_secret_ref(
                state.services.secrets.as_ref(),
                &ctx,
                &inj.secret_ref,
                false,
            )
            .await
            {
                Ok(Some(v)) => v,
                Ok(None) => {
                    tracing::warn!(
                        secret_ref = %inj.secret_ref,
                        "integration inject secret_ref not resolvable; skipping injection",
                    );
                    continue;
                }
                Err(e) => {
                    tracing::warn!(
                        secret_ref = %inj.secret_ref, error = %e,
                        "integration inject secret_ref resolution failed; skipping injection",
                    );
                    continue;
                }
            };
            out.push(entry(
                secret,
                inj.header_name.clone(),
                inj.header_template.clone(),
                None,
                None,
            ));
        }
        // Otherwise structurally invalid: aggregated warn above; never a store
        // call (an empty ref can resolve to nothing).
    }
    Ok(out)
}

#[cfg(test)]
mod capture_egress_tests {
    use engram_core::types::image::{NetworkDefault, NetworkPolicy, SecretMode};

    use super::assemble_capture_egress_policy;

    /// Ported from the host's retired `capture_egress_policy` (ADR 0080
    /// moved the posture decision coordinator-side): a deny-default
    /// policy that lists no hosts grants nothing, so the capture stays
    /// egress-less (the default for every non-opted-in image — "no
    /// [warm.network]" never reaches this builder at all).
    #[test]
    fn capture_egress_none_when_no_egress_granted() {
        assert!(
            assemble_capture_egress_policy(
                &NetworkPolicy {
                    default: NetworkDefault::Deny,
                    allow_hosts: vec![],
                    allow_host_patterns: vec![],
                },
                engram_core::SessionId::new(),
            )
            .is_none(),
            "deny-default with no hosts grants nothing → no policy",
        );
    }

    /// A `deny` default + declared hosts becomes a scoped allowlist policy
    /// (`allow_all = false`, SNI-filter only, no secrets/injects/observes),
    /// with placeholder identity for the host to stamp.
    #[test]
    fn capture_egress_scopes_declared_allowlist() {
        let policy = assemble_capture_egress_policy(
            &NetworkPolicy {
                default: NetworkDefault::Deny,
                allow_hosts: vec!["accounts.google.com".into()],
                allow_host_patterns: vec!["*.auth0.com".into()],
            },
            engram_core::SessionId::new(),
        )
        .expect("allowlist must produce a policy");

        assert!(!policy.allow_all);
        assert_eq!(policy.network_allow_hosts, vec!["accounts.google.com"]);
        assert_eq!(policy.network_allow_host_patterns, vec!["*.auth0.com"]);
        assert!(matches!(policy.secret_mode, SecretMode::Literal));
        assert!(policy.secrets.is_empty());
        assert!(policy.injects.is_empty());
        assert!(policy.observes.is_empty());
        // Identity half is a placeholder — the host stamps sandbox_id +
        // guest_ip at registration (the capture VM doesn't exist yet).
        assert!(policy.sandbox_id.0.is_nil());
        assert!(policy.guest_ip.is_unspecified());
    }

    /// An `allow` default becomes an allow-all policy (`allow_all = true`);
    /// the dev posture for an image whose warm boot needs unrestricted
    /// network.
    #[test]
    fn capture_egress_allow_all_for_allow_default() {
        let policy = assemble_capture_egress_policy(
            &NetworkPolicy {
                default: NetworkDefault::Allow,
                allow_hosts: vec![],
                allow_host_patterns: vec![],
            },
            engram_core::SessionId::new(),
        )
        .expect("allow-default must produce a policy");
        assert!(policy.allow_all, "default=allow → allow_all");
    }

    /// ADR 0084 P1b: the synthetic session id must be a pure function of
    /// `job_id` — stable across every claim of the same job (a reassign
    /// bumps `epoch`, not `job_id`), and distinct across different jobs
    /// (otherwise two unrelated captures would collide on one egress
    /// registry entry).
    #[test]
    fn synthetic_capture_session_id_is_deterministic_and_distinct() {
        let job_a = engram_core::types::CaptureJobId::new();
        let job_b = engram_core::types::CaptureJobId::new();
        assert_eq!(
            super::synthetic_capture_session_id(job_a),
            super::synthetic_capture_session_id(job_a),
            "same job_id must derive the same session_id every time",
        );
        assert_ne!(
            super::synthetic_capture_session_id(job_a),
            super::synthetic_capture_session_id(job_b),
            "distinct job_ids must derive distinct session_ids",
        );
    }
}

#[cfg(test)]
mod credential_tests {
    use super::*;
    use engram_core::types::integration::{IntegrationInject, IntegrationPolicy};
    use engram_core::MetadataStore;
    use std::sync::Arc;

    #[cfg(feature = "integrations")]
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
        Arc::get_mut(&mut state).unwrap().providers.integrations =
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
                session_value: None,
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
            crate::providers::refresh_inject_header(
                &state,
                session,
                &source,
                &CredentialPurpose::api()
            )
            .await,
            Err(ApiError::Internal(_))
        ));
        assert!(forge.recorded_mint_caps().is_empty());
        meta.set_outage(false);
        resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        crate::providers::refresh_inject_header(
            &state,
            session,
            &source,
            &CredentialPurpose::api(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(forge.recorded_mint_caps(), vec![vec![], vec![]]);
    }

    /// A session's `session_value` entries resolve from its sealed row, and every
    /// resolve (the first boot, a resume, or a teleport, on this coordinator
    /// or another one with the same KEK) gives the same entries.
    #[tokio::test]
    async fn session_values_resolve_from_the_sealed_row() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock.clone());
        let policy = IntegrationPolicy {
            injects: vec![IntegrationInject {
                hosts: vec!["git.example.test".into()],
                header_name: "Authorization".into(),
                header_template: "{}".into(),
                secret_ref: String::new(),
                mint_source: None,
                session_value: Some("GIT_AUTH".into()),
                methods: Vec::new(),
                path_globs: Vec::new(),
                graphql_operation: String::new(),
                graphql_field: String::new(),
            }],
            network: engram_core::types::image::NetworkPolicy {
                allow_hosts: vec!["git.example.test".into()],
                ..Default::default()
            },
            ..Default::default()
        };
        let mut secrets = Some(HashMap::from([(
            "GIT_AUTH".to_string(),
            "Basic dXNlcjp0MQ==".to_string(),
        )]));
        let values = crate::session_credentials::take(Some(&policy), &mut secrets).unwrap();
        let session = SessionId::from(uuid::Uuid::from_u128(11));

        // Before the row exists, a policy that names a value stops the boot.
        assert!(matches!(
            resolve_inject_entries(&state, session, Some(&policy), "test/image:v1").await,
            Err(ApiError::Internal(_))
        ));

        let sealed = crate::session_credentials::seal(&state, session, &values.unwrap())
            .await
            .unwrap();
        assert!(!sealed
            .ciphertext
            .windows(b"dXNlcjp0MQ==".len())
            .any(|w| w == b"dXNlcjp0MQ=="));
        let write_set =
            |session_id: SessionId, sealed: engram_core::types::registry::SessionSecrets| {
                engram_core::traits::SessionCreateWriteSet {
                    session_id,
                    spec: engram_core::types::SessionSpec {
                        image: "test/image:v1".into(),
                        mode: Default::default(),
                    },
                    mem_budget_mib: 1024,
                    cpu_budget_vcpus: 1,
                    sealed_secrets: None,
                    sealed_credential_values: Some(sealed),
                    capabilities: Vec::new(),
                    integration_policy_json: Some(serde_json::to_string(&policy).unwrap()),
                    runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
                        Vec::new(),
                        None,
                        None,
                        Vec::new(),
                    ),
                    oauth_binding: None,
                    labels: Default::default(),
                }
            };
        meta.reserve_and_persist_create(write_set(session, sealed.clone()), &[], 0)
            .await
            .unwrap();

        // The row is bound to its session: the same bytes stored under
        // another session's id do not open.
        let other = SessionId::from(uuid::Uuid::from_u128(12));
        let copied = engram_core::types::registry::SessionSecrets {
            session_id: other,
            ..sealed
        };
        meta.reserve_and_persist_create(write_set(other, copied), &[], 0)
            .await
            .unwrap();
        assert!(matches!(
            crate::session_credentials::load(&state, other).await,
            Err(ApiError::Internal(_))
        ));
        assert!(matches!(
            resolve_inject_entries(&state, other, Some(&policy), "test/image:v1").await,
            Err(ApiError::Internal(_))
        ));

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert_eq!(
            entries,
            vec![engram_core::types::egress::EgressInjectEntry {
                secret: "Basic dXNlcjp0MQ==".into(),
                header_name: "Authorization".into(),
                header_template: "{}".into(),
                allow_hosts: vec!["git.example.test".into()],
                allow_host_patterns: Vec::new(),
                methods: Vec::new(),
                path_globs: Vec::new(),
                graphql_operation: String::new(),
                graphql_field: String::new(),
                mint_source: None,
                expires_at: None,
                purpose: CredentialPurpose::api(),
            }]
        );

        // A second coordinator (fresh state, same store and KEK) rebuilds
        // the same entries from the persisted policy.
        let restarted = crate::test_support::sim_state(meta.clone(), clock.clone());
        let persisted = crate::egress::load_session_policy(&restarted, session)
            .await
            .unwrap();
        assert_eq!(persisted.as_ref(), Some(&policy));
        assert_eq!(
            resolve_inject_entries(&restarted, session, persisted.as_ref(), "test/image:v1")
                .await
                .unwrap(),
            entries
        );

        let plan = EgressPlan {
            image: "test/image:v1".into(),
            policy: persisted,
            secrets: vec![],
            apps: vec![],
        };
        let resolved = plan.resolve(&restarted, session).await.unwrap();
        let bound = resolved.bind_create(session, SandboxId::new(), HostId::new(), None);
        #[cfg(feature = "integrations")]
        {
            let degraded = bound.unwrap();
            assert!(degraded.guest_ip.is_unspecified());
            assert!(degraded.injects.is_empty());
            assert_eq!(degraded.network_allow_hosts, ["git.example.test"]);
        }
        #[cfg(not(feature = "integrations"))]
        assert!(matches!(bound, Err(ApiError::Unavailable(_))));

        // Once the session ends, its values are gone.
        meta.transition_session(
            session,
            engram_core::types::session::SessionState::Failed,
            engram_core::types::session::BindingDisposition::Detach,
        )
        .await
        .unwrap();
        assert!(matches!(
            resolve_inject_entries(&state, session, Some(&policy), "test/image:v1").await,
            Err(ApiError::Internal(_))
        ));
    }

    #[cfg(feature = "integrations")]
    mod provider_tests {
        use super::*;
        use crate::providers::*;
        use crate::test_support::{FakeConnectionBroker, FAKE_BROKER_BEARER, FAKE_BROKER_EXPIRY};

        const SESSION: u128 = 7;

        fn state_with(integrations: crate::integrations::IntegrationBroker) -> SharedState {
            let clock = engram_sim::ManualClock::new();
            let meta = engram_sim::SimMetadataStore::new(
                clock.clone(),
                Arc::new(engram_sim::SimEntropy::seeded(1)),
            );
            let mut state = crate::test_support::sim_state(meta, clock);
            Arc::get_mut(&mut state).unwrap().providers.integrations = integrations;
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
                    session_value: None,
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
            let (header, expires_at) = crate::providers::refresh_inject_header(
                &state,
                session,
                &source,
                &CredentialPurpose::api(),
            )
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

            let (header, _) = crate::providers::refresh_inject_header(
                &state,
                session,
                &source,
                &CredentialPurpose::api(),
            )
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
            assert!(crate::providers::refresh_inject_header(
                &state,
                session,
                &source,
                &CredentialPurpose::api()
            )
            .await
            .unwrap()
            .is_err());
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
                assert!(crate::providers::refresh_inject_header(
                    &state,
                    session,
                    &source,
                    &CredentialPurpose::api()
                )
                .await
                .unwrap()
                .is_err());
            }
        }

        fn github_connection() -> CredentialMintSource {
            CredentialMintSource::Connection {
                connection_id: "github-default".into(),
                provider: "github".into(),
            }
        }

        fn api_entry(
            mint_source: Option<CredentialMintSource>,
            secret_ref: &str,
        ) -> IntegrationInject {
            IntegrationInject {
                hosts: vec!["api.github.com".into()],
                header_name: "Authorization".into(),
                header_template: "Bearer {}".into(),
                secret_ref: secret_ref.into(),
                mint_source,
                session_value: None,
                methods: vec!["GET".into()],
                path_globs: vec!["/repos/*".into()],
                graphql_operation: String::new(),
                graphql_field: String::new(),
            }
        }

        /// A stored policy with `injects` whose network reaches the git host.
        fn reaching_github(injects: Vec<IntegrationInject>) -> IntegrationPolicy {
            IntegrationPolicy {
                injects,
                network: engram_core::types::image::NetworkPolicy {
                    default: engram_core::types::image::NetworkDefault::Deny,
                    allow_hosts: vec!["api.github.com".into(), "github.com".into()],
                    allow_host_patterns: vec![],
                },
                ..Default::default()
            }
        }

        fn broker() -> crate::integrations::IntegrationBroker {
            crate::integrations::IntegrationBroker::new()
        }

        /// Each kind of API credential gets one git host twin with the same
        /// source, rendered as git's Basic form, on every path of the host.
        #[test]
        fn every_api_credential_kind_gets_a_git_host_twin() {
            let user = CredentialMintSource::OauthUser {
                user_id: "u1".into(),
                connection_id: "github-default".into(),
                provider: "github".into(),
            };
            let connector = CredentialMintSource::OauthConnector {
                connection_id: "github-default".into(),
                provider: "github".into(),
            };
            let federated = CredentialMintSource::Federated {
                connection_id: "github-default".into(),
                provider: "github".into(),
            };
            for (source, secret_ref) in [
                (Some(github_connection()), ""),
                (Some(user), ""),
                (Some(connector), ""),
                (Some(federated), ""),
                (None, "github-pat"),
            ] {
                let mut graphql = api_entry(source.clone(), secret_ref);
                graphql.graphql_operation = "query".into();
                graphql.graphql_field = "viewer".into();
                let policy = reaching_github(vec![api_entry(source.clone(), secret_ref), graphql]);
                let twins = git_twins(&broker(), Some(&policy));
                assert_eq!(
                    twins,
                    vec![IntegrationInject {
                        hosts: vec!["github.com".into()],
                        header_name: "Authorization".into(),
                        header_template: "Basic {basic:x-access-token}".into(),
                        secret_ref: secret_ref.into(),
                        mint_source: source,
                        session_value: None,
                        methods: vec![],
                        path_globs: vec![],
                        graphql_operation: String::new(),
                        graphql_field: String::new(),
                    }],
                    "one twin per credential source"
                );
            }
        }

        /// No API entry, or a network policy that does not reach the git host,
        /// gives no twin: the session's reach does not change.
        #[test]
        fn no_api_credential_or_no_reach_means_no_twin() {
            let linear = IntegrationInject {
                hosts: vec!["api.linear.app".into()],
                ..api_entry(Some(github_connection()), "")
            };
            assert!(git_twins(&broker(), Some(&reaching_github(vec![linear]))).is_empty());
            assert!(git_twins(&broker(), None).is_empty());
            let mut no_reach = reaching_github(vec![api_entry(Some(github_connection()), "")]);
            no_reach.network.allow_hosts = vec!["api.github.com".into()];
            no_reach.network.allow_host_patterns = vec!["*.github.com".into()];
            assert!(git_twins(&broker(), Some(&no_reach)).is_empty());
            no_reach.network.default = engram_core::types::image::NetworkDefault::Allow;
            assert_eq!(git_twins(&broker(), Some(&no_reach)).len(), 1);
        }

        /// A stored entry that sets `Authorization` on every request to the git
        /// host leaves no twin; one that covers only some requests keeps the twin
        /// (the proxy lets the stored entry win where it matches). The first of
        /// two API credentials gets the twin. A session value on the API host is
        /// a whole header value, so it gets no twin.
        #[test]
        fn the_twin_is_the_only_authorization_on_the_git_host() {
            let session_value = |hosts: &[&str]| IntegrationInject {
                hosts: hosts.iter().map(|h| h.to_string()).collect(),
                header_template: "{}".into(),
                session_value: Some("GIT_AUTH".into()),
                methods: vec![],
                path_globs: vec![],
                ..api_entry(None, "")
            };
            let api = api_entry(Some(github_connection()), "");

            let own_git_value = reaching_github(vec![api.clone(), session_value(&["github.com"])]);
            assert!(git_twins(&broker(), Some(&own_git_value)).is_empty());
            let push_only = reaching_github(vec![
                api.clone(),
                IntegrationInject {
                    methods: vec!["POST".into()],
                    path_globs: vec!["/*/git-receive-pack".into()],
                    ..session_value(&["github.com"])
                },
            ]);
            assert_eq!(git_twins(&broker(), Some(&push_only)).len(), 1);
            let other_header = reaching_github(vec![
                api.clone(),
                IntegrationInject {
                    header_name: "X-Trace".into(),
                    ..session_value(&["github.com"])
                },
            ]);
            assert_eq!(git_twins(&broker(), Some(&other_header)).len(), 1);

            let api_value = reaching_github(vec![session_value(&["api.github.com"])]);
            assert!(git_twins(&broker(), Some(&api_value)).is_empty());

            let two = reaching_github(vec![api, api_entry(None, "github-pat")]);
            let twins = git_twins(&broker(), Some(&two));
            assert_eq!(twins.len(), 1);
            assert_eq!(twins[0].mint_source, Some(github_connection()));
        }

        /// Every API entry of one source shares one mint in one build.
        #[tokio::test]
        async fn one_build_mints_each_source_once() {
            let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github("ghs_test"));
            let mut integrations = broker();
            integrations.register(forge.clone());
            let state = state_with(integrations);
            let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
            let mut graphql = api_entry(Some(github_connection()), "");
            graphql.graphql_operation = "query".into();
            graphql.graphql_field = "viewer".into();
            let policy = reaching_github(vec![
                api_entry(Some(github_connection()), ""),
                graphql,
                api_entry(Some(github_connection()), ""),
            ]);
            let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
                .await
                .unwrap();
            assert_eq!(entries.len(), 4, "three API entries and the git host entry");
            assert_eq!(forge.recorded_mint_caps().len(), 1);
        }

        /// The twin starts with no credential and already stale, so boot and
        /// resume make no mint call for it; the proxy's first request mints it
        /// through the refresh route, as the raw token.
        #[tokio::test]
        async fn the_git_twin_mints_on_first_use_not_at_boot() {
            let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github("ghs_test"));
            let mut integrations = broker();
            integrations.register(forge.clone());
            let state = state_with(integrations);
            let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
            let policy = reaching_github(vec![api_entry(Some(github_connection()), "")]);

            let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
                .await
                .unwrap();
            assert_eq!(entries.len(), 2);
            assert_eq!(
                forge.recorded_mint_caps().len(),
                1,
                "only the API entry mints"
            );
            let twin = &entries[1];
            assert_eq!(twin.allow_hosts, vec!["github.com"]);
            assert!(twin.secret.is_empty());
            assert_eq!(twin.expires_at, Some(state.services.clock.now_utc()));
            assert_eq!(twin.purpose, CredentialPurpose::git());

            let (header, _) = crate::providers::refresh_inject_header(
                &state,
                session,
                &github_connection(),
                &CredentialPurpose::git(),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(header.value, "ghs_test");
        }

        /// The refresh route mints only a source the stored policy holds for the
        /// purpose: the git purpose needs the derived twin.
        #[test]
        fn the_refresh_check_accepts_the_twin_and_refuses_anything_else() {
            let policy = reaching_github(vec![api_entry(Some(github_connection()), "")]);
            let holds = |source: &CredentialMintSource, purpose: CredentialPurpose| {
                policy_holds_source(&broker(), Some(&policy), source, &purpose)
            };
            assert!(holds(&github_connection(), CredentialPurpose::git()));
            assert!(holds(&github_connection(), CredentialPurpose::api()));
            let other = CredentialMintSource::Connection {
                connection_id: "other".into(),
                provider: "github".into(),
            };
            assert!(!holds(&other, CredentialPurpose::git()));
            assert!(!holds(&other, CredentialPurpose::api()));
            let mut no_reach = policy.clone();
            no_reach.network.allow_hosts = vec!["api.github.com".into()];
            assert!(!policy_holds_source(
                &broker(),
                Some(&no_reach),
                &github_connection(),
                &CredentialPurpose::git()
            ));
            assert!(!policy_holds_source(
                &broker(),
                None,
                &github_connection(),
                &CredentialPurpose::api()
            ));
        }
    }
}

#[cfg(test)]
mod binding_tests {
    use super::*;
    /// ADR 0016 §A.1.7 / ADR 0057 regression guard. The pure assembly path must
    /// stamp the real `guest_ip` (was UNSPECIFIED pre-fix), carry the policy's
    /// `network.allow_*` lists, and pass the precomputed broker egress entries
    /// (placeholder + real value + per-secret allow lists) straight through.
    #[test]
    fn assemble_resume_egress_policy_uses_real_guest_ip_and_allow_lists() {
        use engram_core::types::egress::EgressSecretEntry;
        use engram_core::types::image::{NetworkDefault, NetworkPolicy};
        let session_id = SessionId::new();
        let sandbox_id = SandboxId::new();
        let guest_ip: std::net::Ipv4Addr = "10.200.0.7".parse().unwrap();

        let network = NetworkPolicy {
            default: NetworkDefault::Deny,
            allow_hosts: vec!["registry.npmjs.org".into()],
            allow_host_patterns: vec!["*.openai.com".into()],
        };
        let egress_secrets = vec![EgressSecretEntry {
            placeholder: "engram_ph_test_abcd1234".into(),
            real_value: "sk-real-secret-do-not-leak".into(),
            allow_hosts: vec!["api.anthropic.com".into()],
            allow_host_patterns: vec!["*.anthropic.com".into()],
        }];

        let policy = ResolvedEgressPolicy::new(
            Some(IntegrationPolicy {
                network,
                ..Default::default()
            }),
            egress_secrets,
            vec![],
            vec![],
        )
        .bind(session_id, sandbox_id, guest_ip);

        // Real IP, not UNSPECIFIED.
        assert_eq!(policy.guest_ip, guest_ip);
        assert_ne!(policy.guest_ip, std::net::Ipv4Addr::UNSPECIFIED);
        assert_eq!(policy.session_id, session_id);
        assert_eq!(policy.sandbox_id, sandbox_id);
        // Network allow lists come from the policy, not the manifest.
        assert_eq!(policy.network_allow_hosts, vec!["registry.npmjs.org"]);
        assert_eq!(policy.network_allow_host_patterns, vec!["*.openai.com"]);
        // The broker entry passes through verbatim.
        assert_eq!(policy.secrets.len(), 1);
        let entry = &policy.secrets[0];
        assert_eq!(entry.placeholder, "engram_ph_test_abcd1234");
        assert_eq!(entry.real_value, "sk-real-secret-do-not-leak");
        assert_eq!(entry.allow_hosts, vec!["api.anthropic.com"]);
        assert_eq!(entry.allow_host_patterns, vec!["*.anthropic.com"]);
    }

    /// ADR 0057: a session with no policy (e.g. a direct/CLI create) resumes to
    /// a deny-all network with no secrets — the secure default, no manifest.
    #[test]
    fn assemble_resume_egress_policy_empty_policy_is_deny_all() {
        let session_id = SessionId::new();
        let sandbox_id = SandboxId::new();
        let guest_ip: std::net::Ipv4Addr = "10.200.0.8".parse().unwrap();
        let policy = ResolvedEgressPolicy::new(None, vec![], vec![], vec![])
            .bind(session_id, sandbox_id, guest_ip);
        assert_eq!(policy.guest_ip, guest_ip);
        assert!(policy.network_allow_hosts.is_empty());
        assert!(policy.network_allow_host_patterns.is_empty());
        assert!(policy.secrets.is_empty());
    }
}
