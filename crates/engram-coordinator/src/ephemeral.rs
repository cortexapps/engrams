//! Ephemeral sessions keep their original VM until teardown.
use crate::{state::SharedState, CoordinatorError};
use chrono::TimeDelta;
use engram_core::{types::session_op::OpKind, SessionId, SessionState};

pub struct EphemeralLifecycle {
    maximum_lifetime: TimeDelta,
}

impl EphemeralLifecycle {
    pub fn from_env() -> Result<Self, CoordinatorError> {
        std::env::var("ENGRAM_MAX_LIFETIME_SECS")
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|v| *v > 0)
            .and_then(TimeDelta::try_seconds)
            .map(|maximum_lifetime| Self { maximum_lifetime })
            .ok_or_else(|| {
                CoordinatorError::Config(
                    "ENGRAM_MAX_LIFETIME_SECS must be a positive duration for ephemeral sessions"
                        .into(),
                )
            })
    }
}

fn spawn(state: SharedState, limit: TimeDelta) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut timer = engram_core::periodic(std::time::Duration::from_secs(5));
        loop {
            timer.tick().await;
            if let Err(error) = run_once(&state, limit).await {
                tracing::error!(%error,"ephemeral session scan failed");
            }
        }
    })
}

async fn run_once(state: &SharedState, limit: TimeDelta) -> Result<(), engram_core::MetaError> {
    let now = state.services.clock.now_utc();
    let meta = &state.services.meta;
    let mut due = meta
        .sessions_due_for_teardown(
            now.checked_sub_signed(limit)
                .unwrap_or(chrono::DateTime::<chrono::Utc>::MIN_UTC),
        )
        .await?;
    due.sort_unstable();
    for id in due {
        if let Err(error) = crate::session_ops::enqueue(
            state,
            id,
            OpKind::Destroy,
            serde_json::json!({}),
            Some("destroy"),
        )
        .await
        {
            tracing::error!(%id,%error,"could not enqueue session teardown");
        }
    }
    Ok(())
}

impl crate::lifecycle::SessionLifecycle for EphemeralLifecycle {
    const DURABLE: bool = false;

    fn start_retirement(self, state: &SharedState) {
        spawn(state.clone(), self.maximum_lifetime);
        spawn_retirement(state.clone());
    }

    async fn host_loss_target(
        _: &dyn engram_core::traits::MetadataStore,
        _: SessionId,
    ) -> Option<SessionState> {
        Some(SessionState::Dead)
    }

    async fn ensure_available(
        state: &SharedState,
        id: SessionId,
        _: crate::availability::WakePolicy,
    ) -> Result<(), crate::error::ApiError> {
        let session = state.services.meta.get_session(id).await?;
        if session.status == SessionState::Active && session.sandbox_id.is_some() {
            Ok(())
        } else {
            Err(crate::error::ApiError::Conflict(
                "session has no live VM".into(),
            ))
        }
    }
}

async fn retire_once(state: &SharedState) -> Result<(), engram_core::MetaError> {
    for host in state.services.meta.list_retiring_hosts().await? {
        crate::retirement::grant_if_empty(state, host.id).await?;
    }
    Ok(())
}

fn spawn_retirement(state: SharedState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut timer = engram_core::periodic(std::time::Duration::from_secs(10));
        loop {
            timer.tick().await;
            if let Err(error) = retire_once(&state).await {
                tracing::error!(%error,"retirement scan failed");
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use engram_core::{
        session::SessionMode, traits::MetadataStore, BindingDisposition, SandboxId, SessionSpec,
    };
    use std::{sync::Arc, time::Duration};

    #[tokio::test]
    async fn only_the_original_live_vm_is_available() {
        use crate::{availability::WakePolicy, lifecycle::SessionLifecycle};
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(2)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock);
        let id = meta
            .create_session(SessionSpec {
                image: "example:v1".into(),
                mode: SessionMode::DevVm,
            })
            .await
            .unwrap();
        meta.transition_session_created(id, SandboxId::new())
            .await
            .unwrap();
        for wake in [WakePolicy::NoWake, WakePolicy::AllowWake] {
            assert!(matches!(
                EphemeralLifecycle::ensure_available(&state, id, wake).await,
                Err(crate::ApiError::Conflict(_))
            ));
        }
        meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
            .await
            .unwrap();
        EphemeralLifecycle::ensure_available(&state, id, WakePolicy::AllowWake)
            .await
            .unwrap();
        assert_eq!(
            EphemeralLifecycle::host_loss_target(meta.as_ref(), id).await,
            Some(SessionState::Dead)
        );
        assert!(meta.with_db(|db| db.session_ops.is_empty()));
    }

    #[tokio::test]
    async fn expiry_survives_restart_and_concurrent_scans() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock.clone());
        let id = meta
            .create_session(SessionSpec {
                image: "example:v1".into(),
                mode: SessionMode::DevVm,
            })
            .await
            .unwrap();
        let limit = TimeDelta::seconds(10);
        clock.advance(Duration::from_secs(60));
        meta.transition_session_created(id, SandboxId::new())
            .await
            .unwrap();
        meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
            .await
            .unwrap();
        let started = state.services.clock.now_utc();
        clock.advance(Duration::from_secs(9));
        run_once(&state, limit).await.unwrap();
        assert!(meta.with_db(|db| db.session_ops.is_empty()));
        let restarted = crate::test_support::sim_state(meta.clone(), clock.clone());
        clock.advance(Duration::from_secs(1));
        let (a, b) = tokio::join!(run_once(&state, limit), run_once(&restarted, limit));
        a.unwrap();
        b.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !meta.get_session(id).await.unwrap().status.is_terminal() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let ended = state.services.clock.now_utc();
        clock.advance(Duration::from_secs(10));
        run_once(&restarted, limit).await.unwrap();
        let session = meta.get_session(id).await.unwrap();
        assert_eq!(session.first_active_at, Some(started));
        assert_eq!(session.terminated_at, Some(ended));
        assert!(session.sandbox_id.is_none());
        assert_eq!(
            meta.with_db(|db| db
                .session_ops
                .values()
                .map(|op| op.kind)
                .collect::<Vec<_>>()),
            vec![OpKind::Destroy]
        );
    }
}
