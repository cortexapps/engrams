//! Administrative controls for durable sessions.
use axum::extract::{Path, State};
use axum::Json;
use serde::Serialize;

use engram_core::traits::SessionFence;
use engram_core::SessionId;

use crate::error::ApiError;
use crate::state::SharedState;

#[derive(Serialize)]
pub struct EvictIdleResponse {
    pub session_id: SessionId,
    pub status: &'static str,
}

pub(crate) async fn evict_idle_core(
    state: &SharedState,
    session_id: SessionId,
) -> Result<EvictIdleResponse, ApiError> {
    let session = state.services.meta.get_session(session_id).await?;
    if !matches!(session.status, engram_core::types::SessionState::Active) {
        return Err(ApiError::Conflict(format!(
            "evict-idle only supported for Active sessions (got {})",
            session.status.as_str(),
        )));
    }
    let Some(sandbox_id) = session.sandbox_id else {
        return Err(ApiError::Conflict(format!(
            "session {session_id} has no bound sandbox",
        )));
    };

    // ADR 0079: enqueue the evict verb (parking allowed — this is the
    // faithful stand-in for "the session went idle") and observe the op.
    let observed = crate::durability::enqueue_and_observe_evict(state, session_id, true).await?;
    let status = match observed {
        crate::durability::ObservedEvict::ParkedPaused => "parked (paused in place)",
        crate::durability::ObservedEvict::EvictedSettling => {
            "evicting (capture landed; settling to idle via the heartbeat reconcile)"
        }
        crate::durability::ObservedEvict::Idle => "idle",
    };
    tracing::info!(
        %session_id,
        %sandbox_id,
        ?observed,
        "admin evict-idle: evict op completed",
    );

    Ok(EvictIdleResponse { session_id, status })
}

// Pause and resume freeze or unfreeze the guest in place. Session state does not change.
// The HTTP adapters serve orchestrators that do not call the app-gRPC methods.
// Remove them only after no deployed or rollback-target orchestrator calls them.

#[derive(Serialize)]
pub struct PauseResumeResponse {
    pub session_id: SessionId,
    pub note: &'static str,
}

/// HTTP compatibility adapter for in-place pause.
pub async fn pause_session(
    State(state): State<SharedState>,
    Path(session_id): Path<SessionId>,
) -> Result<Json<PauseResumeResponse>, ApiError> {
    pause_session_core(&state, session_id).await.map(Json)
}

pub(crate) async fn pause_session_core(
    state: &SharedState,
    session_id: SessionId,
) -> Result<PauseResumeResponse, ApiError> {
    let sandbox_id = state.resolve_sandbox(session_id).await.ok_or_else(|| {
        ApiError::Conflict(
            "session has no live sandbox to pause — it is idle or not yet started".into(),
        )
    })?;
    // ADR 0079: epoch threaded by the op executor; 0 until the verb migrates.
    state
        .services
        .host
        .pause(sandbox_id, SessionFence::unfenced())
        .await
        .map_err(|e| ApiError::Internal(format!("pause sandbox: {e}")))?;
    tracing::info!(%session_id, %sandbox_id, "admin: froze microVM in place");
    Ok(PauseResumeResponse {
        session_id,
        note: "paused",
    })
}

/// HTTP compatibility adapter for in-place resume.
pub async fn resume_session(
    State(state): State<SharedState>,
    Path(session_id): Path<SessionId>,
) -> Result<Json<PauseResumeResponse>, ApiError> {
    resume_session_core(&state, session_id).await.map(Json)
}

pub(crate) async fn resume_session_core(
    state: &SharedState,
    session_id: SessionId,
) -> Result<PauseResumeResponse, ApiError> {
    let sandbox_id = state.resolve_sandbox(session_id).await.ok_or_else(|| {
        ApiError::Conflict(
            "session has no live sandbox to resume in place — it is idle or not yet started".into(),
        )
    })?;
    // ADR 0079: epoch threaded by the op executor; 0 until the verb migrates.
    state
        .services
        .host
        .resume(sandbox_id, SessionFence::unfenced())
        .await
        .map_err(|e| ApiError::Internal(format!("resume sandbox: {e}")))?;
    tracing::info!(%session_id, %sandbox_id, "admin: unfroze microVM in place");
    Ok(PauseResumeResponse {
        session_id,
        note: "resumed",
    })
}
