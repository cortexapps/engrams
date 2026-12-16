//! A plan decision starts a separate turn. The coordinator retains the decision
//! until the app server accepts that turn or a newer plan supersedes it.
use super::{
    emit, interrupt_turn, send_turn, AppServer, HarnessEvent, ParkedCall, ParkedCallStore, Pending,
    QueuedPrompt, RouteCtx,
};
use engram_harness_sdk::{mode_stamp, plan};
use serde_json::json;
use std::collections::HashMap;
use tokio::sync::mpsc;

pub(super) const TOOL: &str = "exit_plan_mode";

#[derive(Default)]
pub(super) struct Reviews {
    // A Codex item can close before its review, or after we answer it.
    pub live: HashMap<String, String>,
    pub waiting: Option<Continuation>,
}

#[derive(Debug)]
pub(super) struct Continuation {
    pub call_id: String,
    pub approved: bool,
    pub prompt: QueuedPrompt,
}

fn client_id(call_id: &str) -> String {
    format!("engram-plan-review-{call_id}")
}

impl Continuation {
    fn new(call: &ParkedCall, decision: &plan::PlanDecision) -> Self {
        let approved = decision.approved();
        let mut text = plan::decision_message(decision);
        if let Some(markdown) = call.context["plan"].as_str() {
            text.push_str("\n\nReviewed plan:\n");
            text.push_str(markdown);
        }
        Self {
            call_id: call.tool_call_id.clone(),
            approved,
            prompt: QueuedPrompt {
                prompt_id: client_id(&call.tool_call_id),
                text,
                mode: Some(
                    if approved {
                        mode_stamp::DEFAULT_MODE
                    } else {
                        "plan"
                    }
                    .into(),
                ),
            },
        }
    }
}

async fn finish(
    parked: &mut ParkedCallStore,
    events: &mpsc::Sender<HarnessEvent>,
    call_id: &str,
    run_id: &str,
    ok: bool,
    summary: &str,
) {
    emit(
        events,
        HarnessEvent::ToolCallCompleted {
            run_id: run_id.into(),
            tool_call_id: call_id.into(),
            tool_name: TOOL.into(),
            ok,
            duration_ms: 0,
            result_summary: Some(summary.into()),
        },
    )
    .await;
    if let Err(error) = parked.take(call_id) {
        tracing::error!(%error, %call_id, "could not retire plan review");
    }
}

pub(super) async fn accepted(
    parked: &mut ParkedCallStore,
    events: &mpsc::Sender<HarnessEvent>,
    call_id: &str,
    run_id: &str,
    approved: bool,
) {
    finish(
        parked,
        events,
        call_id,
        run_id,
        approved,
        if approved {
            "approved"
        } else {
            "changes requested"
        },
    )
    .await;
}

async fn answer(server: &mut AppServer, call: &ParkedCall, ok: bool, text: &str) {
    if call.request_generation == server.generation
        && !call.request_id.is_null()
        && server.reviews.live.contains_key(&call.tool_call_id)
    {
        if let Err(error) = server
            .respond(
                call.request_id.clone(),
                json!({
                    "success": ok, "contentItems": [{"type":"inputText","text":text}]
                }),
            )
            .await
        {
            tracing::warn!(%error, "could not answer Codex plan item");
        }
    }
}

pub(super) async fn supersede(
    server: &mut AppServer,
    parked: &mut ParkedCallStore,
    events: &mpsc::Sender<HarnessEvent>,
    new_id: &str,
) {
    for old in parked
        .all()
        .into_iter()
        .filter(|c| c.tool_name == TOOL && c.tool_call_id != new_id)
    {
        let id = &old.tool_call_id;
        if server
            .reviews
            .waiting
            .as_ref()
            .is_some_and(|r| r.call_id == *id)
        {
            server.reviews.waiting = None;
        }
        answer(server, &old, false, "A newer plan superseded this review.").await;
        finish(
            parked,
            events,
            id,
            old.context["turnId"].as_str().unwrap_or_default(),
            false,
            "superseded by a newer plan",
        )
        .await;
    }
}

// Reconcile the stable client ID both after a lost start reply and after a
// lost completion event. A replay must not launch a second build.
pub(super) async fn route(
    server: &mut AppServer,
    parked: &mut ParkedCallStore,
    ctx: RouteCtx<'_>,
    events: &mpsc::Sender<HarnessEvent>,
    id: &str,
    result: &str,
) {
    if server
        .reviews
        .waiting
        .as_ref()
        .is_some_and(|r| r.call_id == id)
        || ctx
            .pending
            .values()
            .any(|p| matches!(p, Pending::Review(r) if r.call_id == id))
    {
        return;
    }
    let decision = plan::parse_plan_decision(result);
    if let Some(turn) = server.persisted_prompts.get(&client_id(id)) {
        if let Some(decision) = decision {
            accepted(parked, events, id, &turn.turn_id, decision.approved()).await;
        }
        return;
    }
    let Some(call) = parked.get(id).cloned() else {
        return;
    };
    let owner = call.context["turnId"].as_str();
    let Some(decision) = decision else {
        answer(server, &call, false, "Invalid plan decision.").await;
        finish(
            parked,
            events,
            id,
            owner.unwrap_or_default(),
            false,
            "invalid plan decision",
        )
        .await;
        return;
    };
    let continuation = Continuation::new(&call, &decision);
    let reply = if decision.approved() {
        "Plan approved. A fresh build turn starts next.".to_owned()
    } else {
        plan::decision_message(&decision)
    };
    answer(server, &call, decision.approved(), &reply).await;
    server.reviews.waiting = Some(continuation);
    if let Some(turn) = ctx.active.as_deref().filter(|turn| Some(*turn) == owner) {
        interrupt_turn(server, ctx.pending, ctx.interrupt, turn, "plan reviewed").await;
    }
}

pub(super) fn has_receipt(server: &AppServer, id: &str) -> bool {
    server.persisted_prompts.contains_key(&client_id(id))
}

pub(super) async fn start(
    server: &mut AppServer,
    pending: &mut HashMap<i64, Pending>,
    events: &mpsc::Sender<HarnessEvent>,
) {
    let Some(review) = server.reviews.waiting.take() else {
        return;
    };
    match send_turn(server, &review.prompt).await {
        Ok(request) => {
            pending.insert(request, Pending::Review(review));
        }
        Err(error) => {
            tracing::warn!(%error, "could not send review continuation");
            report_failure(events).await;
        }
    }
}

pub(super) async fn report_failure(events: &mpsc::Sender<HarnessEvent>) {
    emit(
        events,
        HarnessEvent::AgentMessage {
            run_id: String::new(),
            message_id: uuid::Uuid::new_v4().to_string(),
            role: super::AgentRole::System,
            text: "Codex could not start the reviewed turn. The decision is still pending.".into(),
        },
    )
    .await;
}
