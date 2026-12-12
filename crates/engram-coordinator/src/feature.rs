//! The optional Cargo features of the coordinator, and the checks that refuse
//! work a build without a feature cannot do. The crate manifest says what each
//! feature gates.
//!
//! A build without a feature does not register that feature's app services
//! or mount its HTTP routes, so a call to one gets `UNIMPLEMENTED` or a 404.
//! A session that needs a missing feature is refused before any side effect:
//! at create ([`check_create`]), and before a queued create is placed or
//! booted, a resume restores, or a move is admitted ([`check_stored`]). A
//! refusal leaves the session's stored state as it is, so a build with the
//! feature can still serve it.

use engram_core::types::integration::{CredentialMintSource, IntegrationPolicy};
use engram_core::types::session::Session;
use engram_core::SessionId;

use crate::api::sessions::CreateSessionRequest;
use crate::error::ApiError;
use crate::state::SharedState;

/// One optional Cargo feature. Each variant has the name of its feature.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Feature {
    Harness,
    Integrations,
    OAuth,
}

impl Feature {
    const ALL: [Feature; 3] = [Feature::Harness, Feature::Integrations, Feature::OAuth];

    pub const fn name(self) -> &'static str {
        match self {
            Self::Harness => "harness",
            Self::Integrations => "integrations",
            Self::OAuth => "oauth",
        }
    }

    /// Whether this build includes the feature.
    pub const fn enabled(self) -> bool {
        match self {
            Self::Harness => cfg!(feature = "harness"),
            Self::Integrations => cfg!(feature = "integrations"),
            Self::OAuth => cfg!(feature = "oauth"),
        }
    }

    /// The refusal text for `what`, which needs this feature.
    pub fn disabled_message(self, what: &str) -> String {
        format!(
            "{what} needs the `{}` feature, which this coordinator build does not include",
            self.name()
        )
    }

    /// Refuse `what` when this build does not include the feature.
    pub(crate) fn require(self, what: &str) -> Result<(), ApiError> {
        if self.enabled() {
            Ok(())
        } else {
            Err(ApiError::FeatureDisabled(self.disabled_message(what)))
        }
    }
}

/// The environment variables that configure a feature. Each one is read only
/// by code its feature gates.
const FEATURE_ENV: &[(&str, Feature)] = &[
    ("ENGRAM_ORCHESTRATOR_INTERNAL_URL", Feature::Integrations),
    ("ENGRAM_CONNECTION_BROKER_BEARER", Feature::Integrations),
    ("ENGRAM_GITHUB_APP_ID", Feature::Integrations),
    ("ENGRAM_GITHUB_APP_PRIVATE_KEY", Feature::Integrations),
    ("ENGRAM_GITHUB_APP_PRIVATE_KEY_PATH", Feature::Integrations),
    ("ENGRAM_CODEX_BIN", Feature::OAuth),
];

/// Refuse to boot when the environment configures a feature this build does
/// not include: the build would ignore that configuration. `var` reads one
/// variable; an empty value counts as unset. Public because the coordinator
/// binary (`src/main.rs`, its own crate target) runs it before migrations.
pub fn check_env(var: impl Fn(&str) -> Option<String>) -> Result<(), String> {
    match FEATURE_ENV.iter().find(|(name, feature)| {
        !feature.enabled() && var(name).is_some_and(|v| !v.trim().is_empty())
    }) {
        Some((name, feature)) => Err(feature.disabled_message(&format!("`{name}`"))),
        None => Ok(()),
    }
}

/// What a session needs, read from its create request or its stored state.
struct Needs<'a> {
    /// What asks for an agent harness, if anything does.
    harness: Option<&'static str>,
    capabilities: bool,
    oauth_binding: bool,
    policy: Option<&'a IntegrationPolicy>,
}

impl Needs<'_> {
    /// Each part of the session that needs a feature, with the feature.
    fn features(&self) -> impl Iterator<Item = (Feature, &'static str)> + '_ {
        let harness = self.harness.map(|what| (Feature::Harness, what));
        let capabilities = self
            .capabilities
            .then_some((Feature::Integrations, "a session capability"));
        let oauth_binding = self
            .oauth_binding
            .then_some((Feature::OAuth, "an OAuth credential binding"));
        harness
            .into_iter()
            .chain(capabilities)
            .chain(oauth_binding)
            .chain(self.policy.into_iter().flat_map(policy_needs))
    }

    fn check(&self) -> Result<(), ApiError> {
        match self.features().find(|(feature, _)| !feature.enabled()) {
            Some((feature, what)) => feature.require(what),
            None => Ok(()),
        }
    }
}

/// The parts of a policy that need a feature: each inject credential and
/// each minted tunnel.
fn policy_needs(policy: &IntegrationPolicy) -> impl Iterator<Item = (Feature, &'static str)> + '_ {
    let IntegrationPolicy {
        injects,
        tunnels,
        // Observe specs carry no credential.
        observes: _,
        // The network allow-list is enforced by the host proxy alone.
        network: _,
        // Policy secrets resolve through the session secret store, and an
        // unresolved one fails the boot.
        secrets: _,
        // Guest services are a transport. Their credentials come from the
        // injects and tunnels above.
        guest_services: _,
    } = policy;
    // A static inject names a connector secret, which only the org-secret
    // store holds; an entry with neither a source nor a ref is skipped at boot.
    let injects = injects
        .iter()
        .filter_map(|inject| match &inject.mint_source {
            Some(source) => Some((mint_source_feature(source), "a minted inject credential")),
            None if !inject.secret_ref.trim().is_empty() => {
                Some((Feature::Integrations, "a static inject credential"))
            }
            None => None,
        });
    let tunnels = tunnels
        .iter()
        .filter_map(|tunnel| tunnel.mint_source.as_ref())
        .map(|source| (mint_source_feature(source), "a minted tunnel credential"));
    injects.chain(tunnels)
}

fn mint_source_feature(source: &CredentialMintSource) -> Feature {
    match source {
        CredentialMintSource::Connection { .. } | CredentialMintSource::Federated { .. } => {
            Feature::Integrations
        }
        CredentialMintSource::OauthConnector { .. } | CredentialMintSource::OauthUser { .. } => {
            Feature::OAuth
        }
    }
}

/// Refuse a create request that needs a feature this build does not include.
pub(crate) fn check_create(req: &CreateSessionRequest) -> Result<(), ApiError> {
    create_needs(req).check()
}

fn create_needs(req: &CreateSessionRequest) -> Needs<'_> {
    let CreateSessionRequest {
        capabilities,
        oauth_credential,
        integration_policy,
        mode,
        selected_harness,
        prompt,
        selected_skills,
        // Applies only to `prompt`.
        harness_mode: _,
        // An identifier only.
        requested_session_id: _,
        // Every build boots images.
        image: _,
        // Literal values for the guest env; nothing to resolve or mint.
        secrets: _,
        // Host-proxy routing between the session's own ports.
        apps: _,
        // Caller metadata stored on the session.
        labels: _,
    } = req;
    let harness = [
        (!mode.is_dev_vm(), "an agent-mode session"),
        (selected_harness.is_some(), "a harness selection"),
        (prompt.is_some(), "an initial prompt"),
        (!selected_skills.is_empty(), "a selected skill"),
    ]
    .into_iter()
    .find_map(|(asked, what)| asked.then_some(what));
    Needs {
        harness,
        capabilities: !capabilities.is_empty(),
        oauth_binding: oauth_credential.is_some(),
        policy: integration_policy.as_ref(),
    }
}

/// Refuse to boot, restore, move, prompt, or exec into a stored session that
/// needs a feature this build does not include. A build with every feature
/// reads nothing.
pub(crate) async fn check_stored(state: &SharedState, session: &Session) -> Result<(), ApiError> {
    if Feature::ALL.iter().all(|feature| feature.enabled()) {
        return Ok(());
    }
    let session_id = session.id;
    let meta = state.services.meta.as_ref();
    let capabilities = !meta.get_session_capabilities(session_id).await?.is_empty();
    let oauth_binding = meta.get_session_oauth_binding(session_id).await?.is_some();
    let policy = crate::api::sessions::load_session_policy(state, session_id).await?;
    Needs {
        harness: (!session.mode.is_dev_vm()).then_some("an agent-mode session"),
        capabilities,
        oauth_binding,
        policy: policy.as_ref(),
    }
    .check()
}

/// [`check_stored`] for a caller that holds only the session id. A build with
/// every feature reads nothing.
pub(crate) async fn check_stored_by_id(state: &SharedState, id: SessionId) -> Result<(), ApiError> {
    if Feature::ALL.iter().all(|feature| feature.enabled()) {
        return Ok(());
    }
    let session = state.services.meta.get_session(id).await?;
    check_stored(state, &session).await
}

#[cfg(test)]
mod tests {
    use engram_core::types::integration::{IntegrationInject, SessionTunnel};

    use super::*;

    fn request() -> CreateSessionRequest {
        serde_json::from_value(serde_json::json!({ "image": "test/image:v1", "mode": "dev_vm" }))
            .expect("minimal create request")
    }

    fn needs(req: &CreateSessionRequest) -> Vec<Feature> {
        create_needs(req).features().map(|(f, _)| f).collect()
    }

    fn federated() -> CredentialMintSource {
        CredentialMintSource::Federated {
            connection_id: "c1".into(),
            provider: "p1".into(),
        }
    }

    fn inject(mint_source: Option<CredentialMintSource>) -> IntegrationInject {
        IntegrationInject {
            hosts: vec!["api.example.com".into()],
            header_name: String::new(),
            header_template: String::new(),
            secret_ref: if mint_source.is_some() {
                String::new()
            } else {
                "token".into()
            },
            mint_source,
            methods: vec![],
            path_globs: vec![],
            graphql_operation: String::new(),
            graphql_field: String::new(),
        }
    }

    fn tunnel(mint_source: Option<CredentialMintSource>) -> SessionTunnel {
        SessionTunnel {
            id: "db".into(),
            connector: "gcp.cloud_sql".into(),
            config_json: "{}".into(),
            mint_source,
        }
    }

    #[test]
    fn a_dev_vm_request_without_credentials_needs_no_feature() {
        assert!(needs(&request()).is_empty());
        check_create(&request()).expect("a plain request passes in every build");
    }

    #[test]
    fn capabilities_and_minted_injects_and_tunnels_need_integrations() {
        let mut req = request();
        req.capabilities = vec!["github:contents:read".into()];
        req.integration_policy = Some(IntegrationPolicy {
            injects: vec![inject(Some(federated()))],
            tunnels: vec![tunnel(Some(federated()))],
            ..Default::default()
        });
        assert_eq!(needs(&req), vec![Feature::Integrations; 3]);
    }

    #[test]
    fn oauth_bindings_and_sources_need_oauth() {
        let oauth_source = CredentialMintSource::OauthConnector {
            connection_id: "c1".into(),
            provider: "p1".into(),
        };
        let mut req = request();
        req.oauth_credential = Some(engram_core::types::oauth::OAuthCredentialKey {
            subject_kind: engram_core::types::oauth::OAuthSubjectKind::User,
            subject_id: "U1".into(),
            provider: "p1".into(),
        });
        req.integration_policy = Some(IntegrationPolicy {
            injects: vec![inject(Some(oauth_source.clone()))],
            tunnels: vec![tunnel(Some(oauth_source))],
            ..Default::default()
        });
        assert_eq!(needs(&req), vec![Feature::OAuth; 3]);
    }

    #[test]
    fn static_injects_need_integrations_and_unminted_tunnels_need_nothing() {
        let mut req = request();
        req.integration_policy = Some(IntegrationPolicy {
            injects: vec![inject(None)],
            tunnels: vec![tunnel(None)],
            ..Default::default()
        });
        assert_eq!(needs(&req), vec![Feature::Integrations]);

        let mut invalid = inject(None);
        invalid.secret_ref = String::new();
        req.integration_policy = Some(IntegrationPolicy {
            injects: vec![invalid],
            ..Default::default()
        });
        assert!(
            needs(&req).is_empty(),
            "boot skips an inject with no source"
        );
    }

    #[test]
    fn the_refusal_is_unimplemented_and_names_the_feature() {
        let err = Feature::Integrations.disabled_message("a thing");
        let status = crate::grpc_app::into_status(ApiError::FeatureDisabled(err));
        assert_eq!(status.code(), tonic::Code::Unimplemented);
        assert!(status.message().contains("`integrations`"));
    }

    #[test]
    fn the_env_check_names_a_set_variable_of_a_missing_feature() {
        let only = |name: &'static str, value: &'static str| {
            move |var: &str| (var == name).then(|| value.to_string())
        };
        check_env(|_| None).expect("an empty environment passes in every build");
        check_env(only("ENGRAM_GITHUB_APP_ID", " ")).expect("an empty value counts as unset");
        let result = check_env(only("ENGRAM_CONNECTION_BROKER_BEARER", "token"));
        if Feature::Integrations.enabled() {
            result.expect("the build includes the feature");
        } else {
            let err = result.expect_err("the build ignores the variable");
            assert!(err.contains("`ENGRAM_CONNECTION_BROKER_BEARER`"), "{err}");
            assert!(err.contains("`integrations`"), "{err}");
        }
    }

    /// `result` is a refusal naming `feature` exactly when the build lacks it.
    fn assert_refused_without(feature: Feature, result: Result<(), ApiError>) {
        if feature.enabled() {
            result.unwrap_or_else(|e| panic!("the build includes `{}`: {e}", feature.name()));
        } else {
            match result {
                Err(ApiError::FeatureDisabled(m)) => {
                    assert!(m.contains(&format!("`{}`", feature.name())), "{m}")
                }
                other => panic!("expected FeatureDisabled, got {other:?}"),
            }
        }
    }

    /// Runs in every feature set: a build without a feature refuses the
    /// request that needs it, and a build with it accepts the request.
    #[test]
    fn check_create_refuses_exactly_the_missing_features() {
        let mut req = request();
        req.capabilities = vec!["github:contents:read".into()];
        assert_refused_without(Feature::Integrations, check_create(&req));

        let mut req = request();
        req.integration_policy = Some(IntegrationPolicy {
            tunnels: vec![tunnel(Some(CredentialMintSource::OauthUser {
                user_id: "U1".into(),
                connection_id: "c1".into(),
                provider: "p1".into(),
            }))],
            ..Default::default()
        });
        assert_refused_without(Feature::OAuth, check_create(&req));
    }

    /// The rule `check_stored` applies to what it reads back.
    #[test]
    fn a_stored_session_is_refused_exactly_without_its_features() {
        let stored = |capabilities, oauth_binding| {
            Needs {
                harness: None,
                capabilities,
                oauth_binding,
                policy: None,
            }
            .check()
        };
        stored(false, false).expect("a session without credentials needs no feature");
        assert_refused_without(Feature::Integrations, stored(true, false));
        assert_refused_without(Feature::OAuth, stored(false, true));
    }

    #[test]
    fn an_agent_harness_or_a_prompt_needs_the_harness_feature() {
        let mut agent = request();
        agent.mode = engram_core::types::session::SessionMode::Agent;
        let mut harness = request();
        harness.selected_harness = Some("claude".into());
        let mut prompt = request();
        prompt.prompt = Some("hello".into());
        let mut skill = request();
        skill.selected_skills = vec!["skills".into()];
        for (case, req) in [
            ("agent mode", agent),
            ("harness selection", harness),
            ("initial prompt", prompt),
            ("selected skill", skill),
        ] {
            assert_eq!(needs(&req), vec![Feature::Harness], "{case}");
            assert_refused_without(Feature::Harness, check_create(&req));
        }
        let stored_agent = Needs {
            harness: Some("an agent-mode session"),
            capabilities: false,
            oauth_binding: false,
            policy: None,
        };
        assert_refused_without(Feature::Harness, stored_agent.check());
    }

    #[test]
    fn harness_refusals_are_unimplemented_over_grpc() {
        let err = Feature::Harness.disabled_message("a prompt");
        let status = crate::grpc_app::into_status(ApiError::FeatureDisabled(err));
        assert_eq!(status.code(), tonic::Code::Unimplemented);
        assert!(status.message().contains("`harness`"));
    }
}
