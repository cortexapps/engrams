use super::{environment::stamp_committer_env, GuestConfig, Workload};
use crate::{
    boot_bundle::BootBundle,
    egress::{load_session_policy, resolve_policy_secrets, EgressPlan},
    error::ApiError,
    session_boot::BootPlan,
    session_secrets::load_session_secrets,
    state::SharedState,
    workload::image::ImageRestore,
};
use engram_core::{
    traits::SecretContext,
    types::session::{split_image_ref, SessionMode},
    Session, SessionId,
};
use std::collections::HashMap;
/// ADR 0048 C6: resolve the same boot inputs from a durable `queued` row,
/// so the queue scanner can boot a session no live request is holding.
/// Secret overrides come from the sealed `session_secrets` row. The
/// create-time prompt is NOT re-delivered here — it was enqueued to the
/// durable outbox when the session was first created (ADR 0073), so the
/// delivery driver forwards it once this boot brings the harness up.
/// Tolerant image lookup (the image may have been soft-deleted while the
/// session waited — the lineage is still pinned).
pub(crate) async fn prepare_from_row(
    state: &SharedState,
    session: &Session,
) -> Result<BootPlan, ApiError> {
    let overrides = load_session_secrets(state, session.id)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!(session_id = %session.id, error = %e,
            "prepare_from_row: secret overrides unavailable; continuing without them");
            None
        });
    // Issue #535 (a): the queued path stays tolerant of a soft-deleted image
    // (the lineage is still pinned) — the cache's `_any` fill is exactly this.
    // Propagate the cache's own error verbatim (missing row / bad manifest /
    // missing snapshot each carry a distinct message already).
    let bundle = state
        .boot_bundles
        .bundle_for(state.services.meta.as_ref(), &session.image)
        .await?;
    let integration_policy = match load_session_policy(state, session.id).await {
        Ok(policy) => policy,
        Err(error) if cfg!(feature = "integrations") => {
            tracing::warn!(session_id = %session.id, %error, "cannot load integration policy, booting without injection");
            None
        }
        Err(error) => return Err(error),
    };
    // A missing spec predates runtime pins. A read error must retry the boot.
    let (spec, harness) = state
        .services
        .meta
        .get_session_workload(session.id)
        .await
        .map_err(|e| {
            ApiError::Internal(format!(
                "runtime spec read for {} failed (retryable — refusing to boot skill-less): {e}",
                session.id
            ))
        })?;
    let (skills, apps) = spec
        .map(|rs| (rs.selected_skills, rs.apps))
        .unwrap_or_default();
    prepare_boot(
        state,
        Preparation {
            session_id: session.id,
            image: &session.image,
            bundle: &bundle,
            mode: session.mode,
            overrides: overrides.as_ref(),
            identity_env: None,
            skills: &skills,
            harness: harness.as_deref(),
            harness_mode: None,
            apps,
            policy: integration_policy,
        },
    )
    .await
}

pub(crate) struct Preparation<'a> {
    pub(crate) session_id: SessionId,
    pub(crate) image: &'a str,
    pub(crate) bundle: &'a BootBundle,
    pub(crate) mode: SessionMode,
    pub(crate) overrides: Option<&'a HashMap<String, String>>,
    pub(crate) identity_env: Option<&'a HashMap<String, String>>,
    pub(crate) skills: &'a [String],
    pub(crate) harness: Option<&'a str>,
    pub(crate) harness_mode: Option<&'a str>,
    pub(crate) apps: Vec<engram_core::types::egress::AppEndpoint>,
    pub(crate) policy: Option<engram_core::types::IntegrationPolicy>,
}

pub(crate) async fn prepare_boot(
    state: &SharedState,
    input: Preparation<'_>,
) -> Result<BootPlan, ApiError> {
    let (repo, image_tag) = split_image_ref(input.image);
    let (policy_env, secrets) = resolve_policy_secrets(
        state,
        input.policy.as_ref(),
        &SecretContext { repo, image_tag },
        input.session_id,
    )
    .await?;
    let config = &input.bundle.config;
    let mut restore_env = config.env.clone();
    restore_env.extend(policy_env);
    if let Some(overrides) = input.overrides {
        restore_env.extend(overrides.clone());
    }

    // A fresh restore does not receive the identity layer added at guest bind.
    let mut env = restore_env.clone();
    env.insert("ENGRAM_SESSION_ID".into(), input.session_id.to_string());
    if let Some(identity) = input.identity_env {
        env.extend(identity.clone());
    }
    stamp_committer_env(&state.cfg, &mut env);

    let (guest, slot, policy) = match input.selection()? {
        Selection::Plain => (GuestConfig::plain(env), None, input.policy),
        #[cfg(feature = "harness")]
        Selection::Agent { name, mode } => {
            let resolved =
                super::agent::resolve_harness(state, &name, input.session_id, mode.as_deref())
                    .await?;
            let slot = (resolved.agent.executable.clone(), resolved.mount);
            let policy = engram_core::types::merge_harness_egress(input.policy, &resolved.egress);
            (
                GuestConfig {
                    env,
                    workdir: config.workdir.clone(),
                    agent: Some(resolved.agent),
                },
                Some(slot),
                policy,
            )
        }
    };
    let mounts = crate::boot_materializer::slot_plan(state, slot, input.skills)
        .await?
        .into_mounts();
    Ok(BootPlan {
        session_id: input.session_id,
        image: ImageRestore {
            snapshot: input.bundle.base_snapshot.clone(),
            env: restore_env,
        },
        workload: Workload { mounts, guest },
        egress: EgressPlan {
            image: input.image.to_owned(),
            policy,
            secrets,
            apps: input.apps,
        },
    })
}

enum Selection {
    Plain,
    #[cfg(feature = "harness")]
    Agent {
        name: String,
        mode: Option<String>,
    },
}
impl Preparation<'_> {
    fn selection(&self) -> Result<Selection, ApiError> {
        #[cfg(not(feature = "harness"))]
        if !self.mode.is_dev_vm()
            || self.harness.is_some()
            || !self.skills.is_empty()
            || self.harness_mode.is_some()
        {
            return Err(ApiError::BadRequest(
                "agent execution is unavailable".into(),
            ));
        }
        #[cfg(feature = "harness")]
        if !self.mode.is_dev_vm() {
            return Ok(Selection::Agent {
                name: super::agent::required_name(self.harness)?.to_owned(),
                mode: self.harness_mode.map(str::to_owned),
            });
        }
        Ok(Selection::Plain)
    }
}
