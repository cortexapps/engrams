//! ADR 0079: the verb registry — each lifecycle verb's step sequence,
//! driven by the executor in `session_ops.rs`. Bodies are
//! idempotent-from-step: given (kind, payload, step) they perform only
//! the remaining work; every session write rides the fenced `MetadataStore`
//! family and every host RPC carries the op's epoch.

use engram_core::types::session_op::OpKind;
use engram_core::types::BindingDisposition;
use engram_core::types::SessionState;

use crate::session_ops::{OpCtx, OpOutcome};

use crate::error::ApiError;

/// Map a pipeline `ApiError` into the verb outcome. `Conflict` /
/// `Unavailable` are retryable (requeue with backoff); `Gone` is
/// terminal and tagged `gone:` so the bounded-observe entry points can
/// surface an honest 410 to the caller; everything else is terminal.
fn outcome_from_api_error(e: ApiError) -> OpOutcome {
    match e {
        ApiError::Conflict(m) => OpOutcome::Retry(m),
        ApiError::Unavailable(m) => OpOutcome::Retry(m),
        ApiError::Gone(m) => OpOutcome::Failed(format!("gone: {m}")),
        other => OpOutcome::Failed(other.to_string()),
    }
}

pub async fn dispatch(ctx: &OpCtx<'_>) -> OpOutcome {
    if ctx.op.kind != OpKind::Destroy {
        if let Err(error) = crate::admission::check_managed_boot(
            ctx.state,
            ctx.op.session_id,
            ctx.op.kind == OpKind::Deliver,
        )
        .await
        {
            return outcome_from_api_error(error);
        }
    }

    match ctx.op.kind {
        OpKind::CreateBoot => create_boot(ctx).await,
        OpKind::Destroy => destroy(ctx).await,
        OpKind::Deliver => delivery::deliver(ctx).await,
        OpKind::Resume => durable::resume(ctx).await,
        OpKind::Evict => durable::evict(ctx).await,
        OpKind::Teleport => durable::teleport(ctx).await,
        OpKind::CheckpointFinalize => durable::checkpoint_finalize(ctx).await,
    }
}

#[cfg(feature = "harness")]
pub(crate) mod delivery;
#[cfg(not(feature = "harness"))]
mod delivery {
    use super::{OpCtx, OpOutcome};
    pub(super) async fn deliver(_: &OpCtx<'_>) -> OpOutcome {
        OpOutcome::Failed("agent execution is unavailable".into())
    }
}
#[cfg(feature = "durability")]
mod durable;
#[cfg(not(feature = "durability"))]
mod durable {
    use super::{OpCtx, OpOutcome};
    pub(super) async fn unavailable(_: &OpCtx<'_>) -> OpOutcome {
        OpOutcome::Failed("session durability is unavailable".into())
    }
    pub(super) use unavailable as checkpoint_finalize;
    pub(super) use unavailable as resume;
    pub(super) use unavailable as evict;
    pub(super) use unavailable as teleport;
}

/// How long a delivered row waits for its confirming event before it
/// re-becomes due. Generous: covers a slow first token from the agent
/// after a cold resume; the cost of redelivering early is nil (dedup).
#[cfg(feature = "harness")]
pub(crate) const ACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

// ---------------------------------------------------------------------
// create_boot — the queue scanner's boot drive, as an op.
// ---------------------------------------------------------------------

/// Boot-retry budget for a placed (`pending`) queued session. The
/// retired requeue-by-poll flow bounced `pending → queued` and leaned on
/// the 30-minute queue timeout; the op row's capped backoff (≤60s)
/// spans a comparable wall-clock window before the terminal Failed.
const CREATE_BOOT_MAX_ATTEMPTS: i32 = 30;

/// The create_boot verb: prepare + boot a session the queue scanner
/// placed (`queued → pending`, host bound). Steps `prepare → launch`.
/// Retry lives on the op row (`not_before`/`attempts` — the retired
/// `requeue_session`/`requeue_stale_pending` poll paths); a coord death
/// mid-boot is the reclaim sweep's re-drive, not a stale-pending scan.
async fn create_boot(ctx: &OpCtx<'_>) -> OpOutcome {
    let state = ctx.state;
    let id = ctx.op.session_id;
    let session = match state.services.meta.get_session(id).await {
        Ok(s) => s,
        // `delete_pending_session` (a NotStarted boot failure on the
        // direct-create path) hard-deletes rows; nothing left to boot.
        Err(engram_core::MetaError::NotFound) => return OpOutcome::Done,
        Err(e) => return OpOutcome::Retry(format!("get_session: {e}")),
    };
    match session.status {
        SessionState::Pending => {}
        // A prior attempt of this op already finished the boot.
        SessionState::Active => return OpOutcome::Done,
        // A destroy op / timeout raced us to terminal — nothing to boot.
        s if s.is_terminal() => {
            tracing::info!(session_id = %id, status = s.as_str(),
                "create_boot op skipped (session no longer pending)");
            return OpOutcome::Done;
        }
        // A prior attempt crashed past `created` (post-restore, pre-
        // Active). Mirrors `BootError::Started`: past `created` is past
        // retry — the sandbox was already unbound by the boot pipeline
        // (or is unreferenced and orphan-reaped); fail the session.
        SessionState::Created => {
            let _ = crate::session_ops::transition_with_fence(
                state,
                id,
                ctx.fence(),
                SessionState::Failed,
                BindingDisposition::Detach,
            )
            .await;
            return OpOutcome::Failed(
                "boot crashed past created; session failed (terminal)".into(),
            );
        }
        other => {
            return OpOutcome::Failed(format!(
                "session is {} — not a placed queued create",
                other.as_str()
            ))
        }
    }
    let Some(host_id) = session.host_id else {
        return OpOutcome::Failed("placed queued session has no bound host".into());
    };

    if !ctx.step("prepare").await {
        return OpOutcome::Failed("fenced at prepare".into());
    }
    let plan = match crate::workload::prepare::prepare_from_row(state, &session).await {
        Ok(p) => p,
        Err(e) => return create_boot_retry_or_fail(ctx, format!("prepare_from_row: {e}")).await,
    };
    if !ctx.step("launch").await {
        return OpOutcome::Failed("fenced at launch".into());
    }
    match crate::session_boot::boot_on_reserved_host(state, plan, host_id, ctx.fence()).await {
        Ok(()) => {
            ::metrics::counter!(crate::metrics::QUEUE_OUTCOME_TOTAL, "outcome" => "placed")
                .increment(1);
            tracing::info!(session_id = %id, %host_id, "create_boot op: placed + booted");
            OpOutcome::Done
        }
        // Row still `pending` (reservation intact) — retry the boot on
        // the op row's backoff.
        Err(crate::session_boot::BootError::NotStarted(e)) => {
            create_boot_retry_or_fail(ctx, format!("boot not-started: {e}")).await
        }
        // Reached `created` then failed — terminal (retry illegal).
        Err(crate::session_boot::BootError::Started(e)) => {
            let _ = crate::session_ops::transition_with_fence(
                state,
                id,
                ctx.fence(),
                SessionState::Failed,
                BindingDisposition::Detach,
            )
            .await;
            ::metrics::counter!(crate::metrics::QUEUE_OUTCOME_TOTAL, "outcome" => "failed")
                .increment(1);
            OpOutcome::Failed(format!("boot failed past created: {e}"))
        }
    }
}

/// Retry a NotStarted-shaped create_boot failure on the op row, or —
/// budget exhausted — fail the session terminally (user-visible event +
/// the Failed flip frees the `pending` reservation).
async fn create_boot_retry_or_fail(ctx: &OpCtx<'_>, reason: String) -> OpOutcome {
    if ctx.op.attempts < CREATE_BOOT_MAX_ATTEMPTS {
        // Keep an actively-retried pending recently-active for the ADR 0079
        // orphan backstop's grace. R3 (#722): now belt-and-suspenders —
        // placement counts a pending's reservation unconditionally and the
        // orphan sweep already skips a session with a live create_boot op
        // (which this retry is). Best-effort: a failed touch just means this
        // attempt didn't refresh.
        let _ = ctx
            .state
            .services
            .meta
            .touch_session_activity(ctx.op.session_id)
            .await;
        return OpOutcome::Retry(reason);
    }
    let state = ctx.state;
    let id = ctx.op.session_id;
    // Own event kind, NOT `queue_timeout`: this session was PLACED and its
    // boot kept failing — a different failure class from "waited out the
    // capacity queue". Sharing the kind made consumers conflate the two
    // (2026-07-11 campaign confusion while triaging queue deaths).
    if let Err(e) = state
        .services
        .meta
        .append_session_event(
            id,
            "boot_retry_exhausted",
            serde_json::json!({
                "reason": "placed but the boot kept failing; retry budget exhausted",
                "detail": reason,
            }),
        )
        .await
    {
        tracing::warn!(session_id = %id, error = %e, "create_boot: boot_retry_exhausted event failed");
    }
    match crate::session_ops::transition_with_fence(
        state,
        id,
        ctx.fence(),
        SessionState::Failed,
        BindingDisposition::Detach,
    )
    .await
    {
        Ok(prev) => {
            let _ = state
                .emit_fenced(
                    id,
                    ctx.fence(),
                    crate::state::SessionEvent::StatusChanged {
                        from: prev,
                        to: SessionState::Failed,
                        at: state.services.clock.now_utc(),
                    },
                )
                .await;
        }
        Err(e) => {
            tracing::warn!(session_id = %id, error = %e,
                "create_boot: budget-exhaustion Failed transition failed");
        }
    }
    ::metrics::counter!(crate::metrics::QUEUE_OUTCOME_TOTAL, "outcome" => "failed").increment(1);
    OpOutcome::Failed(format!(
        "boot retry budget exhausted after {} attempts: {reason}",
        ctx.op.attempts
    ))
}

// ---------------------------------------------------------------------
// destroy — DELETE /sessions/:id, as an op.
// ---------------------------------------------------------------------

/// The destroy verb: drive the session to its FSM-legal terminal, then
/// tear down the sandbox. Steps `teardown → finalize`. Enqueued by
/// `delete_session_core` with idempotency key `"destroy"` (one destroy
/// per session, ever); an in-flight resume/evict op ahead in the queue
/// runs first — ordering by log closes the terminate-races-resume #211
/// interleaving, and this op's claim bumps `current_epoch` so any stale
/// predecessor's fenced writes are 0-row from here.
async fn destroy(ctx: &OpCtx<'_>) -> OpOutcome {
    let state = ctx.state;
    let id = ctx.op.session_id;
    if !ctx.step("teardown").await {
        return OpOutcome::Failed("fenced at teardown".into());
    }
    let session = match state.services.meta.get_session(id).await {
        Ok(s) => s,
        Err(engram_core::MetaError::NotFound) => return OpOutcome::Done,
        Err(e) => return OpOutcome::Retry(format!("get_session: {e}")),
    };
    // Capture the live binding (PG authority, read through the
    // per-replica cache) BEFORE the terminal transition, so the teardown
    // below works on any replica (ADR 0047).
    let bound_sandbox = state.resolve_sandbox(id).await;

    // Drive the session to its FSM-legal terminal BEFORE destroying the
    // sandbox: `terminal_target` picks `Completed` for states that ran,
    // `Failed` for the early states (Pending / Created) that never
    // became usable. Terminating first also removes this row from the
    // heartbeat reconcile's "active session whose sandbox is missing"
    // view, so reconcile can't race us into HostLost during the
    // (best-effort, can-take-seconds) destroy RPC below. Already
    // terminal = idempotent: skip the flip, still tidy up.
    if let Some(target) = session.status.terminal_target() {
        match crate::session_ops::transition_with_fence(
            state,
            id,
            ctx.fence(),
            target,
            BindingDisposition::Detach,
        )
        .await
        {
            Ok(prev) => {
                let _ = state
                    .emit_fenced(
                        id,
                        ctx.fence(),
                        crate::state::SessionEvent::StatusChanged {
                            from: prev,
                            to: target,
                            at: state.services.clock.now_utc(),
                        },
                    )
                    .await;
            }
            Err(engram_core::MetaError::Conflict(msg)) if msg.starts_with("fenced:") => {
                return OpOutcome::Failed("fenced at the terminal transition".into());
            }
            Err(engram_core::MetaError::Conflict(msg)) => {
                // A sibling (reconcile, dead-host) raced the row into a
                // state whose terminal edge differs — idempotent 204
                // shape: tear down whatever's left below.
                tracing::info!(session_id = %id, error = %msg,
                    "destroy op: terminal transition raced; proceeding with best-effort teardown");
            }
            Err(e) => return OpOutcome::Retry(format!("terminal transition: {e}")),
        }
    }

    if !ctx.step("finalize").await {
        return OpOutcome::Failed("fenced at finalize".into());
    }
    // Status is terminal; reconcile won't touch this row anymore. Tear
    // down the sandbox and clear the routing columns.
    if let Some(sandbox_id) = bound_sandbox {
        if let Err(e) = state.services.host.destroy(sandbox_id, ctx.fence()).await {
            tracing::warn!(
                session_id = %id,
                sandbox_id = %sandbox_id,
                error = %e,
                "sandbox destroy failed during session delete; its tombstone owns cleanup",
            );
            // ADR 0116 A-D5: the row is terminal and the binding is
            // detached — without a durable fact the VM's only cleanup
            // would be host-side inference. Best-effort (the op step
            // re-drives on failure).
            if let Some(host_id) = session.host_id {
                if let Err(e) = state
                    .services
                    .meta
                    .record_sandbox_tombstone(host_id, sandbox_id, Some(id))
                    .await
                {
                    tracing::warn!(session_id = %id, %sandbox_id, error = %e,
                        "destroy op: tombstone write failed; retrying the op");
                    return OpOutcome::Retry("tombstone write failed".into());
                }
            }
        }
        // ADR 0006: the host-agent unregisters its local proxy entry as
        // part of `destroy`. No coordinator-side cleanup.
        //
        // Clear the binding so an audit query "what sandboxes does the
        // coordinator think exist" matches reality. Fenced by OUR epoch
        // (issue #211's guarded clear, subsumed): anything that
        // legitimately re-bound the row also re-claimed past us, so a
        // 0-row write here is exactly "leave it for the new owner".
        // Post-#896 the terminal flip above already detached
        // `sandbox_id` atomically (BindingDisposition::Detach); this
        // write is now load-bearing ONLY for clearing the terminal
        // row's dead-weight host affinity (`host_id`), which the
        // disposition deliberately does not touch.
        match state
            .services
            .meta
            .fenced_assign_sandbox(id, ctx.epoch, None, None)
            .await
        {
            Ok(_) => {}
            Err(engram_core::MetaError::Conflict(_)) => {
                crate::metrics::note_fenced_write();
                tracing::debug!(session_id = %id, %sandbox_id,
                    "destroy op: fenced binding clear was a no-op (successor re-claimed)");
            }
            Err(e) => {
                tracing::warn!(session_id = %id, error = %e,
                    "destroy op: binding clear failed (best-effort)");
            }
        }
    }
    state.services.host.unbind_session(id).await;
    OpOutcome::Done
}

#[cfg(test)]
#[cfg(all(feature = "durability", feature = "harness"))]
// tests drive a live system; wall clock/OS entropy here is input, not a decision source (ADR 0098 D1)
#[allow(clippy::disallowed_methods)]
mod tests {
    use super::*;
    use super::{delivery::*, durable::*};
    use crate::error::ApiError;
    use engram_core::types::session::{Session, SessionMode};
    use engram_core::types::session_op::{EnqueueOutcome, OpState};
    use engram_core::SessionId;

    // ADR 0116 B-D3: the resume-plan table. Every arm of the derivation
    // is pinned — in particular the Created-past-budget row, which used
    // to fall through to resume_from_created and retry the IDENTICAL
    // finish under a log claiming "re-restore" (the incident'''s
    // 60-retries-over-50-minutes shape).
    #[test]
    fn resume_plan_table() {
        use SessionState::*;
        let b = SHORTCUT_MAX_ATTEMPTS;
        // Shortcut-eligible, inside the budget: finish.
        for status in [Idle, Created] {
            for step in ["bind", "finish"] {
                assert_eq!(
                    derive_resume_plan(Some(step), true, status, b),
                    ResumePlan::FinishShortcut,
                );
            }
        }
        // Past the budget: Created rebuilds (the plan CHANGES); Idle
        // full-dispatches (a genuine re-restore already).
        assert_eq!(
            derive_resume_plan(Some("finish"), true, Created, b + 1),
            ResumePlan::Rebuild,
        );
        assert_eq!(
            derive_resume_plan(Some("finish"), true, Idle, b + 1),
            ResumePlan::FullDispatch,
        );
        // Not shortcut-eligible: no recorded bind/finish step, no
        // binding, or a status outside Idle/Created.
        assert_eq!(
            derive_resume_plan(Some("dispatch"), true, Idle, 1),
            ResumePlan::FullDispatch,
        );
        assert_eq!(
            derive_resume_plan(None, true, Idle, 1),
            ResumePlan::FullDispatch
        );
        assert_eq!(
            derive_resume_plan(Some("finish"), false, Idle, 1),
            ResumePlan::FullDispatch,
        );
        assert_eq!(
            derive_resume_plan(Some("finish"), true, Active, 1),
            ResumePlan::FullDispatch,
        );
    }

    /// ADR 0078 re-review (finding #2): a transient placement failure —
    /// `PickError::HostUnreachable` (the picked host couldn't be dialed)
    /// or `PickError::Internal` (the hosts read hiccuped) — must surface
    /// through the `SandboxError → ApiError` chain as a RETRYABLE verb
    /// outcome, not terminal `Failed`. Pre-0079 the wire caller retried
    /// around the resume; the verb now owns the only attempt (bounded by
    /// `RESUME_MAX_ATTEMPTS`).
    #[test]
    fn transient_pick_errors_map_to_retry_not_failed() {
        for pick_err in [
            crate::placement::PickError::HostUnreachable(
                engram_core::HostId::new(),
                "dial refused".into(),
            ),
            crate::placement::PickError::Internal("list_active_hosts: pg timeout".into()),
        ] {
            let sandbox_err: engram_core::SandboxError = pick_err.clone().into();
            let outcome = outcome_from_api_error(ApiError::from(sandbox_err));
            assert!(
                matches!(outcome, OpOutcome::Retry(_)),
                "{pick_err:?} must map to OpOutcome::Retry, the transient contract",
            );
        }
    }

    /// Moved with `failure_backoff` from the retired `outbox_delivery`
    /// driver (ADR 0079 pass 2).
    #[test]
    fn failure_backoff_grows_and_caps() {
        use std::time::Duration;
        assert_eq!(failure_backoff(0), Duration::from_secs(2));
        assert_eq!(failure_backoff(4), Duration::from_secs(10));
        assert_eq!(failure_backoff(1000), Duration::from_secs(60));
    }

    fn idle_session(id: SessionId) -> Session {
        Session {
            id,
            status: SessionState::Idle,
            host_id: None,
            sandbox_id: None,
            image: "test/repo:deliver-verb".into(),
            mode: SessionMode::Agent,
            created_at: chrono::Utc::now(),
            last_active_at: chrono::Utc::now(),
            last_event_at: None,
            first_active_at: None,
            terminated_at: None,
            park_rung: 0,
            parked_at: None,
            suggested_title: None,
            labels: Default::default(),
        }
    }

    /// Seed one finished Resume op: claim, record `step`, finish at `end`.
    async fn seed_finished_resume(
        state: &crate::state::SharedState,
        id: SessionId,
        step: &str,
        end: OpState,
    ) {
        let op = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Resume, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue resume")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("op lane busy: {other:?}"),
        };
        let epoch = op.epoch.unwrap();
        assert!(state
            .services
            .meta
            .op_record_step(op.id, epoch, step)
            .await
            .unwrap());
        assert!(state
            .services
            .meta
            .op_finish(op.id, epoch, end, Some("seed: restore failed"))
            .await
            .unwrap());
    }

    /// Claim a running Resume op for `id` and hand back everything an
    /// `OpCtx` needs (the caller builds the ctx so the borrow lives).
    async fn claim_running_resume(
        state: &crate::state::SharedState,
        id: SessionId,
    ) -> engram_core::types::session_op::SessionOp {
        match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Resume, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue resume")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("op lane busy: {other:?}"),
        }
    }

    /// Issue #1314: the cross-op streak budget. Per-op budgets reset on
    /// every deliver-verb re-mint, so an unresumable Idle session churned
    /// forever, each op `failed` at attempts=1. With `RESUME_FAILURE_STREAK_BUDGET - 1` prior
    /// terminally-failed restore attempts on record, the NEXT terminal
    /// failure demotes the session to Dead — the deliver verb's terminal
    /// arm then acks the row consumed-by-termination and the churn ends.
    #[tokio::test]
    async fn resume_streak_budget_demotes_an_unresumable_idle_session_to_dead() {
        let id = SessionId::new();
        let (state, mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        for _ in 0..(RESUME_FAILURE_STREAK_BUDGET - 1) {
            seed_finished_resume(&state, id, "restore", OpState::Failed).await;
        }
        let op = claim_running_resume(&state, id).await;
        let ctx = crate::session_ops::OpCtx {
            state: &state,
            epoch: op.epoch.unwrap(),
            op: &op,
        };

        demote_session_past_resume_streak_budget(&ctx, "internal: sandbox vm error").await;

        let after = state.services.meta.get_session(id).await.unwrap();
        assert_eq!(
            after.status,
            SessionState::Dead,
            "the streak budget must declare the session unresumable",
        );
        let events = mini.events.lock();
        assert!(
            events.iter().any(|e| e.kind == "session_unresumable"),
            "the demotion is user-visible",
        );
        assert!(
            events.iter().any(|e| e.kind == "status_changed"),
            "the terminal flip emits StatusChanged",
        );
    }

    /// Below the budget the session is left exactly where it was — a
    /// transient terminal failure (or a short streak) must never kill a
    /// recoverable Idle session ("its durable state is intact and a
    /// later resume can succeed").
    #[tokio::test]
    async fn resume_streak_below_budget_leaves_the_idle_session_alone() {
        let id = SessionId::new();
        let (state, mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        for _ in 0..(RESUME_FAILURE_STREAK_BUDGET - 2) {
            seed_finished_resume(&state, id, "restore", OpState::Failed).await;
        }
        let op = claim_running_resume(&state, id).await;
        let ctx = crate::session_ops::OpCtx {
            state: &state,
            epoch: op.epoch.unwrap(),
            op: &op,
        };

        demote_session_past_resume_streak_budget(&ctx, "internal: sandbox vm error").await;

        let after = state.services.meta.get_session(id).await.unwrap();
        assert_eq!(after.status, SessionState::Idle, "below budget: untouched");
        let events = mini.events.lock();
        assert!(
            !events.iter().any(|e| e.kind == "session_unresumable"),
            "no demotion event below the budget",
        );
    }

    /// Dispatch-step terminal failures are routing arms (Evacuating /
    /// scanner-owned states), not real restore attempts — a history of
    /// them must not poison the budget.
    #[tokio::test]
    async fn resume_streak_ignores_dispatch_step_routing_failures() {
        let id = SessionId::new();
        let (state, _mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        for _ in 0..(RESUME_FAILURE_STREAK_BUDGET + 2) {
            seed_finished_resume(&state, id, "dispatch", OpState::Failed).await;
        }
        let op = claim_running_resume(&state, id).await;
        let ctx = crate::session_ops::OpCtx {
            state: &state,
            epoch: op.epoch.unwrap(),
            op: &op,
        };

        demote_session_past_resume_streak_budget(&ctx, "gone: fenced at dispatch").await;

        let after = state.services.meta.get_session(id).await.unwrap();
        assert_eq!(
            after.status,
            SessionState::Idle,
            "routing-arm failures are not evidence of unresumability",
        );
    }

    /// The Created flavor of the same livelock (a session parked at
    /// Created whose resumes keep failing terminally) demotes to Failed —
    /// the harness never started, mirroring `fail_wedged_created_session`.
    #[tokio::test]
    async fn resume_streak_budget_fails_a_wedged_created_session() {
        let id = SessionId::new();
        let created = Session {
            status: SessionState::Created,
            ..idle_session(id)
        };
        let (state, _mini, _local) = crate::state::tests::build_state_for_session(created);
        for _ in 0..(RESUME_FAILURE_STREAK_BUDGET - 1) {
            seed_finished_resume(&state, id, "finish", OpState::Failed).await;
        }
        let op = claim_running_resume(&state, id).await;
        let ctx = crate::session_ops::OpCtx {
            state: &state,
            epoch: op.epoch.unwrap(),
            op: &op,
        };

        demote_session_past_resume_streak_budget(&ctx, "harness start failed").await;

        let after = state.services.meta.get_session(id).await.unwrap();
        assert_eq!(after.status, SessionState::Failed);
    }

    /// A successful resume between the failures RESETS the streak: the
    /// budget is consecutive failure, not lifetime failure.
    #[tokio::test]
    async fn resume_streak_resets_on_a_successful_resume() {
        let id = SessionId::new();
        let (state, _mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        for _ in 0..(RESUME_FAILURE_STREAK_BUDGET - 1) {
            seed_finished_resume(&state, id, "restore", OpState::Failed).await;
        }
        seed_finished_resume(&state, id, "finish", OpState::Done).await;
        let op = claim_running_resume(&state, id).await;
        let ctx = crate::session_ops::OpCtx {
            state: &state,
            epoch: op.epoch.unwrap(),
            op: &op,
        };

        demote_session_past_resume_streak_budget(&ctx, "internal: sandbox vm error").await;

        let after = state.services.meta.get_session(id).await.unwrap();
        assert_eq!(
            after.status,
            SessionState::Idle,
            "a success resets the streak; one fresh failure is not a demotion",
        );
    }

    fn outbox_prompt(id: SessionId, prompt_id: &str) -> engram_core::types::outbox::OutboxRow {
        engram_core::types::outbox::OutboxRow {
            prompt_id: prompt_id.to_string(),
            session_id: id,
            kind: engram_core::types::outbox::OutboxKind::Prompt,
            payload: serde_json::json!({ "text": "hello" }),
            created_at: chrono::Utc::now(),
            attempts: 0,
            not_before: chrono::Utc::now(),
            delivered_at: None,
            acked_at: None,
        }
    }

    fn outbox_tool_result(
        id: SessionId,
        tool_call_id: &str,
    ) -> engram_core::types::outbox::OutboxRow {
        engram_core::types::outbox::OutboxRow {
            prompt_id: engram_core::types::outbox::tool_result_outbox_id(id, tool_call_id),
            session_id: id,
            kind: engram_core::types::outbox::OutboxKind::ToolResult,
            payload: serde_json::json!({
                "tool_call_id": tool_call_id,
                "result_json": r#"{"saved":true}"#,
            }),
            created_at: chrono::Utc::now(),
            attempts: 0,
            not_before: chrono::Utc::now(),
            delivered_at: None,
            acked_at: None,
        }
    }

    fn outbox_legacy_answer(
        id: SessionId,
        tool_call_id: &str,
    ) -> engram_core::types::outbox::OutboxRow {
        engram_core::types::outbox::OutboxRow {
            prompt_id: format!("answer:{tool_call_id}"),
            session_id: id,
            kind: engram_core::types::outbox::OutboxKind::Answer,
            payload: serde_json::json!({
                "tool_call_id": tool_call_id,
                "answers": { "Ship?": ["Yes"] },
            }),
            created_at: chrono::Utc::now(),
            attempts: 0,
            not_before: chrono::Utc::now(),
            delivered_at: None,
            acked_at: None,
        }
    }

    #[tokio::test]
    async fn legacy_answer_outbox_row_is_retired_without_host_delivery() {
        let id = SessionId::new();
        let (state, mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        let row = outbox_legacy_answer(id, "legacy-call");
        state.services.meta.outbox_enqueue(&row).await.unwrap();
        let op = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Deliver, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue deliver")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("op lane busy: {other:?}"),
        };
        let ctx = crate::session_ops::OpCtx {
            state: &state,
            epoch: op.epoch.unwrap(),
            op: &op,
        };

        assert!(forward_outbox_row(&ctx, &row).await.is_ok());
        assert!(
            mini.acked_outbox
                .lock()
                .contains(&"answer:legacy-call".to_string()),
            "a pre-flag-day answer row must be terminally retired"
        );
    }

    /// A row whose delivery budget is exhausted must be retired with a
    /// user-visible `prompt_undeliverable` event — never redelivered
    /// forever. The regression this pins: a dead-on-arrival harness
    /// (musl guest, glibc CLI) rode the reattach ladder indefinitely
    /// while the UI showed "delivering…" with no error ever surfaced.
    #[tokio::test]
    async fn deliver_retires_row_past_budget_with_visible_event() {
        let id = SessionId::new();
        let mut session = idle_session(id);
        session.status = SessionState::Active;
        let (state, mini, _local) = crate::state::tests::build_state_for_session(session);
        let mut row = outbox_legacy_answer(id, "unused");
        row.prompt_id = format!("create:{id}");
        row.kind = engram_core::types::outbox::OutboxKind::Prompt;
        row.payload = serde_json::json!({ "text": "just reply pong" });
        row.attempts = DELIVER_ROW_MAX_ATTEMPTS;
        state.services.meta.outbox_enqueue(&row).await.unwrap();
        let op = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Deliver, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue deliver")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("op lane busy: {other:?}"),
        };
        let ctx = crate::session_ops::OpCtx {
            state: &state,
            epoch: op.epoch.unwrap(),
            op: &op,
        };

        match deliver(&ctx).await {
            OpOutcome::Done => {}
            other => panic!("expected Done after retiring the row, got {other:?}"),
        }
        assert!(
            mini.acked_outbox.lock().contains(&format!("create:{id}")),
            "the exhausted row must be terminally acked"
        );
        let events = state
            .services
            .meta
            .list_session_events_since(id, -1, 100)
            .await
            .expect("list events");
        assert!(
            events.iter().any(|e| e.kind == "prompt_undeliverable"),
            "a prompt_undeliverable event must be appended; got kinds: {:?}",
            events.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(),
        );
    }

    /// ADR 0101 C (engrams review, #836): a Deliver op on a PARKED
    /// session must wake it — inline ascent (un-pause + flip Active) or,
    /// failing that, an enqueued Resume — never the bare "its scanner
    /// owns recovery" retry: no scanner un-parks a session with a
    /// pending delivery, so the prompt path IS the wake-up (the UI's
    /// "sending wakes it in about a second"). The regression this pins:
    /// a `_ => false` deliverable arm plus a fallback list without
    /// `Parked` left the deliver op spinning until pressure or the 8h
    /// TTL descended the session.
    #[tokio::test]
    async fn deliver_on_parked_wakes_or_enqueues_resume() {
        use engram_core::types::sandbox::{CpuLimit, DiskLimit, MemoryLimit, SandboxSpec};
        let id = SessionId::new();
        let mut session = idle_session(id);
        session.status = SessionState::Parked;
        session.park_rung = 2;
        session.parked_at = Some(chrono::Utc::now());
        let (state, mini, _local) = crate::state::tests::build_state_for_session(session);
        // Bind a real (process) sandbox so the ascent has something to
        // un-pause.
        let spec = SandboxSpec {
            image: "deliver-parked-test".into(),
            rootfs_source: None,
            image_uri: None,
            rootfs_manifest: None,
            cpu: CpuLimit { vcpus: 1 },
            memory: MemoryLimit { max_mib: 256 },
            disk: DiskLimit { max_gib: 1 },
            ttl: None,
            env: Default::default(),
            workdir: None,
            network: Default::default(),
            aux_ro_drives: Vec::new(),
            swap_mib: None,
            swap_source: None,
            swap_manifest: None,
        };
        let sandbox_id = state.services.host.create(spec).await.unwrap();
        state
            .services
            .meta
            .fenced_assign_sandbox(id, 0, Some(sandbox_id), None)
            .await
            .unwrap();
        state
            .services
            .meta
            .outbox_enqueue(&outbox_prompt(id, "p-parked"))
            .await
            .unwrap();

        let deliver = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Deliver, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue deliver")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("op lane busy: {other:?}"),
        };
        crate::session_ops::drive_claimed(&state, deliver).await;

        let status = mini.session.lock().status;
        let resume_enqueued = mini.ops.all().iter().any(|o| o.kind == OpKind::Resume);
        assert!(
            status == SessionState::Active || resume_enqueued,
            "a parked session with a pending delivery must be woken (Active) or have a \
             Resume queued; got status={status:?} with no resume op — the deliver verb \
             is spinning against a state nothing else recovers",
        );
    }

    /// ADR 0079 pass 2, the headline ordering property: a Deliver op on
    /// a non-Active (Idle) session enqueues a RESUME op and requeues
    /// itself with backoff — the resume (higher id, due) becomes the
    /// claimable head via `op_claim_head`'s due-gating and runs FIRST.
    /// The latency fix then WAKES the backed-off deliver the instant the
    /// resume reaches terminal (`op_wake_queued_kind`), so the same
    /// drive_claimed pass re-drives the deliver to completion against the
    /// settled state — one pass, zero sleeps, no manual backoff clear.
    #[tokio::test]
    async fn deliver_on_idle_enqueues_resume_and_completes_after_it() {
        let id = SessionId::new();
        let (state, mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        // A due outbox row for the session.
        state
            .services
            .meta
            .outbox_enqueue(&outbox_prompt(id, "p-1"))
            .await
            .unwrap();

        // Claim + drive the deliver op exactly as the executor would.
        let deliver = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Deliver, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue deliver")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("op lane busy: {other:?}"),
        };
        let deliver_id = deliver.id;
        crate::session_ops::drive_claimed(&state, deliver).await;

        // The deliver op observed Idle: it must have enqueued a Resume op
        // and requeued itself with a not_before backoff. The completion
        // re-drive inside drive_claimed then claims the RESUME (higher id
        // but due — the deliver's backoff gates it out of claim_head) and
        // runs it to ITS terminal state first: with no snapshot seeded the
        // resume fails `gone:` and marks the session Dead — proving the
        // resume ran, strictly before any deliver retry.
        let ops = mini.ops.all();
        let resume = ops
            .iter()
            .find(|o| o.kind == OpKind::Resume)
            .expect("the deliver verb must enqueue a resume op for an Idle session");
        assert!(
            resume.id > deliver_id,
            "the resume op is enqueued behind the deliver's row id"
        );
        assert_eq!(
            resume.state,
            OpState::Failed,
            "the resume must have been claimed + driven (completion re-drive) \
             while the deliver backed off: {:?}",
            resume.error,
        );
        assert!(
            resume.error.as_deref().unwrap_or("").starts_with("gone:"),
            "no snapshot seeded → the resume fails terminal-gone, got {:?}",
            resume.error,
        );
        let session = state.services.meta.get_session(id).await.unwrap();
        assert_eq!(
            session.status,
            SessionState::Dead,
            "the resume verb's own outcome landed before the deliver retry"
        );

        // ADR 0079 latency fix: the for_delivery resume reaching terminal
        // WAKES the backed-off deliver (op_wake_queued_kind resets its
        // not_before), so drive_claimed's own completion re-drive claims
        // it immediately — in this SAME pass, with no 5 s poll wait and no
        // manual backoff clear. The session settled Dead, so the woken
        // deliver drops the row (the Gone→Terminal arm) and completes.
        let deliver_row = mini.ops.get(deliver_id).expect("deliver row");
        assert_eq!(
            deliver_row.state,
            OpState::Done,
            "the woken deliver re-drives and completes in the same pass: {:?}",
            deliver_row.error,
        );
        assert!(
            mini.acked_outbox.lock().contains(&"p-1".to_string()),
            "the terminal session's row is acked (dropped), not redelivered forever"
        );
    }

    #[tokio::test]
    async fn tool_result_delivery_on_idle_enqueues_resume_before_completion() {
        let id = SessionId::new();
        let (state, mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        state
            .services
            .meta
            .outbox_enqueue(&outbox_tool_result(id, "call_1"))
            .await
            .unwrap();

        let deliver = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Deliver, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue deliver")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("op lane busy: {other:?}"),
        };
        let deliver_id = deliver.id;
        crate::session_ops::drive_claimed(&state, deliver).await;

        let ops = mini.ops.all();
        let resume = ops
            .iter()
            .find(|op| op.kind == OpKind::Resume)
            .expect("ToolResult delivery on Idle must enqueue Resume");
        assert!(resume.id > deliver_id, "Resume is queued behind Deliver");
        assert_eq!(
            resume.state,
            OpState::Failed,
            "the resume runs before the delivery retry"
        );
        assert_eq!(
            mini.ops.get(deliver_id).expect("deliver row").state,
            OpState::Done,
            "delivery completes after the session settles terminal"
        );
        assert!(
            mini.acked_outbox
                .lock()
                .contains(&engram_core::types::outbox::tool_result_outbox_id(
                    id, "call_1",
                )),
            "the completed delivery lane retires the ToolResult row"
        );
    }

    /// The shim's duplicate guard: a pending Deliver op suppresses the
    /// wake-driven enqueue; with none pending, the enqueue lands.
    #[tokio::test]
    async fn shim_enqueue_skips_when_a_deliver_op_is_pending() {
        let id = SessionId::new();
        let (state, mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        // Seed a rival-held running Deliver op.
        let _running = mini.ops.seed_running(id, OpKind::Deliver);
        crate::outbox_delivery::enqueue_deliver_op(&state, id).await;
        assert_eq!(
            mini.ops.all().len(),
            1,
            "a pending deliver op must suppress the duplicate enqueue"
        );
        // Finish it; the next wake enqueues for real.
        let running = mini.ops.running_for(id).expect("running");
        assert!(mini
            .ops
            .finish(running.id, running.epoch.unwrap(), OpState::Done, None));
        crate::outbox_delivery::enqueue_deliver_op(&state, id).await;
        assert_eq!(
            mini.ops
                .all()
                .iter()
                .filter(|o| o.kind == OpKind::Deliver)
                .count(),
            2,
            "with nothing pending the shim enqueues a fresh deliver op"
        );
    }

    fn evicting_session(id: SessionId) -> Session {
        Session {
            status: SessionState::Evicting,
            ..idle_session(id)
        }
    }

    /// Review finding #9: a resume verb landing on an Evicting session
    /// (nomination window — the resume op holds the running slot, so no
    /// evict pipeline is mid-capture) ASCENDS to Active instead of
    /// Retry-forever behind a nonexistent evict.
    #[tokio::test]
    async fn resume_verb_ascends_evicting_instead_of_retrying() {
        let id = SessionId::new();
        let (state, mini, _local) =
            crate::state::tests::build_state_for_session(evicting_session(id));
        // The nomination window has a LIVE VM and a cancellable queued
        // evict — the ascent's two-gate check (ADR 0101 C settle-window
        // fix) refuses phantom sandboxes and op-less Evicting rows.
        crate::state::tests::bind_live_sandbox(&state, &mini).await;

        let op = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Resume, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue resume")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("lane busy: {other:?}"),
        };
        // The nomination evict queues BEHIND the running resume op —
        // exactly the shape the verb's inline ascent cancels.
        assert!(matches!(
            state
                .services
                .meta
                .op_enqueue_and_claim(
                    id,
                    OpKind::Evict,
                    serde_json::json!({ "target": "idle", "allow_park": true, "nominated": false }),
                    None,
                    "test-pod",
                )
                .await
                .expect("enqueue nomination evict"),
            EnqueueOutcome::Queued(_)
        ));
        let op_id = op.id;
        crate::session_ops::drive_claimed(&state, op).await;

        assert_eq!(
            mini.session.lock().status,
            SessionState::Active,
            "the resume verb's Evicting arm must ascend to Active, not retry forever",
        );
        assert_eq!(
            mini.ops.get(op_id).unwrap().state,
            OpState::Done,
            "the ascended resume op completes Done",
        );
    }

    /// Review finding #10: the resume crash-shortcut is BOUNDED — after
    /// `SHORTCUT_MAX_ATTEMPTS` failed finishes (a stale binding: Idle+bound
    /// over a dead VM) it falls through to full dispatch (`resume_from_idle`),
    /// which with no snapshot lands the session terminal instead of
    /// re-entering the finish-only shortcut forever.
    #[tokio::test]
    async fn resume_shortcut_falls_through_after_budget_on_stale_binding() {
        let id = SessionId::new();
        // Idle + a (stale) bound sandbox + a recorded "bind" step is the
        // shortcut precondition.
        let mut s = idle_session(id);
        s.sandbox_id = Some(engram_core::SandboxId::new());
        let (state, mini, _local) = crate::state::tests::build_state_for_session(s);

        let op = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Resume, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue resume")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("lane busy: {other:?}"),
        };
        // Simulate a row that already recorded "bind" and retried past the
        // shortcut budget (a live binding would have finished on attempt 1).
        assert!(mini
            .ops
            .force_attempts_and_step(op.id, SHORTCUT_MAX_ATTEMPTS + 1, Some("bind"),));
        let refreshed = mini.ops.get(op.id).unwrap();
        crate::session_ops::drive_claimed(&state, refreshed).await;

        // Fell through to full dispatch: no snapshot → the resume verb
        // drives the session terminal (Dead) rather than looping the
        // finish-only shortcut against the dead binding forever.
        assert_eq!(
            mini.session.lock().status,
            SessionState::Dead,
            "a stale-binding shortcut must fall through to full re-restore, \
             not latch the dead binding",
        );
    }

    /// ADR 0116 B-D3: a Created row past the shortcut budget RE-PLANS —
    /// but the rebuild's unbind is GATED on host-affirmed teardown. With
    /// no backend registered for the host (unconfirmable), the gate must
    /// hold: the op retries with the teardown-unconfirmed note and the
    /// binding stays untouched (never strand a possibly-running VM's
    /// plane behind a cleared row; its tombstone owns eventual cleanup).
    #[tokio::test]
    async fn rebuild_gate_holds_when_teardown_is_unconfirmable() {
        let id = SessionId::new();
        let mut s = idle_session(id);
        s.status = SessionState::Created;
        s.host_id = Some(engram_core::HostId::new());
        s.sandbox_id = Some(engram_core::SandboxId::new());
        let (state, mini, _local) = crate::state::tests::build_state_for_session(s);

        let op = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Resume, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue resume")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("lane busy: {other:?}"),
        };
        assert!(mini
            .ops
            .force_attempts_and_step(op.id, SHORTCUT_MAX_ATTEMPTS + 1, Some("finish"),));
        let refreshed = mini.ops.get(op.id).unwrap();
        crate::session_ops::drive_claimed(&state, refreshed).await;

        let after = mini.ops.get(op.id).unwrap();
        assert_ne!(
            after.state,
            OpState::Done,
            "the gate must not complete the op"
        );
        assert!(
            after
                .error
                .as_deref()
                .unwrap_or_default()
                .contains("teardown unconfirmed"),
            "the retry names the unconfirmed teardown: {:?}",
            after.error,
        );
        let row = mini.session.lock().clone();
        assert_eq!(
            row.status,
            SessionState::Created,
            "no flip without confirmation"
        );
        assert!(
            row.sandbox_id.is_some(),
            "the binding is NOT cleared unconfirmed"
        );
    }

    /// ADR 0116 B-D3: the full re-plan. A Created row past the shortcut
    /// budget, whose host CONFIRMS the teardown (destroy acknowledged +
    /// probe reports gone), is rebuilt: unbound, flipped to Idle, and the
    /// op retries so the next attempt genuinely re-materializes. This is
    /// the plan CHANGE the old fork never made from Created — its
    /// "falling through to full dispatch (re-restore)" re-ran the
    /// identical finish (the incident's 60-retries-over-50-minutes).
    #[tokio::test]
    async fn rebuild_replans_created_row_after_confirmed_teardown() {
        use engram_core::traits::HostClient;
        use engram_core::types::egress::SessionEgressPolicy;
        use engram_core::types::sandbox::{
            AgentSpec, ExecRequest, ExecStream, SandboxProbe, SandboxSpec,
        };
        use engram_core::types::snapshot::SnapshotMetadata;
        use engram_core::{SandboxError, SandboxId};

        /// destroy acks; the follow-up probe affirms absence.
        struct TornDownHost;
        #[async_trait::async_trait]
        impl HostClient for TornDownHost {
            async fn list(&self) -> Result<Vec<SandboxId>, SandboxError> {
                Ok(Vec::new())
            }
            async fn create(&self, _spec: SandboxSpec) -> Result<SandboxId, SandboxError> {
                unimplemented!()
            }
            async fn destroy(
                &self,
                _id: SandboxId,
                _fence: engram_core::traits::SessionFence,
            ) -> Result<(), SandboxError> {
                Ok(())
            }
            async fn probe_sandbox(&self, _id: SandboxId) -> Result<SandboxProbe, SandboxError> {
                Ok(SandboxProbe {
                    known_to_backend: false,
                    process_alive: false,
                    control_alive: None,
                })
            }
            async fn exec_stream(
                &self,
                _id: SandboxId,
                _cmd: ExecRequest,
            ) -> Result<ExecStream, SandboxError> {
                unimplemented!()
            }
            async fn snapshot(
                &self,
                _id: SandboxId,
                _fence: engram_core::traits::SessionFence,
            ) -> Result<SnapshotMetadata, SandboxError> {
                unimplemented!()
            }
            async fn restore(
                &self,
                _metadata: SnapshotMetadata,
                _fence: engram_core::traits::SessionFence,
            ) -> Result<SandboxId, SandboxError> {
                unimplemented!()
            }
            async fn start_agent(
                &self,
                _id: SandboxId,
                _agent: AgentSpec,
                _policy: SessionEgressPolicy,
                _fence: engram_core::traits::SessionFence,
            ) -> Result<(), SandboxError> {
                unimplemented!()
            }
            async fn guest_ip(&self, _id: SandboxId) -> Option<std::net::Ipv4Addr> {
                None
            }
            async fn bind_session(
                &self,
                _session_id: SessionId,
                _sandbox_id: SandboxId,
                _binding_epoch: u64,
            ) -> Result<(), engram_core::SandboxError> {
                Ok(())
            }
            async fn unbind_session(&self, _session_id: SessionId) {}
            async fn send_prompt(
                &self,
                _sandbox_id: SandboxId,
                _prompt_id: String,
                _text: String,
                _mode: Option<String>,
            ) -> Result<(), SandboxError> {
                unimplemented!()
            }
        }

        let id = SessionId::new();
        let host_id = engram_core::HostId::new();
        let mut s = idle_session(id);
        s.status = SessionState::Created;
        s.host_id = Some(host_id);
        s.sandbox_id = Some(engram_core::SandboxId::new());
        let (state, mini, _local) = crate::state::tests::build_state_for_session(s);
        state
            .host_registry
            .register(host_id, std::sync::Arc::new(TornDownHost));

        let op = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Resume, serde_json::json!({}), None, "test-pod")
            .await
            .expect("enqueue resume")
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("lane busy: {other:?}"),
        };
        assert!(mini
            .ops
            .force_attempts_and_step(op.id, SHORTCUT_MAX_ATTEMPTS + 1, Some("finish"),));
        let refreshed = mini.ops.get(op.id).unwrap();
        crate::session_ops::drive_claimed(&state, refreshed).await;

        let row = mini.session.lock().clone();
        assert_eq!(
            row.status,
            SessionState::Idle,
            "the re-plan releases the binding and rests the row at Idle",
        );
        assert!(
            row.sandbox_id.is_none(),
            "the binding is cleared post-confirmation"
        );
        let after = mini.ops.get(op.id).unwrap();
        assert_ne!(
            after.state,
            OpState::Done,
            "the op retries — the NEXT attempt re-materializes from scratch",
        );
        assert!(
            after
                .error
                .as_deref()
                .unwrap_or_default()
                .contains("re-planned after shortcut exhaustion"),
            "the retry names the re-plan: {:?}",
            after.error,
        );
    }

    /// Review finding #12: a deliver op on an Idle session probes for an
    /// already-pending Resume op before enqueuing, so a stuck session's
    /// repeated deliver retries don't churn out one Resume row per retry.
    #[tokio::test]
    async fn deliver_skips_resume_enqueue_when_one_is_pending() {
        let id = SessionId::new();
        let (state, mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));
        state
            .services
            .meta
            .outbox_enqueue(&outbox_prompt(id, "p-1"))
            .await
            .unwrap();
        // Seed a Resume op already queued behind (a prior deliver retry).
        // seed_running would occupy the lane; instead enqueue a queued
        // Resume by first claiming a Deliver, so the Resume queues.
        let deliver = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Deliver, serde_json::json!({}), None, "test-pod")
            .await
            .unwrap()
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("lane busy: {other:?}"),
        };
        // A Resume already queued behind the running deliver.
        state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Resume, serde_json::json!({}), None, "test-pod")
            .await
            .unwrap();
        let resumes_before = mini
            .ops
            .all()
            .iter()
            .filter(|o| o.kind == OpKind::Resume)
            .count();
        assert_eq!(resumes_before, 1);

        // Drive JUST the deliver verb body (not the completion re-drive, to
        // isolate the enqueue decision).
        let ctx = crate::session_ops::OpCtx {
            state: &state,
            op: &deliver,
            epoch: deliver.epoch.unwrap(),
        };
        let _ = delivery::deliver(&ctx).await;

        let resumes_after = mini
            .ops
            .all()
            .iter()
            .filter(|o| o.kind == OpKind::Resume)
            .count();
        assert_eq!(
            resumes_after, 1,
            "deliver must not enqueue a second Resume when one is already pending",
        );
    }

    /// Review finding #6: a fenced-out predecessor's lifecycle emit and
    /// park-rung write are no-ops — `emit_fenced` does NOT append after a
    /// successor bumped the epoch, and `fenced_set_session_park_rung` at a
    /// stale epoch can't wipe the successor's fresh rung.
    #[tokio::test]
    async fn fenced_emit_and_park_rung_are_noops_for_a_stale_epoch() {
        use engram_core::traits::SessionFence;
        let id = SessionId::new();
        let (state, mini, _local) = crate::state::tests::build_state_for_session(idle_session(id));

        // Claim + finish op1 (epoch 1), then claim op2 (epoch 2). The mock
        // CAS-bumps current_epoch on each claim, so epoch 1 is now stale.
        let op1 = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Deliver, serde_json::json!({}), None, "pod")
            .await
            .unwrap()
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("{other:?}"),
        };
        assert!(mini
            .ops
            .finish(op1.id, op1.epoch.unwrap(), OpState::Done, None));
        let op2 = match state
            .services
            .meta
            .op_enqueue_and_claim(id, OpKind::Deliver, serde_json::json!({}), None, "pod")
            .await
            .unwrap()
        {
            EnqueueOutcome::Claimed(op) => op,
            other => panic!("{other:?}"),
        };
        assert_eq!(op2.epoch, Some(2));

        let events_before = mini.events.lock().len();
        // Stale (epoch 1) emit: must NOT append.
        let stale = state
            .emit_fenced(
                id,
                SessionFence::new(id, 1),
                crate::state::SessionEvent::Evicted {
                    at: chrono::Utc::now(),
                },
            )
            .await
            .unwrap();
        assert!(
            stale.is_none(),
            "a stale-epoch emit must be fenced (Ok(None))"
        );
        assert_eq!(
            mini.events.lock().len(),
            events_before,
            "a fenced emit must not append to the event log",
        );
        // Current (epoch 2) emit lands.
        let current = state
            .emit_fenced(
                id,
                SessionFence::new(id, 2),
                crate::state::SessionEvent::Evicted {
                    at: chrono::Utc::now(),
                },
            )
            .await
            .unwrap();
        assert!(current.is_some(), "a current-epoch emit lands");

        // fenced_set_session_park_rung: stale epoch is a no-op; current
        // applies. Seed rung=2 under epoch 2 first.
        assert!(state
            .services
            .meta
            .fenced_set_session_park_rung(id, 2, 2, Some(chrono::Utc::now()))
            .await
            .unwrap());
        // A stale (epoch 1) compensation trying to clear the rung is a no-op.
        assert!(
            !state
                .services
                .meta
                .fenced_set_session_park_rung(id, 1, 0, None)
                .await
                .unwrap(),
            "a stale-epoch park-rung write must be a no-op",
        );
        assert_eq!(
            mini.session.lock().park_rung,
            2,
            "the fenced-out compensation must NOT wipe the successor's park_rung=2",
        );
    }
}
