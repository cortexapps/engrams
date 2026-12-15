use crate::{error::ApiError, state::SharedState};
use engram_core::{types::image::ImageConfig, Session};
use std::collections::HashMap;
#[cfg(any(feature = "harness", feature = "durability"))]
use {
    crate::{egress::resolve_policy_secrets, session_secrets::load_session_secrets},
    engram_core::{traits::SecretContext, types::session::split_image_ref},
};
/// A soft-deleted image still supplies the working directory of live sessions.
pub(crate) async fn session_image_config(
    state: &SharedState,
    session: &Session,
) -> Result<ImageConfig, ApiError> {
    let image = state
        .services
        .meta
        .get_enabled_image_any(&session.image)
        .await?
        .ok_or_else(|| {
            ApiError::Internal(format!("session image `{}` is missing", session.image))
        })?;
    Ok(image.effective_config())
}

/// Re-read rotated secrets and layer the persisted overrides before reattachment.
#[cfg(any(feature = "harness", feature = "durability"))]
pub(crate) async fn resolve_session_env(
    state: &SharedState,
    session: &Session,
    policy: Option<&engram_core::types::IntegrationPolicy>,
) -> Result<
    (
        super::GuestConfig,
        Vec<engram_core::types::egress::EgressSecretEntry>,
    ),
    ApiError,
> {
    let config = session_image_config(state, session).await?;
    let (repo, tag) = split_image_ref(&session.image);
    let secret_ctx = SecretContext {
        repo,
        image_tag: tag,
    };
    let (policy_secret_env, egress) =
        resolve_policy_secrets(state, policy, &secret_ctx, session.id).await?;
    let mut env = config.env;
    env.extend(policy_secret_env);
    if let Some(overrides) = load_session_secrets(state, session.id).await? {
        env.extend(overrides);
    }
    stamp_committer_env(&state.cfg, &mut env);
    env.insert("ENGRAM_SESSION_ID".into(), session.id.to_string());
    Ok((
        super::GuestConfig {
            env,
            workdir: config.workdir,
            process: None,
        },
        egress,
    ))
}

/// Explicit identity settings take precedence over the deployment defaults.
pub(crate) fn stamp_committer_env(
    cfg: &crate::config::CoordinatorConfig,
    env: &mut HashMap<String, String>,
) {
    let Some(email) = cfg.git_committer_email.as_ref() else {
        return;
    };
    env.entry("GIT_COMMITTER_EMAIL".into())
        .or_insert_with(|| email.clone());
    env.entry("GIT_COMMITTER_NAME".into())
        .or_insert_with(|| cfg.git_committer_name.clone());
}
