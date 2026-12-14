use super::*;
use crate::state::SharedState;
use tracing::Instrument as _;
/// Per-ROW delivery budget. `OutboxRow.attempts` bumps on every relay
/// handoff; a row that keeps failing is redelivered forever otherwise —
/// the Deliver op is deliberately budget-less at the OP level (the shim
/// re-mints ops for due rows), so the bound has to live on the row. The
/// walk that found this watched a doomed prompt ride the harness
/// reattach ladder indefinitely (a dead-on-arrival harness respawned
/// every ~35s) while the UI showed "delivering…" with no error ever
/// surfaced. 20 attempts ≈ 10–12 minutes of that ladder: long enough to
/// absorb a real resume/boot tail, short enough that a human is still
/// looking when the failure event lands.
pub(super) const DELIVER_ROW_MAX_ATTEMPTS: i32 = 20;

/// Backoff for rows whose delivery attempt FAILED (host error, harness
/// not yet re-bound). Grows linearly with attempts, capped — an
/// unresumable session shouldn't spin, and there is deliberately no
/// terminal give-up: the row stays until acked or the session dies
/// (FK CASCADE). Un-deliverable ≠ droppable — the user asked.
pub(super) fn failure_backoff(attempts: i32) -> std::time::Duration {
    let secs = ((attempts.max(0) as u64) + 1) * 2;
    std::time::Duration::from_secs(secs.min(60))
}

/// The deliver verb: drain the session's due outbox rows oldest-first
/// (per-session order is row order; only the head is ever forwarded).
/// The ADR 0073 outbox row stays the durable redelivery state — this op
/// is the transient execution vehicle: `outbox_delivery`'s shim (and the
/// prompt enqueue path) enqueue one Deliver op per due session, and a
/// row deferred by a failed attempt re-becomes due on its own
/// `not_before`, re-enqueued by the shim's next wake.
pub(super) async fn deliver(ctx: &OpCtx<'_>) -> OpOutcome {
    use engram_core::types::outbox::OutboxRow;
    let state = ctx.state;
    let id = ctx.op.session_id;
    if !ctx.step("drain").await {
        return OpOutcome::Failed("fenced at drain".into());
    }
    // One Deliver op owns the whole drain: this loop re-fetches
    // `outbox_next_due` each pass, so any row a sibling was enqueued for
    // is already ours. The shim's `op_pending_exists` guard is only
    // ADVISORY (a racing wake slips duplicates through), and its "a
    // duplicate finds no due rows and no-ops" assumption inverts when
    // the head row is STUCK: every duplicate then churns the same
    // failing forward. DST finding (ADR 0108 swarm, seed 33043259):
    // duplicates accumulated against a hung host, and N≥3 Deliver ops —
    // the one budget-less kind — mutually re-armed each other's capped
    // backoff with their own deadline burns, an immortal claim cycle.
    // Cancelling queued siblings on claim makes the invariant real:
    // at most one Deliver op survives per session. Never lossy — the
    // outbox rows are the durable state, and the shim's rescan
    // re-enqueues if this op dies fenced mid-drain.
    match state
        .services
        .meta
        .op_cancel_queued(id, OpKind::Deliver)
        .instrument(tracing::info_span!("coord.deliver.sweep_duplicates"))
        .await
    {
        Ok(true) => {
            tracing::debug!(session_id = %id, "deliver op: cancelled queued duplicate deliver ops");
        }
        Ok(false) => {}
        Err(e) => {
            tracing::debug!(session_id = %id, error = %e,
                "deliver op: duplicate-sweep failed; continuing (duplicates only cost churn)");
        }
    }
    loop {
        let row: OutboxRow = match state
            .services
            .meta
            .outbox_next_due(id)
            .instrument(tracing::info_span!("coord.deliver.next_due"))
            .await
        {
            Ok(Some(r)) => r,
            Ok(None) => return OpOutcome::Done,
            Err(e) => return OpOutcome::Retry(format!("outbox next-due fetch: {e}")),
        };
        match retire_legacy_answer_row(state, &row).await {
            Ok(true) => continue,
            Ok(false) => {}
            Err(reason) => return OpOutcome::Retry(reason),
        }
        let session = match state
            .services
            .meta
            .get_session(id)
            .instrument(tracing::info_span!("coord.deliver.get_session"))
            .await
        {
            Ok(s) => s,
            // Row gone (FK CASCADE already reaped the outbox too).
            Err(engram_core::MetaError::NotFound) => return OpOutcome::Done,
            Err(e) => return OpOutcome::Retry(format!("get_session: {e}")),
        };

        // -- dispatch on the session's state ---------------------------
        if session.status.is_terminal() {
            // The session can never receive this (Dead/Completed/Failed).
            // Ack the row as consumed-by-termination so it stops waking
            // the driver; the transcript already shows the user's ask,
            // and the session's terminal state is the visible outcome.
            tracing::info!(
                session_id = %id,
                prompt_id = %row.prompt_id,
                status = session.status.as_str(),
                "deliver op: dropping row for terminal session",
            );
            let _ = state.services.meta.outbox_ack(&row.prompt_id).await;
            ::metrics::counter!(crate::metrics::OUTBOX_DROPPED_TERMINAL_TOTAL).increment(1);
            continue;
        }
        if row.attempts >= DELIVER_ROW_MAX_ATTEMPTS {
            // The row's delivery budget is exhausted — retire it with a
            // USER-VISIBLE event instead of redelivering forever. The
            // classic cause is a harness that dies on spawn (a broken
            // guest image, a musl guest with a glibc harness): every
            // reattach succeeds at the transport layer and the delivery
            // still never lands.
            tracing::warn!(
                session_id = %id,
                prompt_id = %row.prompt_id,
                attempts = row.attempts,
                "deliver op: row delivery budget exhausted; retiring undeliverable row",
            );
            if let Err(e) = state
                .services
                .meta
                .append_session_event(
                    id,
                    "prompt_undeliverable",
                    serde_json::json!({
                        "reason": concat!(
                            "the prompt could not be delivered to the harness after repeated ",
                            "attempts; the harness may be failing to start (check the image is ",
                            "glibc-based and the session's Diagnostics tab). Send the prompt ",
                            "again to retry.",
                        ),
                        "prompt_id": row.prompt_id,
                        "attempts": row.attempts,
                    }),
                )
                .await
            {
                tracing::warn!(session_id = %id, error = %e, "prompt_undeliverable event failed");
            }
            let _ = state.services.meta.outbox_ack(&row.prompt_id).await;
            ::metrics::counter!(crate::metrics::OUTBOX_DROPPED_BUDGET_TOTAL).increment(1);
            continue;
        }
        #[cfg(not(feature = "durability"))]
        if session.status != SessionState::Active {
            return OpOutcome::RetryAfter(KNOWN_WAIT_RETRY, "waiting for an active VM".into());
        }
        #[cfg(feature = "durability")]
        let deliverable = match session.status {
            // ADR 0074 rung-2 backstop (`wake_session`'s Active arm):
            // Active + park_rung == 2 is the pause-landed-but-park-
            // bookkeeping-crashed window — un-pause under OUR fence
            // before forwarding to a frozen harness. The ascent's
            // Active→Active transition conflicts harmlessly; the
            // un-pause + park-clear are what matter.
            SessionState::Active if session.park_rung == 2 => {
                let _ = crate::durability::ascend_evicting_to_active(state, id, ctx.fence()).await;
                true
            }
            SessionState::Active => true,
            // ADR 0074 rungs 1+2, under the op: we HOLD the session's
            // one-running slot, so no evict pipeline is mid-capture —
            // Evicting here is the nomination window, a parked-paused
            // VM, or (ADR 0101 C) the post-capture settle window; the
            // ascent probes VM liveness and refuses the last (false →
            // the resume-enqueue arm below orders a resume behind the
            // settle). Ascend inline (cancel queued evicts, un-pause a
            // parked VM, flip Active) instead of burning a full
            // evict+resume cycle on a session whose VM is alive.
            SessionState::Evicting => {
                match crate::durability::ascend_evicting_to_active(state, id, ctx.fence()).await {
                    Ok(ascended) => ascended,
                    Err(e) => return OpOutcome::Retry(format!("rung ascent: {e}")),
                }
            }
            // ADR 0101 C (engrams review, #836): `Parked` is the rung-2
            // paused VM as a real state — the exact case the Evicting
            // arm's inline ascent was built for, and the prompt path's
            // ONLY wake-up (send_prompt_core enqueues Deliver directly,
            // never wake_session). We hold the one-running slot, so no
            // descent is mid-capture; un-pause + flip Active inline —
            // this is the "sending wakes it in about a second" the UI
            // advertises.
            SessionState::Parked => {
                match crate::durability::ascend_evicting_to_active(state, id, ctx.fence()).await {
                    Ok(ascended) => ascended,
                    Err(e) => return OpOutcome::Retry(format!("un-park ascent: {e}")),
                }
            }
            _ => false,
        };
        #[cfg(feature = "durability")]
        if !deliverable {
            // Not Active and not inline-ascendable. For the resumable
            // states, enqueue a Resume op and retry: the resume row
            // queues BEHIND this running op, and when this op requeues
            // with backoff its `not_before` gates it out of
            // `op_claim_head` (`WHERE not_before <= now() ORDER BY id`),
            // so the RESUME — higher id but due — is the claimable head
            // and runs first; this op's retry then finds the session
            // Active and forwards. Ordering by log, not poll — and the
            // outbox row is deliberately NOT deferred on this arm, so
            // the retry forwards the moment it runs.
            match session.status {
                // `Unreachable` belongs here, not with the scanner-owned
                // states: NO scanner drives `Unreachable` anywhere — the
                // Resume verb is its only recovery (destroy the dead
                // sandbox → unbind → Idle → resume from checkpoint, ADR
                // 0091), and this arm is what mints that Resume. Before
                // 2026-07-21 it fell to the wildcard below and a prompt to
                // an unreachable session retried forever without ever
                // starting recovery (status-set audit finding 1).
                SessionState::Idle
                | SessionState::Created
                | SessionState::Evicting
                | SessionState::Parked
                | SessionState::Unreachable => {
                    // Review finding #12: probe first — a resume op may
                    // already be queued behind us from a prior deliver
                    // retry. Without the guard, every backed-off deliver
                    // retry appends ANOTHER Resume row (resume-row churn on
                    // a stuck session). `op_pending_exists` is advisory but
                    // collapses the common case to one resume row.
                    match state
                        .services
                        .meta
                        .op_pending_exists(id, OpKind::Resume)
                        .await
                    {
                        Ok(true) => {
                            return OpOutcome::Retry(
                                "resume already queued; delivery retries after it".into(),
                            );
                        }
                        Ok(false) => {}
                        Err(e) => {
                            tracing::debug!(session_id = %id, error = %e,
                                "deliver: resume-pending probe failed; enqueueing anyway");
                        }
                    }
                    // Raw store enqueue, not `session_ops::enqueue`: we
                    // HOLD the session's running slot, so an inline claim
                    // is impossible by construction (the row queues), and
                    // the executor's completion re-drive picks it up the
                    // moment this op requeues. (Also breaks the
                    // enqueue→drive→verb→enqueue async recursion.)
                    if let Err(e) = state
                        .services
                        .meta
                        .op_enqueue_and_claim(
                            id,
                            OpKind::Resume,
                            serde_json::json!({ "flavor": "for_delivery" }),
                            None,
                            &crate::session_ops::pod_id(),
                        )
                        .await
                    {
                        return OpOutcome::Retry(format!("delivery resume enqueue: {e}"));
                    }
                    return OpOutcome::Retry("resume enqueued; delivery retries after it".into());
                }
                // Their scanners own the transition (evac resumer, queue
                // scanner); the op retry keeps knocking.
                other => {
                    let reason = format!(
                        "session is {} — not deliverable yet; its scanner owns recovery",
                        other.as_str()
                    );
                    // ADR 0108 A5: a boot in progress is a KNOWN, short
                    // wait — fixed cadence, so the pre-Active deferrals
                    // never inflate the backoff that paces post-Active
                    // delivery (the 2026-07-31 40 s recovery cadence).
                    // Every other state keeps the attempts-scaled
                    // backoff: those waits are open-ended.
                    return match other {
                        SessionState::Pending | SessionState::Queued => {
                            OpOutcome::RetryAfter(KNOWN_WAIT_RETRY, reason)
                        }
                        _ => OpOutcome::Retry(reason),
                    };
                }
            }
        }

        // -- forward the row (the ADR 0073 `deliver_one` body) ---------
        let forward_span = tracing::info_span!(
            "coord.deliver.forward",
            prompt_id = %row.prompt_id,
            kind = ?row.kind,
        );
        match forward_outbox_row(ctx, &row).instrument(forward_span).await {
            Ok(()) => {
                if let Err(e) = state
                    .services
                    .meta
                    .outbox_mark_delivered(&row.prompt_id, ACK_TIMEOUT)
                    .instrument(tracing::info_span!("coord.deliver.mark_delivered"))
                    .await
                {
                    return OpOutcome::Retry(format!("outbox mark_delivered: {e}"));
                }
                ::metrics::counter!(crate::metrics::OUTBOX_DELIVERED_TOTAL).increment(1);
                // Loop to the next due row — one resume covers the batch.
            }
            Err(deferral) => {
                // Defer the ROW and retry the OP: preserve order — never
                // skip ahead of a stuck head. A known-wait deferral (ADR
                // 0108 A4/A5) uses its fixed cadence for both; an
                // unknown failure keeps the attempts-scaled backoff (the
                // durable redelivery state, unchanged from ADR 0073).
                tracing::debug!(
                    session_id = %id,
                    prompt_id = %row.prompt_id,
                    attempts = row.attempts,
                    reason = %deferral.reason,
                    "deliver op: delivery deferred",
                );
                let row_delay = deferral
                    .retry_after
                    .unwrap_or_else(|| failure_backoff(row.attempts));
                let _ = state
                    .services
                    .meta
                    .outbox_defer(&row.prompt_id, row_delay)
                    .await;
                ::metrics::counter!(crate::metrics::OUTBOX_DEFERRED_TOTAL).increment(1);
                return match deferral.retry_after {
                    Some(delay) => OpOutcome::RetryAfter(delay, deferral.reason),
                    None => OpOutcome::Retry(deferral.reason),
                };
            }
        }
    }
}

/// ADR 0108 A4: window after a boot/resume completes in which a
/// `send_prompt` `NotFound` means "the harness has not attached YET",
/// not "the harness is gone". Sized above the observed attach lag
/// (50–200 ms) with a wide margin; past the window, the destructive
/// reattach is the correct remedy again.
pub(crate) const ATTACH_GRACE: std::time::Duration = std::time::Duration::from_secs(10);

/// ADR 0108 A5: fixed cadence for deferrals whose cause is KNOWN and
/// short-lived (a boot in progress, the attach grace). Never
/// attempts-scaled: the wait is not a failure, and an inflated attempts
/// counter must not slow the retries that follow it.
pub(super) const KNOWN_WAIT_RETRY: std::time::Duration = std::time::Duration::from_secs(1);

/// A retryable delivery failure. `retry_after: Some(_)` = the cause is
/// known and short-lived; the caller uses the fixed cadence for both the
/// row and the op. `None` = unknown cause; attempts-scaled backoff.
pub(super) struct ForwardDeferral {
    reason: String,
    retry_after: Option<std::time::Duration>,
}

impl ForwardDeferral {
    fn backoff(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
            retry_after: None,
        }
    }
}

impl std::fmt::Display for ForwardDeferral {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.reason)
    }
}

/// Forward one outbox row to the session's live sandbox. `Err` =
/// retryable (the caller defers the row + requeues the op); terminal
/// sessions never reach here (the verb's dispatch drops their rows).
pub(super) async fn forward_outbox_row(
    ctx: &OpCtx<'_>,
    row: &engram_core::types::outbox::OutboxRow,
) -> Result<(), ForwardDeferral> {
    use engram_core::types::outbox::OutboxKind;
    use engram_core::SandboxError;
    let state = ctx.state;
    if retire_legacy_answer_row(state, row)
        .await
        .map_err(ForwardDeferral::backoff)?
    {
        return Ok(());
    }
    crate::admission::check_managed_boot(state, row.session_id, true)
        .await
        .map_err(|e| ForwardDeferral::backoff(e.to_string()))?;
    if row.kind == OutboxKind::ToolResult {
        let call = row
            .payload
            .get("tool_call_id")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if state
            .services
            .meta
            .managed_tool_target_gone(row.session_id, call)
            .await
            .map_err(|e| ForwardDeferral::backoff(e.to_string()))?
        {
            state
                .services
                .meta
                .outbox_ack(&row.prompt_id)
                .await
                .map_err(|e| ForwardDeferral::backoff(e.to_string()))?;
            return Ok(());
        }
    }
    let Some(sandbox_id) = state
        .resolve_sandbox(row.session_id)
        .instrument(tracing::info_span!("coord.deliver.resolve_sandbox"))
        .await
    else {
        return Err(ForwardDeferral::backoff(
            "no live sandbox on an Active session",
        ));
    };

    let forward = || async {
        match row.kind {
            OutboxKind::Prompt => {
                let text = row
                    .payload
                    .get("text")
                    .and_then(|t| t.as_str())
                    .unwrap_or_default()
                    .to_string();
                // ADR 0107: the optional mode directive riding this prompt.
                let mode = row
                    .payload
                    .get("mode")
                    .and_then(|m| m.as_str())
                    .map(|m| m.to_string());
                state
                    .services
                    .host
                    .send_prompt(sandbox_id, row.prompt_id.clone(), text, mode)
                    .await
            }
            OutboxKind::Answer => unreachable!("legacy answer rows retire before forwarding"),
            OutboxKind::ToolResult => {
                let tool_call_id = row
                    .payload
                    .get("tool_call_id")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default()
                    .to_string();
                let result_json = row
                    .payload
                    .get("result_json")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default()
                    .to_string();
                state
                    .services
                    .host
                    .tool_result(sandbox_id, tool_call_id, result_json)
                    .await
            }
        }
    };

    match forward()
        .instrument(tracing::info_span!("coord.deliver.host_rpc"))
        .await
    {
        Ok(()) => {
            // Delivered — the attach question is settled for this
            // binding; drop the grace stamp.
            state.agent.attach_grace.remove(&row.session_id);
            Ok(())
        }
        Err(SandboxError::NotFound) => {
            // ADR 0108 A4: inside the attach grace, `NotFound` means the
            // harness has not dialed YET (boot/resume completed moments
            // ago; the attach follows 50–200 ms later). Firing the
            // reattach here SIGUSR1s the very harness that is mid-attach
            // — the 2026-07-31 boot race. Defer on the fixed cadence;
            // the attach-signal wake (A3) re-runs this op the moment the
            // harness announces itself.
            if let Some(stamp) = state
                .agent
                .attach_grace
                .get(&row.session_id)
                .map(|e| *e.value())
            {
                let age = state.services.clock.now_utc().signed_duration_since(stamp);
                if age
                    < chrono::Duration::from_std(ATTACH_GRACE)
                        .expect("ATTACH_GRACE fits chrono::Duration")
                {
                    return Err(ForwardDeferral {
                        reason: "harness not attached yet (attach grace); \
                                 deferring without a reattach nudge"
                            .into(),
                        retry_after: Some(KNOWN_WAIT_RETRY),
                    });
                }
                // Grace expired without an attach: fall through to the
                // destructive remedy and drop the stale stamp.
                state.agent.attach_grace.remove(&row.session_id);
            }
            // The VM is alive but no harness is attached past the grace:
            // the genuine harness-unbound desync (harness process gone,
            // VM alive). The harness will NOT come back on its own — its
            // connection loop only re-dials when its established link
            // drops or agentd SIGUSR1s it — so `start_agent` is the
            // remedy. The ADR 0108 grace above keys only on a
            // boot/resume that JUST completed, where the attach is
            // provably in flight.
            match crate::workload::reattach::reattach_harness_in_place(
                state,
                row.session_id,
                sandbox_id,
                ctx.fence(),
            )
            .await
            {
                Ok(true) => Err(ForwardDeferral::backoff(
                    "harness reattach issued (start_agent fallback)",
                )),
                Ok(false) => Err(ForwardDeferral::backoff(
                    "session moved off the sandbox mid-delivery",
                )),
                Err(e) => Err(ForwardDeferral::backoff(format!("reattach failed: {e}"))),
            }
        }
        Err(e) => Err(ForwardDeferral::backoff(format!("forward: {e}"))),
    }
}

/// ADR 0089 P5d parse tombstone: real databases can contain an unacked
/// pre-flag-day `answer` row, but the guest wire no longer has an answer
/// command. Terminally acknowledge it before any resume or host lookup so it
/// cannot wedge the outbox head in a permanent retry loop.
pub(super) async fn retire_legacy_answer_row(
    state: &SharedState,
    row: &engram_core::types::outbox::OutboxRow,
) -> Result<bool, String> {
    if row.kind != engram_core::types::outbox::OutboxKind::Answer {
        return Ok(false);
    }
    tracing::warn!(
        session_id = %row.session_id,
        prompt_id = %row.prompt_id,
        "dropping pre-flag-day answer outbox row after the ADR 0089 wire break"
    );
    state
        .services
        .meta
        .outbox_ack(&row.prompt_id)
        .await
        .map_err(|error| format!("retire legacy answer row: {error}"))?;
    Ok(true)
}
