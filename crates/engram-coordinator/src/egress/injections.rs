//! Resolve credentials in policy order. Only the host receives the resulting headers.
use super::resolve_explicit_secret_ref;
use crate::{error::ApiError, state::SharedState};
use engram_core::{
    types::{
        egress::EgressInjectEntry,
        integration::{CredentialMintSource, CredentialPurpose},
        IntegrationInject, IntegrationPolicy,
    },
    SessionId,
};

pub(crate) struct ResolvedHeader {
    pub value: String,
    pub name: String,
    pub template: String,
    pub refresh: Option<(CredentialMintSource, chrono::DateTime<chrono::Utc>)>,
}

impl ResolvedHeader {
    fn bind(self, rule: &IntegrationInject, purpose: CredentialPurpose) -> EgressInjectEntry {
        let (mint_source, expires_at) = self.refresh.unzip();
        EgressInjectEntry {
            mcp_tool: rule.mcp_tool.clone(),
            secret: self.value,
            header_name: self.name,
            header_template: self.template,
            allow_hosts: rule.hosts.clone(),
            allow_host_patterns: Vec::new(),
            methods: rule.methods.clone(),
            path_globs: rule.path_globs.clone(),
            graphql_operation: rule.graphql_operation.clone(),
            graphql_field: rule.graphql_field.clone(),
            mint_source,
            expires_at,
            purpose,
        }
    }
}

/// Resolve stored entries before derived ones to preserve header precedence.
/// Capability read errors and a session value the session does not
/// hold stop the boot. Other invalid entries and unavailable credentials are
/// logged and omitted.
pub(super) async fn resolve_inject_entries(
    state: &SharedState,
    session_id: SessionId,
    integration_policy: Option<&IntegrationPolicy>,
    image: &str,
) -> Result<Vec<EgressInjectEntry>, ApiError> {
    let Some(policy) = integration_policy else {
        return Ok(vec![]);
    };
    policy
        .validate_mcp()
        .map_err(|e| ApiError::BadRequest(e.into()))?;
    let stored = policy.all_injects();
    let has_no_source = |i: &IntegrationInject| {
        i.mint_source.is_none() && i.session_value.is_none() && i.secret_ref.trim().is_empty()
    };
    let structurally_invalid = stored.clone().filter(|i| has_no_source(i)).count();
    if structurally_invalid > 0 {
        tracing::warn!(
            %session_id,
            entries = structurally_invalid,
            "integration policy carries inject entries with no mint_source, \
             session_value, or secret_ref; skipping them (policy-shape defect)",
        );
    }
    // Opened only when an entry names one, so other sessions pay no KEK call.
    let session_values = if stored.clone().any(|i| i.session_value.is_some()) {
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
    let (repo, image_tag) = engram_core::types::session::split_image_ref(image);
    let ctx = engram_core::traits::SecretContext { repo, image_tag };
    #[cfg(feature = "integrations")]
    let (derived, mut batch) =
        crate::providers::prepare_injections(state, session_id, integration_policy).await?;
    let entries = stored.clone().map(|inj| (inj, CredentialPurpose::api()));
    #[cfg(feature = "integrations")]
    let entries = entries.chain(derived.iter().map(|inj| (inj, CredentialPurpose::git())));
    let mut out = Vec::with_capacity(policy.injects.len() + policy.mcp_injects.len());
    for (inj, purpose) in entries {
        #[cfg(not(feature = "integrations"))]
        if inj.mint_source.is_some() {
            return Err(ApiError::BadRequest(
                "credential providers are unavailable".into(),
            ));
        }
        #[cfg(feature = "integrations")]
        if let Some(source) = inj.mint_source.as_ref() {
            if let Some(header) = batch.resolve(inj, source, &purpose).await {
                out.push(header.bind(inj, purpose));
            }
            continue;
        }
        let value = if let Some(key) = &inj.session_value {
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
            secret.to_string()
        } else if !inj.secret_ref.trim().is_empty() {
            // Static secret: value from the SecretStore, header from the config.
            match resolve_explicit_secret_ref(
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
            }
        } else {
            continue;
        };
        let header = ResolvedHeader {
            value,
            name: inj.header_name.clone(),
            template: inj.header_template.clone(),
            refresh: None,
        };
        out.push(header.bind(inj, purpose));
    }
    if out
        .iter()
        .filter(|i| !i.mcp_tool.is_empty() && !i.secret.is_empty())
        .count()
        != policy.mcp_injects.len()
    {
        return Err(ApiError::Unavailable("MCP credential unavailable".into()));
    }
    Ok(out)
}
