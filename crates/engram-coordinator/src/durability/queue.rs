//! Capacity and state transitions for queued resumes.
use super::{resume_context, resume_fit, ResumeFit};
use crate::{
    queue_scanner::{emit_from, wait_duration},
    state::SharedState,
};
use engram_core::{types::session::QueuedSession, BindingDisposition, SessionId, SessionState};

/// A capacity miss preserves the original queue deadline.
pub(crate) async fn try_resume(state: &SharedState, q: &QueuedSession) -> ResumeFit {
    let latest = match state
        .services
        .meta
        .latest_snapshot_for_session(q.session.id)
        .await
    {
        Ok(latest) => latest,
        Err(e) => {
            tracing::warn!(session_id = %q.session.id, error = %e,
                "queue-scanner: resume snapshot lookup failed");
            return ResumeFit::Error(e.to_string());
        }
    };

    let ctx = resume_context(state, &q.session, latest.as_ref()).await;
    let fit = resume_fit(state, &ctx, state.services.clock.now_utc()).await;
    match &fit {
        ResumeFit::Fits => dequeue_resume(state, q).await,
        ResumeFit::Error(e) => {
            tracing::warn!(session_id = %q.session.id, error = %e, "queue-scanner: resume fit check failed")
        }
        ResumeFit::NoFit | ResumeFit::NoHost => {}
    }
    fit
}

/// Only the winner of the transition to Idle can enqueue a resume.
async fn dequeue_resume(state: &SharedState, q: &QueuedSession) {
    let session_id = q.session.id;
    match state
        .services
        .meta
        .transition_session(
            session_id,
            SessionState::Idle,
            BindingDisposition::RequireUnbound,
        )
        .await
    {
        Ok(prev) => {
            emit_from(state, session_id, prev, SessionState::Idle).await;
            ::metrics::histogram!(
                crate::metrics::QUEUE_WAIT_SECONDS,
                "origin" => "resume",
                "outcome" => "placed",
            )
            .record(wait_duration(state.services.clock.now_utc(), q).as_secs_f64());
        }
        Err(e) => {
            tracing::warn!(%session_id, error = %e,
                "queue-scanner: Queued→Idle failed; leaving queued");
            return;
        }
    }
    // Best-effort resume op; a no-capacity result re-queues the session.
    if let Err(e) = crate::session_ops::enqueue(
        state,
        session_id,
        engram_core::types::session_op::OpKind::Resume,
        serde_json::json!({}),
        None,
    )
    .await
    {
        tracing::info!(%session_id, error = %e,
            "queue-scanner: resume enqueue after dequeue failed (next sweep retries)");
    }
}

pub(crate) async fn timeout(state: &SharedState, session_id: SessionId) {
    match state
        .services
        .meta
        .transition_session(
            session_id,
            SessionState::Idle,
            BindingDisposition::RequireUnbound,
        )
        .await
    {
        Ok(prev) => emit_from(state, session_id, prev, SessionState::Idle).await,
        Err(e) => tracing::warn!(%session_id, error = %e,
                "queue-scanner: timeout Queued→Idle failed"),
    }
}
