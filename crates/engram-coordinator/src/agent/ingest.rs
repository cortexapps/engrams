//! Receive events from remote hosts using the same writer as local harness connections.
use crate::{error::ApiError, state::SharedState};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Utc};
use engram_core::{SandboxId, SessionId};
use engram_harness_proto::HarnessEvent;
use serde::Deserialize;
use tracing::Instrument as _;

#[derive(Deserialize)]
pub struct HarnessEventRequest {
    #[serde(default)]
    pub delivery: Option<super::EventDelivery>,
    pub sandbox_id: SandboxId,
    pub event: HarnessEvent,
    /// Host's wall-clock at observation time. Forwarded for future
    /// per-event-timestamp work; today the persisted row stamps its
    /// own `created_at`.
    pub at: DateTime<Utc>,
}

pub async fn harness_event_ingest(
    State(state): State<SharedState>,
    Path(session_id): Path<SessionId>,
    headers: HeaderMap,
    Json(req): Json<HarnessEventRequest>,
) -> Result<StatusCode, ApiError> {
    let traceparent = headers.get("traceparent").and_then(|v| v.to_str().ok());
    let span = ingest_span(session_id, &req, traceparent);
    super::emit_harness_event(
        &state,
        session_id,
        req.sandbox_id,
        req.event,
        req.at,
        req.delivery,
    )
    .instrument(span)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The `coord.ingest_harness_event` span, parented on the host's POST
/// span. The host samples agent-message chunks and sends no trace
/// context for the chunks it skips, so a chunk without one gets no span.
fn ingest_span(
    session_id: SessionId,
    req: &HarnessEventRequest,
    traceparent: Option<&str>,
) -> tracing::Span {
    if traceparent.is_none() && matches!(req.event, HarnessEvent::AgentMessageChunk { .. }) {
        return tracing::Span::none();
    }
    let span = tracing::info_span!(
        "coord.ingest_harness_event",
        %session_id,
        kind = req.event.kind(),
        seq = req.delivery.as_ref().map(|d| d.seq),
    );
    if let Some(tp) = traceparent {
        engram_telemetry::set_parent_from_traceparent(&span, tp);
    }
    span
}

#[cfg(test)]
mod tests {
    use super::*;
    /// The host decides which chunks are traced: a chunk without trace
    /// context gets no ingest span, and every other event gets one.
    #[test]
    fn ingest_span_follows_the_host_chunk_sampling() {
        let _subscriber = tracing::subscriber::set_default(tracing_subscriber::registry());
        let request = |event| HarnessEventRequest {
            delivery: None,
            sandbox_id: SandboxId::from(uuid::Uuid::nil()),
            event,
            at: DateTime::UNIX_EPOCH,
        };
        let chunk = request(HarnessEvent::AgentMessageChunk {
            run_id: "r1".into(),
            message_id: "m1".into(),
            chunk: "token".into(),
        });
        let idle = request(HarnessEvent::Idle);
        let traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
        let session_id = SessionId::from(uuid::Uuid::nil());

        assert!(ingest_span(session_id, &chunk, None).is_none());
        assert!(!ingest_span(session_id, &chunk, Some(traceparent)).is_none());
        assert!(!ingest_span(session_id, &idle, None).is_none());
    }
}
