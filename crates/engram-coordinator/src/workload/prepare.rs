use super::{environment::stamp_committer_env, GuestConfig, Workload};
use crate::{
    boot_bundle::BootBundle,
    egress::{load_session_policy, resolve_policy_secrets, CreateCredentialPolicy, EgressPlan},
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

/// Controls the missing guest IP case only. A failed read can hide a retained deny.
const CREATE_CREDENTIALS: CreateCredentialPolicy = if crate::admission::FLEET.integrations {
    CreateCredentialPolicy::AllowDegraded
} else {
    CreateCredentialPolicy::RequireHeaderIp
};

/// The queued image stays pinned after soft deletion. The outbox owns the first prompt.
pub(crate) async fn prepare_from_row(
    state: &SharedState,
    session: &Session,
) -> Result<BootPlan, ApiError> {
    let overrides = load_session_secrets(state, session.id).await?;
    let bundle = state
        .boot_bundles
        .bundle_for(state.services.meta.as_ref(), &session.image)
        .await?;
    let integration_policy = load_session_policy(state, session.id).await?;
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
    let (boot, _) = prepare_boot(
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
    .await?;
    Ok(boot)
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
) -> Result<
    (
        BootPlan,
        Option<engram_core::types::managed_bridge::ManagedHarnessLaunch>,
    ),
    ApiError,
> {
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

    let (guest, slot, policy, launch) = match input.selection()? {
        Selection::Plain => (GuestConfig::plain(env), None, input.policy, None),
        #[cfg(feature = "harness")]
        Selection::Agent { name, mode } => {
            let resolved =
                super::agent::resolve_harness(state, &name, input.session_id, mode.as_deref())
                    .await?;
            let slot = resolved.mount;
            let policy =
                engram_core::types::merge_harness_egress(input.policy, &resolved.descriptor.egress);
            (
                GuestConfig {
                    env,
                    workdir: config.workdir.clone(),
                    process: Some(resolved.process),
                },
                Some(slot),
                policy,
                Some(engram_core::types::managed_bridge::ManagedHarnessLaunch {
                    descriptor: resolved.descriptor,
                    workdir: config.workdir.clone(),
                }),
            )
        }
    };
    let mounts = super::mounts::resolve_mounts(state, slot, input.skills).await?;
    Ok((
        BootPlan {
            session_id: input.session_id,
            image: ImageRestore {
                snapshot: input.bundle.base_snapshot.clone(),
                env: restore_env,
            },
            workload: Workload { mounts, guest },
            egress: EgressPlan {
                credentials: CREATE_CREDENTIALS,
                image: input.image.to_owned(),
                policy,
                secrets,
                apps: input.apps,
            },
        },
        launch,
    ))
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

#[test]
fn only_integrations_can_degrade_without_a_guest_ip() {
    assert_eq!(
        matches!(CREATE_CREDENTIALS, CreateCredentialPolicy::AllowDegraded),
        cfg!(feature = "integrations")
    );
}
