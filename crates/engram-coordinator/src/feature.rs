//! The optional Cargo features of the coordinator, and the create-time check
//! that refuses a session which needs a feature this build leaves out.
//!
//! A build without a feature does not register that feature's app services or
//! HTTP routes, so a call to one gets `UNIMPLEMENTED` or a 404. A session that
//! needs a feature must fail at create, because its boot cannot do the work.

use engram_core::types::integration::CredentialMintSource;

use crate::api::sessions::CreateSessionRequest;
use crate::error::ApiError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Feature {
    /// Registration of custom harnesses and uploaded skills: the
    /// harness-catalog and mount-catalog app services.
    Catalog,
    /// Minted connector credentials, the in-session git forge, org secrets,
    /// and the mint and integration-op app services.
    Integrations,
    /// The sealed OAuth credential store, its grant flows and refresh loops,
    /// and the OAuth credential app service. Needs `Integrations`.
    OAuth,
}

impl Feature {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Catalog => "catalog",
            Self::Integrations => "integrations",
            Self::OAuth => "oauth",
        }
    }

    /// Whether this build includes the feature.
    pub const fn enabled(self) -> bool {
        match self {
            Self::Catalog => cfg!(feature = "catalog"),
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
}

/// Refuse a create request that needs a feature this build does not include.
pub(crate) fn check_create(req: &CreateSessionRequest) -> Result<(), ApiError> {
    match required_by(req).find(|(feature, _)| !feature.enabled()) {
        Some((feature, what)) => Err(ApiError::FeatureDisabled(feature.disabled_message(what))),
        None => Ok(()),
    }
}

/// Each part of `req` that needs a feature, with the feature it needs.
fn required_by(req: &CreateSessionRequest) -> impl Iterator<Item = (Feature, &'static str)> + '_ {
    let capabilities =
        (!req.capabilities.is_empty()).then_some((Feature::Integrations, "a session capability"));
    let oauth_binding = req
        .oauth_credential
        .is_some()
        .then_some((Feature::OAuth, "an OAuth credential binding"));
    let mints = req
        .integration_policy
        .iter()
        .flat_map(|policy| &policy.injects)
        .filter_map(|inject| inject.mint_source.as_ref())
        .map(|source| (mint_source_feature(source), "a minted inject credential"));
    capabilities.into_iter().chain(oauth_binding).chain(mints)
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

#[cfg(test)]
mod tests {
    use engram_core::types::integration::{IntegrationInject, IntegrationPolicy};

    use super::*;

    fn request() -> CreateSessionRequest {
        serde_json::from_value(serde_json::json!({ "image": "test/image:v1" }))
            .expect("minimal create request")
    }

    fn mint_inject(source: CredentialMintSource) -> IntegrationInject {
        IntegrationInject {
            hosts: vec!["api.example.com".into()],
            header_name: String::new(),
            header_template: String::new(),
            secret_ref: String::new(),
            mint_source: Some(source),
            methods: vec![],
            path_globs: vec![],
            graphql_operation: String::new(),
            graphql_field: String::new(),
        }
    }

    #[test]
    fn a_plain_dev_vm_request_needs_no_feature() {
        assert_eq!(required_by(&request()).count(), 0);
        check_create(&request()).expect("a plain request passes in every build");
    }

    #[test]
    fn capabilities_and_mint_sources_need_integrations() {
        let mut req = request();
        req.capabilities = vec!["github:contents:read".into()];
        req.integration_policy = Some(IntegrationPolicy {
            injects: vec![mint_inject(CredentialMintSource::Federated {
                connection_id: "c1".into(),
                provider: "p1".into(),
            })],
            ..Default::default()
        });
        let needs: Vec<_> = required_by(&req).map(|(f, _)| f).collect();
        assert_eq!(needs, vec![Feature::Integrations, Feature::Integrations]);
    }

    #[test]
    fn oauth_bindings_and_sources_need_oauth() {
        let mut req = request();
        req.oauth_credential = Some(engram_core::types::oauth::OAuthCredentialKey {
            subject_kind: engram_core::types::oauth::OAuthSubjectKind::User,
            subject_id: "U1".into(),
            provider: "p1".into(),
        });
        req.integration_policy = Some(IntegrationPolicy {
            injects: vec![mint_inject(CredentialMintSource::OauthConnector {
                connection_id: "c1".into(),
                provider: "p1".into(),
            })],
            ..Default::default()
        });
        let needs: Vec<_> = required_by(&req).map(|(f, _)| f).collect();
        assert_eq!(needs, vec![Feature::OAuth, Feature::OAuth]);
    }

    #[test]
    fn a_static_inject_needs_no_feature() {
        let mut req = request();
        let mut inject = mint_inject(CredentialMintSource::Federated {
            connection_id: "c1".into(),
            provider: "p1".into(),
        });
        inject.mint_source = None;
        inject.secret_ref = "token".into();
        req.integration_policy = Some(IntegrationPolicy {
            injects: vec![inject],
            ..Default::default()
        });
        assert_eq!(required_by(&req).count(), 0);
    }

    #[test]
    fn the_refusal_is_a_failed_precondition_that_names_the_feature() {
        let err = ApiError::FeatureDisabled(Feature::Integrations.disabled_message("a thing"));
        let status = crate::grpc_app::into_status(err);
        assert_eq!(status.code(), tonic::Code::FailedPrecondition);
        assert!(status.message().contains("`integrations`"));
    }
}
