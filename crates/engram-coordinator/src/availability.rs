//! Resolve the current binding after any permitted recovery.
use crate::{error::ApiError, state::SharedState};
use engram_core::{SandboxId, SessionId};

#[derive(Clone, Copy)]
pub(crate) enum WakePolicy {
    NoWake,
    AllowWake,
}

pub(crate) const EXEC_UNBOUND: &str =
    "session has no live sandbox — create a new session or resume from snapshot";

/// The returned ID is a routing decision. The host still checks the binding.
pub(crate) async fn acquire_live_sandbox(
    state: &SharedState,
    id: SessionId,
    wake: WakePolicy,
    missing: &'static str,
) -> Result<SandboxId, ApiError> {
    match wake {
        #[cfg(feature = "durability")]
        WakePolicy::AllowWake => crate::durability::wake_session(state, id).await?,
        // No-wake exec uses the current binding without driving recovery.
        #[cfg(feature = "durability")]
        WakePolicy::NoWake => {}
        #[cfg(not(feature = "durability"))]
        WakePolicy::AllowWake | WakePolicy::NoWake => {
            crate::ephemeral::require_live(state, id).await?
        }
    }
    state
        .resolve_sandbox(id)
        .await
        .ok_or_else(|| ApiError::Conflict(missing.into()))
}

/// Publish the generation only after the database commits the binding.
pub(crate) async fn bind_session_generation(
    state: &SharedState,
    id: SessionId,
    sandbox_id: SandboxId,
    binding_epoch: u64,
) -> Result<(), ApiError> {
    state
        .services
        .host
        .bind_session(id, sandbox_id, binding_epoch)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use engram_core::{BindingDisposition, MetadataStore, SessionSpec, SessionState};
    use std::sync::Arc;

    #[tokio::test]
    async fn no_wake_preserves_binding_semantics_without_scheduling_recovery() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(7)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock);
        let id = meta
            .create_session(SessionSpec {
                image: "example:v1".into(),
                mode: engram_core::session::SessionMode::DevVm,
            })
            .await
            .unwrap();
        let sandbox = SandboxId::new();
        meta.transition_session_created(id, sandbox).await.unwrap();
        let created = acquire_live_sandbox(&state, id, WakePolicy::NoWake, EXEC_UNBOUND).await;
        #[cfg(feature = "durability")]
        assert_eq!(created.unwrap(), sandbox);
        #[cfg(not(feature = "durability"))]
        assert!(matches!(created, Err(ApiError::Conflict(_))));
        meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
            .await
            .unwrap();
        for policy in [WakePolicy::NoWake, WakePolicy::AllowWake] {
            assert_eq!(
                acquire_live_sandbox(&state, id, policy, EXEC_UNBOUND)
                    .await
                    .unwrap(),
                sandbox
            );
        }
        meta.transition_session(id, SessionState::Completed, BindingDisposition::Detach)
            .await
            .unwrap();
        let error = acquire_live_sandbox(&state, id, WakePolicy::NoWake, EXEC_UNBOUND)
            .await
            .unwrap_err();
        assert!(matches!(error, ApiError::Conflict(_)));
        assert!(meta.with_db(|db| db.session_ops.is_empty()));
    }
}
