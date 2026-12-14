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

pub(crate) const MANAGED: bool = FLEET.durability && FLEET.harness && FLEET.integrations;

pub(crate) async fn check_managed_boot(
    state: &SharedState,
    id: engram_core::SessionId,
    allow_started: bool,
) -> Result<(), ApiError> {
    match state.services.meta.managed_boot_open(id).await? {
        None => Ok(()),
        Some(true) if MANAGED && allow_started => Ok(()),
        _ => Err(ApiError::Unavailable(
            "managed session requires its registered boot authority".into(),
        )),
    }
}

fn validate_policy(policy: Option<&IntegrationPolicy>) -> Result<(), ApiError> {
    let Some(policy) = policy else { return Ok(()) };
    if !MANAGED && policy.managed_deny.is_some() {
        return Err(ApiError::BadRequest(
            "managed network policy is unavailable".into(),
        ));
    }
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
    if !MANAGED && (req.mcp_creation.is_some() || req.managed_creation.is_some()) {
        return Err(ApiError::BadRequest(
            "managed sessions are unavailable".into(),
        ));
    }
    if req.mcp_creation.is_some()
        && (!matches!(req.selected_harness.as_deref(), Some("claude" | "codex"))
            || req.mode != engram_core::types::SessionMode::Agent)
    {
        return Err(ApiError::BadRequest(
            "external write policy requires a supported agent harness".into(),
        ));
    }
    if let Some(managed) = &req.managed_creation {
        if req.requested_session_id != Some(managed.identity.session_id)
            || req.mcp_creation.as_ref() != Some(&managed.identity.policy)
        {
            return Err(ApiError::BadRequest(
                "managed creation identity mismatch".into(),
            ));
        }
    }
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
    if MANAGED {
        return Ok(());
    }
    let meta = &state.services.meta;
    // Held managed reservations are deliberately absent from the placement queue.
    if meta.has_live_managed_creations().await? {
        return Err(ApiError::Conflict(
            "stored managed sessions require durability, harness and integrations".into(),
        ));
    }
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
        if !FLEET.integrations
            && (meta.get_session_oauth_binding(s.id).await?.is_some()
                || !meta.get_session_capabilities(s.id).await?.is_empty())
        {
            return Err(ApiError::Conflict(
                "stored session requires integrations".into(),
            ));
        }
        validate_policy(load_session_policy(state, s.id).await?.as_ref())?;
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

#[cfg(test)]
#[cfg(not(any(feature = "durability", feature = "harness", feature = "integrations")))]
mod stored_tests {
    use super::*;
    use engram_core::{session::SessionMode, BindingDisposition, SandboxId, SessionSpec};
    use std::sync::Arc;

    async fn check_adoption(state: SharedState) {
        let meta = &state.services.meta;
        // Managed reservations can exist before a boot intent or host assignment.
        engram_testkit::operator::publish_empty(meta.as_ref()).await;
        let held = engram_core::SessionId::from(state.services.entropy.uuid());
        let write_set = engram_testkit::operator::managed_creation_ws(held);
        meta.reserve_and_persist_create(write_set, &[], 0)
            .await
            .unwrap();
        assert!(meta.list_queued_sessions_fifo().await.unwrap().is_empty());
        assert!(
            matches!(check_stored(&state).await, Err(ApiError::Conflict(message)) if message.contains("managed sessions"))
        );
        meta.transition_session(
            held,
            SessionState::Failed,
            BindingDisposition::RequireUnbound,
        )
        .await
        .unwrap();
        check_stored(&state).await.unwrap();

        let create = |mode| {
            meta.create_session(SessionSpec {
                image: "test:v1".into(),
                mode,
            })
        };
        let id = create(SessionMode::DevVm).await.unwrap();
        meta.transition_session_created(id, SandboxId::from(state.services.entropy.uuid()))
            .await
            .unwrap();
        meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
            .await
            .unwrap();
        check_stored(&state).await.unwrap();

        let agent = create(SessionMode::Agent).await.unwrap();
        assert!(
            matches!(check_stored(&state).await, Err(ApiError::Conflict(message)) if message.contains("agent execution"))
        );
        meta.transition_session(agent, SessionState::Failed, BindingDisposition::Detach)
            .await
            .unwrap();
        check_stored(&state).await.unwrap();

        meta.transition_session(id, SessionState::Idle, BindingDisposition::Detach)
            .await
            .unwrap();
        assert!(
            matches!(check_stored(&state).await, Err(ApiError::Conflict(message)) if message.contains("durability"))
        );
        assert_eq!(
            meta.get_session(id).await.unwrap().status,
            SessionState::Idle
        );
    }

    #[tokio::test]
    async fn check_stored_sim() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        check_adoption(crate::test_support::sim_state(meta, clock)).await;
    }

    #[tokio::test]
    #[ignore = "requires ENGRAM_TEST_DATABASE_URL"]
    async fn check_stored_postgres() {
        let db = engram_testkit::pg::fresh_db().await.expect("test database");
        let clock = engram_sim::ManualClock::new();
        let store = db
            .store
            .with_clock(clock.clone())
            .with_entropy(Arc::new(engram_sim::SimEntropy::seeded(1)));
        check_adoption(crate::test_support::sim_state(Arc::new(store), clock)).await;
    }

    fn minimal_coordinator(url: &str, path: &std::path::Path) -> tokio::process::Command {
        let binary =
            std::env::var("ENGRAM_TEST_COORDINATOR_BIN").expect("minimal coordinator path");
        let mut cmd = tokio::process::Command::new(binary);
        cmd.kill_on_drop(true)
            .env_clear()
            .env("DATABASE_URL", url)
            .env("ENGRAM_LOCAL_PATH", path)
            .env("ENGRAM_MAX_LIFETIME_SECS", "60")
            .env(
                "ENGRAM_KEK_MASTER_KEY",
                "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            )
            .env("ENGRAM_AUTH_TOKENS", "test")
            .env("ENGRAM_APP_GRPC_TOKENS", "test")
            .env("ENGRAM_METRICS_ADDR", "127.0.0.1:0")
            .env("ENGRAM_APP_GRPC_ADDR", "127.0.0.1:0")
            .env("ENGRAM_BIND_ADDR", "127.0.0.1:0");
        cmd
    }

    #[tokio::test]
    #[ignore = "requires ENGRAM_TEST_DATABASE_URL and a standalone minimal coordinator"]
    async fn minimal_binary_rejects_an_agent_database() {
        let db = engram_testkit::pg::fresh_db().await.expect("test database");
        use engram_core::traits::MetadataStore;
        let id = db
            .store
            .create_session(SessionSpec {
                image: "test:v1".into(),
                mode: SessionMode::Agent,
            })
            .await
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = minimal_coordinator(&db.url, dir.path());
        let output = tokio::time::timeout(std::time::Duration::from_secs(20), cmd.output())
            .await
            .expect("admission must finish during startup")
            .unwrap();
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success());
        assert!(
            error.contains("stored session requires agent execution"),
            "{error}"
        );
        assert_eq!(
            db.store.get_session(id).await.unwrap().status,
            SessionState::Pending
        );
    }

    #[tokio::test]
    #[ignore = "requires ENGRAM_TEST_DATABASE_URL and a standalone minimal coordinator"]
    async fn minimal_binary_expires_a_session_after_restart() {
        use engram_core::traits::MetadataStore;
        let db = engram_testkit::pg::fresh_db().await.expect("test database");
        let store = db
            .store
            .with_clock(engram_sim::SimClock::at(chrono::DateTime::UNIX_EPOCH));
        let id = store
            .create_session(SessionSpec {
                image: "test:v1".into(),
                mode: SessionMode::DevVm,
            })
            .await
            .unwrap();
        store
            .transition_session_created(id, SandboxId::new())
            .await
            .unwrap();
        store
            .transition_session(id, SessionState::Active, BindingDisposition::Retain)
            .await
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let started = store
            .get_session(id)
            .await
            .unwrap()
            .first_active_at
            .unwrap();
        let mut child = minimal_coordinator(&db.url, dir.path()).spawn().unwrap();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(20), async {
            loop {
                let row = store.get_session(id).await.unwrap();
                if row.status.is_terminal() {
                    return row;
                }
                assert!(
                    child.try_wait().unwrap().is_none(),
                    "coordinator exited before expiry"
                );
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("session did not expire");
        child.kill().await.unwrap();
        assert_eq!(ended.status, SessionState::Completed);
        assert_eq!(ended.first_active_at, Some(started));
        assert!(ended.terminated_at.is_some());
        assert!(ended.sandbox_id.is_none());
    }
}
