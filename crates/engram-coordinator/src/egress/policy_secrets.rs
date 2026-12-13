//! Resolve policy secrets before composing the restore environment.
use crate::{error::ApiError, state::SharedState};
use engram_core::{traits::SecretContext, SessionId};
use std::collections::HashMap;

/// Literal values enter the environment. Broker values stay behind placeholders.
/// A missing policy secret or a store error blocks launch and resume.
pub(crate) async fn resolve_policy_secrets(
    state: &SharedState,
    policy: Option<&engram_core::types::IntegrationPolicy>,
    ctx: &SecretContext<'_>,
    session: SessionId,
) -> Result<
    (
        HashMap<String, String>,
        Vec<engram_core::types::egress::EgressSecretEntry>,
    ),
    ApiError,
> {
    let mut env: HashMap<String, String> = HashMap::new();
    let mut entries: Vec<engram_core::types::egress::EgressSecretEntry> = Vec::new();
    let Some(policy) = policy else {
        return Ok((env, entries));
    };
    let resolved = futures::future::join_all(policy.secrets.iter().map(|s| async move {
        let result =
            resolve_explicit_secret_ref(state.services.secrets.as_ref(), ctx, &s.secret_ref, false)
                .await;
        (s, result)
    }))
    .await;
    for (s, result) in resolved {
        let value = result
            .map_err(|e| ApiError::Internal(format!("policy secret resolution: {e}")))?
            .ok_or_else(|| {
                ApiError::Internal(format!("policy secret {} is not configured", s.env_var))
            })?;
        install_policy_secret(&mut env, &mut entries, s, value, session);
    }
    Ok((env, entries))
}

/// Resolve a persisted policy/capture ref through both supported lookup shapes:
/// the ref remains the logical name for the org-secret backend, and is also
/// carried in `SecretSchema.ref` for deployment backends such as GCP SM.
pub(crate) async fn resolve_explicit_secret_ref(
    secrets: &dyn engram_core::traits::SecretStore,
    ctx: &SecretContext<'_>,
    secret_ref: &str,
    required: bool,
) -> Result<Option<String>, engram_core::SecretError> {
    // An empty ref is persistent config state ("not configured"), not
    // a lookup to attempt: the GCP backend would render it as
    // `projects/<p>/secrets//versions/latest` and 400 on every call,
    // which makes a deterministic defect look transient.
    if secret_ref.trim().is_empty() {
        return Ok(None);
    }
    let schema = engram_core::types::image::SecretSchema {
        r#ref: Some(secret_ref.to_string()),
        required,
        ..Default::default()
    };
    secrets.get(ctx, secret_ref, &schema).await
}

/// Pure: install one resolved secret value into the env (`literal`) or as a
/// broker placeholder + egress entry. The placeholder written to the env is the
/// SAME string put on the entry (built once here), so broker substitution
/// authenticates by construction.
fn install_policy_secret(
    env: &mut HashMap<String, String>,
    entries: &mut Vec<engram_core::types::egress::EgressSecretEntry>,
    secret: &engram_core::types::IntegrationSecret,
    value: String,
    session: SessionId,
) {
    match secret.mode {
        engram_core::types::image::SecretMode::Literal => {
            env.insert(secret.env_var.clone(), value);
        }
        engram_core::types::image::SecretMode::Broker => {
            let placeholder = format!(
                "engram_ph_{}_{}",
                session.as_uuid().simple(),
                short_hash(&secret.env_var),
            );
            env.insert(secret.env_var.clone(), placeholder.clone());
            entries.push(engram_core::types::egress::EgressSecretEntry {
                placeholder,
                real_value: value,
                allow_hosts: secret.allow_hosts.clone(),
                allow_host_patterns: secret.allow_host_patterns.clone(),
            });
        }
    }
}

fn short_hash(s: &str) -> String {
    // Stable 8-char tag of `s`, just for placeholder uniqueness. Not
    // a security primitive — placeholders aren't sensitive.
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    format!("{:08x}", h.finish() & 0xffff_ffff)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct ExplicitRefStore;

    #[async_trait::async_trait]
    impl engram_core::traits::SecretStore for ExplicitRefStore {
        async fn get(
            &self,
            _ctx: &SecretContext<'_>,
            name: &str,
            schema: &engram_core::types::SecretSchema,
        ) -> Result<Option<String>, engram_core::SecretError> {
            assert_eq!(name, "gcp-sm://projects/p/secrets/cache/versions/latest");
            assert_eq!(schema.r#ref.as_deref(), Some(name));
            assert!(!schema.required);
            Ok(Some("resolved-value".into()))
        }
    }

    #[tokio::test]
    async fn profile_secret_resolution_passes_explicit_ref_to_backend() {
        let ctx = SecretContext {
            repo: "example/project",
            image_tag: "test",
        };
        let value = resolve_explicit_secret_ref(
            &ExplicitRefStore,
            &ctx,
            "gcp-sm://projects/p/secrets/cache/versions/latest",
            false,
        )
        .await
        .unwrap();
        assert_eq!(value.as_deref(), Some("resolved-value"));
    }

    struct PanicStore;

    #[async_trait::async_trait]
    impl engram_core::traits::SecretStore for PanicStore {
        async fn get(
            &self,
            _ctx: &SecretContext<'_>,
            name: &str,
            _schema: &engram_core::types::SecretSchema,
        ) -> Result<Option<String>, engram_core::SecretError> {
            panic!("an empty ref must never reach the secret store (got {name:?})");
        }
    }

    /// An empty `secret_ref` sent to the GCP backend becomes
    /// `projects/<p>/secrets//versions/latest` and 400s on every call —
    /// a persistent config defect that reads as a transient failure.
    /// An empty ref is "not configured": it
    /// resolves to `None` with ZERO store calls.
    #[tokio::test]
    async fn empty_secret_ref_is_not_configured_never_a_store_call() {
        let ctx = SecretContext {
            repo: "example/project",
            image_tag: "test",
        };
        for empty in ["", "   ", "\t"] {
            let value = resolve_explicit_secret_ref(&PanicStore, &ctx, empty, false)
                .await
                .unwrap();
            assert_eq!(value, None);
        }
    }

    /// ADR 0057: broker substitution authenticates only because the placeholder
    /// `install_policy_secret` writes into the guest env is the SAME string it
    /// puts on the egress entry the proxy substitutes against. Built once in one
    /// function now (no longer split across modules), but locked here regardless.
    /// The proxy half (placeholder → real_value on an allowed host) is covered by
    /// `engram-egress-proxy/tests/intercept_e2e.rs`.
    #[test]
    fn broker_policy_secret_env_placeholder_matches_egress_entry() {
        use engram_core::types::{image::SecretMode, IntegrationSecret};
        let session = SessionId::new();

        // Broker: env carries a placeholder (never the real value); the egress
        // entry carries the SAME placeholder + the real value + allow_hosts.
        let broker = IntegrationSecret {
            secret_ref: "openai-key".into(),
            env_var: "OPENAI_API_KEY".into(),
            mode: SecretMode::Broker,
            allow_hosts: vec!["api.openai.com".into()],
            allow_host_patterns: vec![],
        };
        let mut env = HashMap::new();
        let mut entries = Vec::new();
        install_policy_secret(
            &mut env,
            &mut entries,
            &broker,
            "sk-real-value".into(),
            session,
        );
        let env_ph = env.get("OPENAI_API_KEY").expect("placeholder injected");
        assert_ne!(
            env_ph, "sk-real-value",
            "broker must not leak the real value into env"
        );
        assert!(env_ph.starts_with("engram_ph_"));
        assert_eq!(entries.len(), 1);
        assert_eq!(
            &entries[0].placeholder, env_ph,
            "the proxy's substitution target must equal the env placeholder"
        );
        assert_eq!(entries[0].real_value, "sk-real-value");
        assert_eq!(entries[0].allow_hosts, vec!["api.openai.com".to_string()]);

        // Literal: env carries the real value; no egress entry (the guest holds it).
        let literal = IntegrationSecret {
            secret_ref: "db-url".into(),
            env_var: "DATABASE_URL".into(),
            mode: SecretMode::Literal,
            allow_hosts: vec![],
            allow_host_patterns: vec![],
        };
        let mut env_lit = HashMap::new();
        let mut entries_lit = Vec::new();
        install_policy_secret(
            &mut env_lit,
            &mut entries_lit,
            &literal,
            "postgres://x".into(),
            session,
        );
        assert_eq!(env_lit.get("DATABASE_URL").unwrap(), "postgres://x");
        assert!(
            entries_lit.is_empty(),
            "literal secrets produce no egress entry"
        );
    }
}
