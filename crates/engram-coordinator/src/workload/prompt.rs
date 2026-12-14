use crate::state::SharedState;
use engram_core::{types::sandbox::AgentSpec, SessionId};
pub(crate) struct PromptHandoff {
    session_id: SessionId,
    prompt_id: Option<String>,
}
impl PromptHandoff {
    /// Only a successful host call transfers delivery to the guest.
    pub(crate) async fn accepted(self, state: &SharedState) {
        let Self {
            session_id,
            prompt_id,
        } = self;
        if let Some(prompt_id) = &prompt_id {
            if let Err(e) = state
                .services
                .meta
                .outbox_mark_delivered(prompt_id, crate::session_verbs::ACK_TIMEOUT)
                .await
            {
                tracing::warn!(%session_id, prompt_id, error = %e,
                "mark spawn-carried prompt delivered failed (redelivery dedups)");
            }
        }
    }
}
pub(crate) async fn wake_delivery(state: &SharedState, session_id: SessionId) {
    if let Err(e) = state
        .services
        .meta
        .op_wake_queued_kind(session_id, engram_core::types::session_op::OpKind::Deliver)
        .await
    {
        tracing::debug!(%session_id, error = %e, "sibling deliver wake after boot failed (5s poll backstops)");
    }
}
pub(crate) async fn wake_after_boot(
    state: &SharedState,
    op: &engram_core::types::session_op::SessionOp,
    finished_done: bool,
) {
    use engram_core::types::session_op::OpKind;
    match op.kind {
        OpKind::CreateBoot => {}
        OpKind::Resume
            if op.payload.get("flavor").and_then(|f| f.as_str()) == Some("for_delivery") => {}
        _ => return,
    }
    // A failed but resumable boot must preserve delivery backoff.
    if !finished_done
        && !matches!(state.services.meta.get_session(op.session_id).await, Ok(s) if s.status.is_terminal())
    {
        return;
    }
    // Publish the attach grace period before the delivery worker can run.
    state
        .agent
        .attach_grace
        .insert(op.session_id, state.services.clock.now_utc());
    wake_delivery(state, op.session_id).await;
}

/// Read the committed row so queued boots honor prompt edits. Large prompts
/// stay in the outbox to avoid the Linux spawn environment limit.
pub(crate) async fn prepare(
    state: &SharedState,
    session_id: SessionId,
    mut frame: AgentSpec,
) -> (AgentSpec, PromptHandoff) {
    const INITIAL_PROMPT_ENV_MAX_BYTES: usize = 24 * 1024;
    // A committed create prompt can precede the final guest command.
    let mut prompt_id: Option<String> = None;
    {
        let create_pid = format!("create:{session_id}");
        match state.services.meta.outbox_get(&create_pid).await {
            Ok(Some(row))
                if row.kind == engram_core::types::outbox::OutboxKind::Prompt
                    && row.delivered_at.is_none()
                    && row.acked_at.is_none() =>
            {
                let text = row
                    .payload
                    .get("text")
                    .and_then(|t| t.as_str())
                    .unwrap_or_default();
                if !text.is_empty() && text.len() <= INITIAL_PROMPT_ENV_MAX_BYTES {
                    frame.env.insert(
                        engram_harness_proto::INITIAL_PROMPT_ENV.to_string(),
                        text.to_string(),
                    );
                    frame.env.insert(
                        engram_harness_proto::INITIAL_PROMPT_ID_ENV.to_string(),
                        create_pid.clone(),
                    );
                    if let Some(mode) = row.payload.get("mode").and_then(|m| m.as_str()) {
                        frame.env.insert(
                            engram_harness_proto::INITIAL_PROMPT_MODE_ENV.to_string(),
                            mode.to_string(),
                        );
                    }
                    prompt_id = Some(create_pid);
                    ::metrics::counter!(crate::metrics::INITIAL_PROMPT_ENV_STAMPED_TOTAL)
                        .increment(1);
                } else if !text.is_empty() {
                    ::metrics::counter!(
                        crate::metrics::INITIAL_PROMPT_ENV_FALLBACK_TOTAL,
                        "reason" => "oversize",
                    )
                    .increment(1);
                    tracing::info!(
                        %session_id,
                        bytes = text.len(),
                        "create-time prompt exceeds the spawn-env budget; riding the outbox rail",
                    );
                }
            }
            Ok(_) => {} // no create-time prompt (or already delivered/acked)
            Err(e) => {
                ::metrics::counter!(
                    crate::metrics::INITIAL_PROMPT_ENV_FALLBACK_TOTAL,
                    "reason" => "peek_error",
                )
                .increment(1);
                tracing::debug!(%session_id, error = %e,
                    "create-prompt peek failed; the outbox rail delivers instead");
            }
        }
    }
    (
        frame,
        PromptHandoff {
            session_id,
            prompt_id,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workload::{GuestConfig, ProcessLaunch};
    use engram_core::{
        types::outbox::{OutboxKind, OutboxRow},
        MetadataStore,
    };
    use std::sync::Arc;

    #[tokio::test]
    async fn queued_prompt_uses_committed_edit_and_waits_for_acceptance() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(9)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock);
        let id = SessionId::new();
        let key = format!("create:{id}");
        let now = state.services.clock.now_utc();
        meta.outbox_enqueue(&OutboxRow {
            prompt_id: key.clone(),
            session_id: id,
            kind: OutboxKind::Prompt,
            payload: serde_json::json!({"text":"x".repeat(24577),"mode":"plan"}),
            created_at: now,
            attempts: 0,
            not_before: now,
            delivered_at: None,
            acked_at: None,
        })
        .await
        .unwrap();
        let frame = || {
            GuestConfig {
                env: Default::default(),
                workdir: None,
                process: Some(ProcessLaunch {
                    executable: "/agent".into(),
                    args: vec![],
                    env: Default::default(),
                }),
            }
            .into_bind_frame(3)
        };
        let (oversized, handoff) = prepare(&state, id, frame()).await;
        assert!(!oversized
            .env
            .contains_key(engram_harness_proto::INITIAL_PROMPT_ENV));
        handoff.accepted(&state).await;
        assert!(meta
            .outbox_update_prompt_text(&key, "edited")
            .await
            .unwrap());
        let (guest, handoff) = prepare(&state, id, frame()).await;
        assert_eq!(
            guest.env[engram_harness_proto::INITIAL_PROMPT_ENV],
            "edited"
        );
        assert_eq!(
            guest.env[engram_harness_proto::INITIAL_PROMPT_MODE_ENV],
            "plan"
        );
        assert!(guest.session_env.is_empty());
        assert_eq!(meta.outbox_get(&key).await.unwrap().unwrap().attempts, 0);
        handoff.accepted(&state).await;
        assert_eq!(meta.outbox_get(&key).await.unwrap().unwrap().attempts, 1);
        let (retry, _) = prepare(&state, id, frame()).await;
        assert!(!retry
            .env
            .contains_key(engram_harness_proto::INITIAL_PROMPT_ENV));
    }
}
