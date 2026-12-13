//! Check workload requirements before admission and before adopting stored sessions.
use crate::{
    api::sessions::CreateSessionRequest,
    egress::load_session_policy,
    error::ApiError,
    lifecycle::{Lifecycle, SessionLifecycle},
    state::SharedState,
};
use engram_core::{
    types::{session::QueueOrigin, IntegrationPolicy},
    SessionState,
};

pub(crate) const FLEET: engram_protocol::heartbeat::FleetCapabilities =
    engram_protocol::heartbeat::FleetCapabilities {
        durability: Lifecycle::DURABLE,
        harness: cfg!(feature = "harness"),
        integrations: cfg!(feature = "integrations"),
    };

fn validate_policy(policy: Option<&IntegrationPolicy>) -> Result<(), ApiError> {
    let Some(policy) = policy else { return Ok(()) };
    if !FLEET.integrations
        && (policy
            .injects
            .iter()
            .any(|entry| entry.mint_source.is_some() || entry.session_value.is_none())
            || !policy.secrets.is_empty()
            || !policy.tunnels.is_empty()
            || !policy.observes.is_empty()
            || !policy.guest_services.is_empty())
    {
        return Err(ApiError::BadRequest(
            "credential providers are unavailable".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_create(
    req: &CreateSessionRequest,
    has_agent_env: bool,
) -> Result<(), ApiError> {
    if !FLEET.harness
        && (!req.mode.is_dev_vm()
            || req.selected_harness.is_some()
            || !req.selected_skills.is_empty()
            || req.prompt.is_some()
            || req.harness_mode.is_some()
            || has_agent_env)
    {
        return Err(ApiError::BadRequest(
            "agent execution is unavailable".into(),
        ));
    }
    if !FLEET.integrations && (req.oauth_credential.is_some() || !req.capabilities.is_empty()) {
        return Err(ApiError::BadRequest(
            "credential providers are unavailable".into(),
        ));
    }
    validate_policy(req.integration_policy.as_ref())
}

pub(crate) async fn check_stored(state: &SharedState) -> Result<(), ApiError> {
    if FLEET.durability && FLEET.harness && FLEET.integrations {
        return Ok(());
    }
    let meta = &state.services.meta;
    let mut sessions = meta.list_active_sessions().await?;
    sessions.extend(meta.list_host_lost_sessions().await?);
    for queued in meta.list_queued_sessions_fifo().await? {
        if !FLEET.durability && queued.origin == QueueOrigin::Resume {
            return Err(ApiError::Conflict(
                "queued resume requires durability".into(),
            ));
        }
        sessions.push(queued.session);
    }
    for s in sessions {
        if !FLEET.durability
            && (matches!(
                s.status,
                SessionState::Idle
                    | SessionState::Evicting
                    | SessionState::Parked
                    | SessionState::Evacuating
            ) || (s.status == SessionState::Active && s.first_active_at.is_none())
                || s.park_rung != 0
                || meta.latest_snapshot_for_session(s.id).await?.is_some())
        {
            return Err(ApiError::Conflict(
                "stored session requires durability or has no activation time".into(),
            ));
        }
        #[cfg(not(feature = "harness"))]
        {
            let incompatible =
                || ApiError::Conflict("stored session requires agent execution".into());
            if !s.mode.is_dev_vm() {
                return Err(incompatible());
            }
            let (spec, harness) = meta.get_session_workload(s.id).await?;
            if harness.is_some() || spec.is_some_and(|spec| !spec.selected_skills.is_empty()) {
                return Err(incompatible());
            }
        }
        if !FLEET.integrations {
            if meta.get_session_oauth_binding(s.id).await?.is_some()
                || !meta.get_session_capabilities(s.id).await?.is_empty()
            {
                return Err(ApiError::Conflict(
                    "stored session requires integrations".into(),
                ));
            }
            validate_policy(load_session_policy(state, s.id).await?.as_ref())?;
        }
    }
    Ok(())
}

#[cfg(all(test, not(feature = "integrations")))]
mod tests {
    use super::*;
    #[cfg(not(feature = "harness"))]
    #[tokio::test]
    async fn reject_unavailable_work_before_reserving_a_session() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            std::sync::Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock);
        for raw in [
            serde_json::json!({"image":"example:v1","mode":"agent"}),
            serde_json::json!({"image":"example:v1","mode":"dev_vm","selected_skills":["extra"]}),
            serde_json::json!({"image":"example:v1","mode":"dev_vm","capabilities":["example:read"]}),
        ] {
            let req: CreateSessionRequest = serde_json::from_value(raw).unwrap();
            let result =
                crate::api::sessions::create_session_core(&state, Default::default(), req, None)
                    .await;
            assert!(matches!(result, Err(ApiError::BadRequest(_))));
            assert!(meta.with_db(|db| db.sessions.is_empty() && db.session_ops.is_empty()));
        }
    }

    #[test]
    fn caller_credentials_do_not_require_providers() {
        let mut policy = IntegrationPolicy::default();
        let mut entry: engram_core::types::IntegrationInject =
            serde_json::from_value(serde_json::json!({
                "hosts": ["example.test"],
                "header_name": "Authorization",
                "header_template": "{}",
                "session_value": "TOKEN"
            }))
            .unwrap();
        policy.injects.push(entry.clone());
        validate_policy(Some(&policy)).unwrap();
        entry.session_value = None;
        entry.secret_ref = "external".into();
        policy.injects.push(entry);
        assert!(validate_policy(Some(&policy)).is_err());
    }
}
