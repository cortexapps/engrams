use super::*;
pub(super) use crate::teleport::drive as teleport;
use crate::{error::ApiError, state::SessionEvent};

// Only the inline holder can finish a manual snapshot. Release its lane after reclaim.
pub(super) async fn checkpoint_finalize(_: &OpCtx<'_>) -> OpOutcome {
    OpOutcome::Failed(
        "manual snapshot claim abandoned (holder died); safe to retry the snapshot".into(),
    )
}

/// Map a pipeline `ApiError` into the verb outcome. `Conflict` /
/// `Unavailable` are retryable (requeue with backoff); `Gone` is
/// terminal and tagged `gone:` so the bounded-observe entry points can
/// surface an honest 410 to the caller; everything else is terminal.
pub(super) fn outcome_from_api_error(e: ApiError) -> OpOutcome {
    match e {
        ApiError::Conflict(m) => OpOutcome::Retry(m),
        ApiError::Unavailable(m) => OpOutcome::Retry(m),
        ApiError::Gone(m) => OpOutcome::Failed(format!("gone: {m}")),
        other => OpOutcome::Failed(other.to_string()),
    }
}

/// Resume-verb retry budget (ADR 0079 review finding #1, livelock
/// terminator). The within-step heartbeat already means a slow restore is
/// never reclaimed mid-flight, so a resume completes normally; this budget
/// is the defense-in-depth bound that terminates a resume op that keeps
/// failing (a genuinely unresumable snapshot, or an evict ahead of it that
/// never settles) instead of requeueing forever. Generous: at the capped
/// ≤60s backoff, ~60 attempts is ~an hour of continuous failure — well
/// past any legitimate evict-ahead wait — before the terminal `gone:`.
const RESUME_MAX_ATTEMPTS: i32 = 60;

/// Issue #1314: the CROSS-OP resume failure budget. `RESUME_MAX_ATTEMPTS`
/// bounds retries within one op, but a resume that fails TERMINALLY
/// (attempts=1, e.g. the host answered the restore with a real VM error)
/// leaves the session where it was — and the deliver verb's next retry
/// mints a FRESH Resume op, resetting the per-op budget forever. An
/// unresumable session (for example, its snapshot's uffd base file is
/// gone) then churns the outbox shim every 2s indefinitely.
/// After this many consecutive terminally-failed side-effectful resume
/// attempts (`op_resume_failure_streak`: step restore/bind/finish, no
/// successful resume in between), the session itself is declared
/// unresumable and routed terminal — the deliver verb's terminal arm
/// then acks the row as consumed-by-termination and the churn ends by
/// construction. Each counted attempt was a real restore/finish attempt
/// on a host, so 5 spans several minutes of the deliver verb's scaled
/// backoff — far past any transient blip.
pub(super) const RESUME_FAILURE_STREAK_BUDGET: i64 = 5;

/// After this many attempts the resume crash-shortcut (finish-only on a
/// prior binding) is presumed to be latching a STALE binding and falls
/// through to a full re-restore (review finding #10). Small — a live
/// binding's finish succeeds on the first try; only a dead one keeps
/// failing.
pub(super) const SHORTCUT_MAX_ATTEMPTS: i32 = 3;

/// The resume verb: bring an Idle / Created session back to Active.
/// Steps: `dispatch → restore → bind → finish` (the restore/bind/finish
/// markers are recorded inside `api::snapshot`'s pipeline functions,
/// which this verb owns exclusively now). Wraps [`resume_inner`] with the
/// retry-budget livelock terminator.
/// ADR 0116 B-D3: the resume plan, derived from durable state — the
/// recorded step, whether a binding exists, the session status, and the
/// attempt count. Replaces the old inline shortcut/fall-through fork
/// whose "falling through to full dispatch (re-restore)" log lied for
/// Created rows (resume_from_created never re-restores — it retries the
/// identical finish). Pure, table-tested.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ResumePlan {
    /// A prior attempt already restored + bound a VM: skip to the
    /// idempotent finish leg.
    FinishShortcut,
    /// The finish has failed enough (or deterministically): the plan
    /// must CHANGE — rebuild the binding so the next attempt genuinely
    /// re-materializes.
    Rebuild,
    /// Run the normal per-status dispatch (for Idle this is a real
    /// re-restore).
    FullDispatch,
}

pub(super) fn derive_resume_plan(
    resume_point: Option<&str>,
    bound: bool,
    status: SessionState,
    attempts: i32,
) -> ResumePlan {
    let shortcut_eligible = matches!(resume_point, Some("bind" | "finish"))
        && bound
        && matches!(status, SessionState::Idle | SessionState::Created);
    if !shortcut_eligible {
        return ResumePlan::FullDispatch;
    }
    if attempts <= SHORTCUT_MAX_ATTEMPTS {
        return ResumePlan::FinishShortcut;
    }
    // Past the shortcut budget: an Idle row re-restores through the
    // normal dispatch (a genuine plan change already); a Created row
    // would just re-run the identical finish — force the rebuild.
    if status == SessionState::Created {
        ResumePlan::Rebuild
    } else {
        ResumePlan::FullDispatch
    }
}

/// ADR 0116 B-D3: release the current binding so the next resume
/// attempt re-materializes from scratch — THE re-plan primitive,
/// factored from the ADR 0091 Unreachable arm. Order is the A4
/// discipline: durable tombstone first (the VM is owned by an explicit
/// fact from the moment the row lets go), then teardown, then the
/// fenced unbind + Idle flip.
///
/// `require_confirm` selects the teardown posture: the deterministic
/// spawn re-plan runs against a LIVE host, so the unbind is gated on
/// `destroy_retained_sandbox` (host-affirmed release — never strand a
/// running VM's plane behind a cleared row); the Unreachable arm's
/// guest is already dead, so its destroy stays best-effort and the
/// tombstone alone owns cleanup.
async fn rebuild_binding(
    ctx: &OpCtx<'_>,
    session: &engram_core::types::Session,
    note: &str,
    require_confirm: bool,
) -> OpOutcome {
    let state = ctx.state;
    let id = ctx.op.session_id;
    if let Some(sandbox_id) = session.sandbox_id {
        if let Some(host_id) = session.host_id {
            if let Err(e) = state
                .services
                .meta
                .record_sandbox_tombstone(host_id, sandbox_id, Some(id))
                .await
            {
                tracing::warn!(session_id = %id, %sandbox_id, error = %e,
                    "rebuild_binding: tombstone write failed; retrying the op");
                return OpOutcome::Retry("rebuild: tombstone write failed".into());
            }
            if require_confirm {
                if let Err(e) = crate::durability::destroy_retained_sandbox(
                    state,
                    host_id,
                    sandbox_id,
                    ctx.fence(),
                )
                .await
                {
                    tracing::warn!(session_id = %id, %sandbox_id, error = %e,
                        "rebuild_binding: source teardown not confirmed; retrying \
                         (the tombstone owns eventual cleanup)");
                    return OpOutcome::Retry(format!("rebuild: teardown unconfirmed: {e}"));
                }
            } else if let Err(e) = state.services.host.destroy(sandbox_id, ctx.fence()).await {
                tracing::warn!(session_id = %id, %sandbox_id, error = %e,
                    "rebuild_binding: destroy of the dead sandbox failed \
                     (continuing — its tombstone owns cleanup)");
            }
            state.host_registry.invalidate_sandbox(sandbox_id);
        }
    }
    // ONE atomic write (#1237 review): `Detach` clears `sandbox_id` in
    // the same UPDATE as the Idle flip (`host_id` untouched — resume
    // affinity preserved). The old two-write release (fenced unbind,
    // THEN the flip) had a crash window that stranded a Created row
    // unbound — a state no path rescues (an unbound Created routes to
    // resume_from_created'''s Conflict guard, never back to a rebuild) —
    // so the retry budget would terminally Fail a recoverable session.
    // Atomicity makes that state unrepresentable.
    match state
        .services
        .meta
        .fenced_transition_session(
            id,
            ctx.epoch,
            SessionState::Idle,
            BindingDisposition::Detach,
        )
        .await
    {
        Ok(Some(prev)) => {
            let _ = state
                .emit_fenced(
                    id,
                    ctx.fence(),
                    SessionEvent::StatusChanged {
                        from: prev,
                        to: SessionState::Idle,
                        at: state.services.clock.now_utc(),
                    },
                )
                .await;
            OpOutcome::Retry(note.to_string())
        }
        Ok(None) => {
            // A successor re-claimed; stop silently.
            crate::metrics::note_fenced_write();
            OpOutcome::Done
        }
        Err(e) => OpOutcome::Retry(format!("rebuild: release: {e}")),
    }
}

pub(super) async fn resume(ctx: &OpCtx<'_>) -> OpOutcome {
    match resume_inner(ctx).await {
        OpOutcome::Retry(e) if ctx.op.attempts >= RESUME_MAX_ATTEMPTS => {
            ::metrics::counter!(crate::metrics::SESSION_OP_RESUME_BUDGET_EXHAUSTED_TOTAL)
                .increment(1);
            tracing::warn!(
                session_id = %ctx.op.session_id,
                attempts = ctx.op.attempts,
                error = %e,
                "resume op retry budget exhausted; failing terminally (gone)",
            );
            // ADR 0090: a session still parked at `Created` when the budget
            // exhausts is the harness-start wedge class — failing only the
            // OP row left the SESSION at Created forever with nothing but a
            // 409 for the user (campaign B1: 16+ min of "agentd is not yet
            // ready" and no terminal state). Flip it Failed with a
            // user-visible event. An `Idle` session is left alone: its
            // durable state is intact and a later resume can succeed.
            fail_wedged_created_session(ctx, &e).await;
            OpOutcome::Failed(format!(
                "gone: resume did not complete after {} attempts: {e}",
                ctx.op.attempts
            ))
        }
        // Issue #1314: a TERMINAL failure ends this op but not the
        // deliver verb's re-minting — arbitrate the cross-op streak
        // before handing the outcome back, so a session whose resumes
        // keep failing terminally is eventually routed terminal itself
        // instead of churning forever.
        OpOutcome::Failed(e) => {
            demote_session_past_resume_streak_budget(ctx, &e).await;
            OpOutcome::Failed(e)
        }
        other => other,
    }
}

/// Issue #1314: the cross-op unresumability arbiter. Called on every
/// terminal resume failure; demotes the session only when the durable
/// streak (`op_resume_failure_streak`: consecutive terminally-failed
/// resume ops that reached a side-effectful step, plus this failure)
/// exhausts [`RESUME_FAILURE_STREAK_BUDGET`]. Idle demotes to `Dead`
/// with the fork affordance (mirroring the no-recoverable-snapshot
/// arm); Created demotes to `Failed` (the harness never started —
/// mirroring [`fail_wedged_created_session`]). Other states are left
/// alone: their scanners own recovery. Best-effort and self-fencing —
/// the fenced transition no-ops if a successor re-claimed the session.
pub(super) async fn demote_session_past_resume_streak_budget(ctx: &OpCtx<'_>, reason: &str) {
    let state = ctx.state;
    let id = ctx.op.session_id;
    let target = match state.services.meta.get_session(id).await {
        Ok(s) if s.status == SessionState::Idle => SessionState::Dead,
        Ok(s) if s.status == SessionState::Created => SessionState::Failed,
        _ => return,
    };
    let prior = match state.services.meta.op_resume_failure_streak(id).await {
        Ok(n) => n,
        Err(e) => {
            tracing::debug!(session_id = %id, error = %e,
                "resume failure-streak read failed; skipping the demotion check");
            return;
        }
    };
    // `prior` counts finished op rows only — this op is still `running`,
    // so its failure makes the streak `prior + 1`.
    if prior + 1 < RESUME_FAILURE_STREAK_BUDGET {
        return;
    }
    ::metrics::counter!(crate::metrics::SESSION_UNRESUMABLE_DEMOTED_TOTAL).increment(1);
    tracing::warn!(
        session_id = %id,
        prior_failures = prior,
        to = target.as_str(),
        error = %reason,
        "consecutive resume ops keep failing terminally; declaring the session unresumable",
    );
    if let Err(e) = state
        .services
        .meta
        .append_session_event(
            id,
            "session_unresumable",
            serde_json::json!({
                "reason": "consecutive resume attempts failed terminally; \
                           the session cannot be revived — use `engram session fork <id>` \
                           to continue from the workspace",
                "detail": reason,
                "consecutive_failures": prior + 1,
            }),
        )
        .await
    {
        tracing::warn!(session_id = %id, error = %e, "session_unresumable event failed");
    }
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
                    SessionEvent::StatusChanged {
                        from: prev,
                        to: target,
                        at: state.services.clock.now_utc(),
                    },
                )
                .await;
        }
        Err(e) => tracing::warn!(session_id = %id, error = %e,
            "resume streak budget exhausted but the terminal flip failed (state moved on?)"),
    }
}

/// Budget-exhaustion terminal flip for a resume that left the session at
/// `Created` (the ADR 0090 harness-start wedge). Best-effort: a fenced
/// transition failure (successor claimed / state moved on) logs and leaves
/// the op's terminal `Failed` as the only record.
async fn fail_wedged_created_session(ctx: &OpCtx<'_>, reason: &str) {
    let state = ctx.state;
    let id = ctx.op.session_id;
    match state.services.meta.get_session(id).await {
        Ok(s) if s.status == SessionState::Created => {}
        _ => return,
    }
    if let Err(e) = state
        .services
        .meta
        .append_session_event(
            id,
            "harness_start_failed",
            serde_json::json!({
                "reason": "resume retry budget exhausted; the harness never started",
                "detail": reason,
                "attempts": ctx.op.attempts,
            }),
        )
        .await
    {
        tracing::warn!(session_id = %id, error = %e, "harness_start_failed event failed");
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
                    SessionEvent::StatusChanged {
                        from: prev,
                        to: SessionState::Failed,
                        at: state.services.clock.now_utc(),
                    },
                )
                .await;
        }
        Err(e) => tracing::warn!(session_id = %id, error = %e,
            "resume budget exhausted but Created→Failed flip failed (state moved on?)"),
    }
}

async fn resume_inner(ctx: &OpCtx<'_>) -> OpOutcome {
    if !ctx.step("dispatch").await {
        return OpOutcome::Failed("fenced at dispatch".into());
    }
    // Cooperative cancel before any side effect: the session is exactly
    // as we found it (Idle stays Idle, etc.).
    if ctx.cancel_requested().await {
        return OpOutcome::Cancelled;
    }
    let state = ctx.state;
    let id = ctx.op.session_id;
    let session = match state.services.meta.get_session(id).await {
        Ok(s) => s,
        Err(engram_core::MetaError::NotFound) => {
            return OpOutcome::Failed("gone: session row no longer exists".into())
        }
        Err(e) => return OpOutcome::Retry(format!("get_session: {e}")),
    };

    // Crash-resume shortcut (idempotent-from-step): a prior attempt of
    // THIS op already restored a VM and bound it (step >= "bind" and the
    // row carries a live binding) — re-running the full dispatch would
    // double-restore from the same snapshot. Skip straight to the finish
    // leg (harness rebuild + the Active flip), which is idempotent.
    //
    // A recorded "restore" step WITHOUT a binding means the restore
    // never committed its bind — re-run from dispatch; if the previous
    // attempt's VM actually came up, it is unreferenced by any session
    // row and the host's ownership-oracle orphan reap GCs it (the
    // replacement for the deleted resume_from_idle residual-destroy
    // compensation).
    //
    // Review finding #10: the shortcut is BOUNDED. A STALE binding (an
    // evict's `fenced_assign_sandbox(None)` errored, leaving Idle+bound
    // over a destroyed VM) makes `finish_resume_to_active` fail Unavailable
    // every retry, re-entering the shortcut forever. After
    // `SHORTCUT_MAX_ATTEMPTS` failed finishes we fall through to full
    // dispatch (`resume_from_idle` restores a FRESH VM and rebinds,
    // overwriting the stale binding).
    match derive_resume_plan(
        ctx.resume_point(),
        session.sandbox_id.is_some(),
        session.status,
        ctx.op.attempts,
    ) {
        ResumePlan::FinishShortcut => {
            let sandbox_id = session
                .sandbox_id
                .expect("FinishShortcut requires a binding");
            if !ctx.step("finish").await {
                return OpOutcome::Failed("fenced at finish".into());
            }
            let prepared = async {
                let host_id = session.host_id.ok_or_else(|| {
                    crate::error::ApiError::Conflict("session has no host".into())
                })?;
                let epoch = state
                    .services
                    .meta
                    .rebind_session_guarded(
                        session.id,
                        host_id,
                        sandbox_id,
                        Some(Some(sandbox_id)),
                        &[session.status],
                    )
                    .await?;
                crate::availability::bind_session_generation(state, session.id, sandbox_id, epoch)
                    .await?;
                crate::workload::resume::materialize_snapshot_resume(
                    state, &session, sandbox_id, epoch,
                )
                .await
            }
            .await;
            let plan = match prepared {
                Ok(plan) => plan,
                Err(e) => return OpOutcome::Retry(e.to_string()),
            };
            return match crate::durability::finish_resume_to_active(
                state,
                &session,
                sandbox_id,
                plan,
                ctx.fence(),
            )
            .await
            {
                Ok(crate::durability::FinishResumeOutcome::Active) => OpOutcome::Done,
                // A failed harness start parks the session at Created;
                // `Done` here would leave it wedged with nothing owning
                // it. A DETERMINISTIC failure (the binary is missing or
                // unreadable) recurs on an identical re-dispatch, so the
                // op re-plans now (rebuild the binding; the next attempt
                // re-materializes from scratch). A transient failure
                // stays in the finish retries, bounded by
                // SHORTCUT_MAX_ATTEMPTS.
                Ok(crate::durability::FinishResumeOutcome::CreatedHarnessFailed {
                    message,
                    deterministic,
                }) => {
                    if deterministic {
                        tracing::warn!(
                            session_id = %id,
                            %sandbox_id,
                            error = %message,
                            "deterministic harness-spawn failure — re-planning (rebuild \
                             binding) instead of retrying the identical finish",
                        );
                        return rebuild_binding(
                            ctx,
                            &session,
                            "re-planned after deterministic harness-spawn failure",
                            true,
                        )
                        .await;
                    }
                    OpOutcome::Retry(format!(
                        "harness start failed after resume (session parked at \
                         Created; will retry): {message}"
                    ))
                }
                Err(e) => outcome_from_api_error(e),
            };
        }
        ResumePlan::Rebuild => {
            // Past the shortcut budget with the row parked at Created:
            // `resume_from_created` would retry the identical finish
            // forever (the misleading old "full dispatch (re-restore)"
            // log — no re-restore happens from Created). The plan must
            // CHANGE: rebuild the binding so the next attempt genuinely
            // re-materializes.
            tracing::warn!(
                session_id = %id,
                attempts = ctx.op.attempts,
                "resume crash-shortcut exhausted on a Created row — re-planning \
                 (rebuild binding)",
            );
            return rebuild_binding(ctx, &session, "re-planned after shortcut exhaustion", true)
                .await;
        }
        ResumePlan::FullDispatch => {
            // Fall through to the status match below. For an Idle row
            // past the shortcut budget this IS a genuine re-restore
            // (`resume_from_idle` confirms the retained source teardown
            // and restores a fresh VM).
        }
    }

    match session.status {
        // Already there — the op's goal state. Also load-bearing for
        // ordering: a resume op queued behind an in-flight rung-2 ascent
        // (or another resume) must complete idempotently, not spin.
        SessionState::Active => OpOutcome::Done,
        // ADR 0091: the guest is dead/wedged on a live host. Recovery =
        // destroy the dead sandbox (best-effort — it may already be
        // gone), release the binding, flip to Idle, and Retry: the next
        // attempt re-dispatches into the normal Idle resume below, which
        // restores from the latest checkpoint (and arbitrates
        // recoverability, demoting to Dead when nothing usable exists).
        SessionState::Unreachable => {
            // ADR 0116 B-D3: the shared re-plan primitive. The guest is
            // dead/wedged on a live host — no confirm gate (the destroy
            // is best-effort; the tombstone owns cleanup).
            rebuild_binding(
                ctx,
                &session,
                "unreachable guest cleared; resuming from checkpoint",
                false,
            )
            .await
        }
        SessionState::Idle => match crate::durability::resume_from_idle(ctx, session).await {
            Ok(_) => OpOutcome::Done,
            Err(e) => outcome_from_api_error(e),
        },
        // ADR 0018: an auto-evac'd / harness-failed session parked at
        // Created finishes the harness rebuild.
        SessionState::Created => {
            match crate::durability::resume_from_created(ctx, session).await {
                Ok(_) => OpOutcome::Done,
                Err(e) => outcome_from_api_error(e),
            }
        }
        // Review finding #9: a direct /resume on a PARKED-PAUSED session
        // (Evicting, park_rung=2, evict op already Done) must ascend — un-
        // pause in ms — not Retry-forever behind a nonexistent evict.
        // Because THIS resume op holds the one-running slot, no evict
        // pipeline is mid-capture: Evicting is the nomination window, a
        // parked-paused VM, or (ADR 0101 C) the post-capture SETTLE
        // window — the ascent itself distinguishes them (it probes VM
        // liveness and refuses the settle window, where the VM is
        // already destroyed). Ascend under our fence; on `false` (mid-
        // eviction we couldn't cancel, or awaiting the settle) fall to
        // the Retry — the settle lands Idle within a heartbeat and the
        // next attempt resumes from the snapshot.
        SessionState::Evicting => {
            match crate::durability::ascend_evicting_to_active(state, id, ctx.fence()).await {
                Ok(true) => OpOutcome::Done,
                Ok(false) => OpOutcome::Retry(
                    "session is mid-eviction; the resume runs after the evict op".into(),
                ),
                Err(e) => OpOutcome::Retry(format!("rung ascent: {e}")),
            }
        }
        // ADR 0101 C: parked is a real state now — the VM is alive and
        // paused in place; the same ascent machinery un-pauses it (~1s)
        // and flips `Parked → Active`.
        SessionState::Parked => {
            match crate::durability::ascend_evicting_to_active(state, id, ctx.fence()).await {
                Ok(true) => OpOutcome::Done,
                Ok(false) => OpOutcome::Retry(
                    "session is parked but the un-park did not land; retrying".into(),
                ),
                Err(e) => OpOutcome::Retry(format!("un-park ascent: {e}")),
            }
        }
        // ADR 0079 note: terminal-for-this-op rather than Retry — the
        // evac scanner relocates Evacuating sessions via its own inline
        // claim, and a retrying resume op would sit AHEAD of that claim
        // in the queue and starve it. The wire caller sees the same
        // retryable "relocating" message as before.
        SessionState::Evacuating => OpOutcome::Failed(
            "session is relocating (operator drain / teleport); it will resume \
             automatically — retry shortly"
                .into(),
        ),
        // The queue scanner owns placed-queued sessions; a resume op has
        // nothing to do until it dequeues (which enqueues a fresh op).
        SessionState::Queued | SessionState::Pending => OpOutcome::Failed(format!(
            "session is {} — its scanner owns the next transition; not directly resumable",
            session.status.as_str()
        )),
        SessionState::HostLost => OpOutcome::Failed(
            "session's host went away; resume from a snapshot once the dead-host straggler sweep settles it".into(),
        ),
        SessionState::Dead => OpOutcome::Failed(
            "gone: snapshot_invalidated: session is terminal; chunked manifests are gone \
             or never existed"
                .into(),
        ),
        SessionState::Failed | SessionState::Completed => OpOutcome::Failed(format!(
            "gone: session is {} (terminal); no work to dispatch",
            session.status.as_str()
        )),
    }
}

/// Evict-verb retry budget. Mirrors the retired eviction scanner's
/// `max_attempts = 20` (~3 minutes of continuous pipeline failure at the
/// executor's capped backoff) before the HostLost fallback breaks the
/// loop by construction.
const EVICT_MAX_ATTEMPTS: i32 = 20;

/// How often a deferred evict checks whether the session's move closed.
const EVICT_TELEPORT_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// The evict verb: the idle-eviction / drain pipeline
/// (`idle_evictor::run_evict_pipeline` — park or capture + destroy +
/// mark-idle). Payload: `{"target": "idle"|"evacuating", "allow_park":
/// bool, "nominated": bool}`; steps `park_or_capture → mark_idle` are
/// recorded inside the pipeline.
pub(super) async fn evict(ctx: &OpCtx<'_>) -> OpOutcome {
    let payload = &ctx.op.payload;
    let target = match payload.get("target").and_then(|v| v.as_str()) {
        Some("evacuating") => SessionState::Evacuating,
        // Default Idle: covers the nominated / admin / drop_local
        // flavors and a payload-less row.
        _ => SessionState::Idle,
    };
    let allow_park = payload
        .get("allow_park")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let nominated = payload
        .get("nominated")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // A move owns the session until its row closes: a capture cannot run
    // on a destination that still drains its memory from the source.
    match ctx
        .state
        .services
        .meta
        .open_teleport_for_session(ctx.op.session_id)
        .await
    {
        Ok(None) => {}
        Ok(Some(_)) => {
            return OpOutcome::RetryAfter(EVICT_TELEPORT_WAIT, "a move is in flight".into())
        }
        Err(e) => return OpOutcome::Retry(format!("open_teleport_for_session: {e}")),
    }
    let started = ctx.state.services.clock.now_mono();
    match crate::idle_evictor::run_evict_pipeline(ctx, target, allow_park, nominated).await {
        Ok(crate::idle_evictor::EvictOutcome::Evacuated) => {
            // Only completed captures are recorded — the pre-0034 bug
            // shape would reappear as nominations without completions,
            // not as a latency shift.
            ::metrics::histogram!(crate::metrics::EVICTION_PIPELINE_SECONDS).record(
                ctx.state
                    .services
                    .clock
                    .now_mono()
                    .saturating_sub(started)
                    .as_secs_f64(),
            );
            OpOutcome::Done
        }
        // Park: the op completes early at parked (session Evicting,
        // park_rung = 2, VM paused in place). The rung reaper's descent
        // is a FRESH evict op.
        Ok(crate::idle_evictor::EvictOutcome::ParkedPaused) => OpOutcome::Done,
        // A re-entry guard fired (the session moved to a non-evictable
        // state before we ran): complete the op as a no-op.
        Ok(crate::idle_evictor::EvictOutcome::Skipped { reason }) => {
            tracing::info!(
                session_id = %ctx.op.session_id,
                reason,
                "evict op skipped (session no longer evictable)",
            );
            OpOutcome::Done
        }
        Ok(crate::idle_evictor::EvictOutcome::CancelRequested) => OpOutcome::Cancelled,
        Ok(crate::idle_evictor::EvictOutcome::Fenced) => {
            OpOutcome::Failed("fenced mid-pipeline (successor re-claimed)".into())
        }
        Err(e) => {
            // The attempt count lives on the op row (bumped at every
            // claim). On exhaustion a NOMINATED eviction settles to
            // HostLost without a destroy: it cannot stay Active (it would
            // re-nominate forever), Idle would lie (no durable snapshot),
            // and HostLost is the one lane the dead-host straggler sweep
            // re-drives. A plain idle-evict that keeps failing leaves the
            // op terminally Failed and the session where it was: an
            // operator-visible coord-side fault, not a fabricated lost
            // host. A fenced-out flip is safe: the successor that
            // re-claimed the lane owns the session's convergence.
            if ctx.op.attempts >= EVICT_MAX_ATTEMPTS {
                ::metrics::counter!(crate::metrics::EVICTION_BUDGET_EXHAUSTED_TOTAL).increment(1);
                if nominated {
                    match crate::session_ops::transition_with_fence(
                        ctx.state,
                        ctx.op.session_id,
                        ctx.fence(),
                        SessionState::HostLost,
                        BindingDisposition::Retain,
                    )
                    .await
                    {
                        Ok(prev) => {
                            tracing::warn!(
                                session_id = %ctx.op.session_id,
                                attempts = ctx.op.attempts,
                                nominated,
                                error = %e,
                                "evict op budget exhausted; session falls back to HostLost",
                            );
                            let _ = ctx
                                .state
                                .emit_fenced(
                                    ctx.op.session_id,
                                    ctx.fence(),
                                    crate::state::SessionEvent::StatusChanged {
                                        from: prev,
                                        to: SessionState::HostLost,
                                        at: ctx.state.services.clock.now_utc(),
                                    },
                                )
                                .await;
                        }
                        Err(te) => {
                            tracing::warn!(
                                session_id = %ctx.op.session_id,
                                error = %te,
                                "evict budget-exhaustion HostLost fallback transition failed",
                            );
                        }
                    }
                }
                return OpOutcome::Failed(format!(
                    "retry budget exhausted after {} attempts: {e}",
                    ctx.op.attempts
                ));
            }
            OpOutcome::Retry(e.to_string())
        }
    }
}
