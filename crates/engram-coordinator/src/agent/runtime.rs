use crate::{
    state::{
        outbox_ack_id, IndexedEvent, RunInterruptCause, SessionEvent, SessionEventBus, SharedState,
    },
    Services,
};
use dashmap::DashMap;
use engram_core::SessionId;
/// The delivery identity the host hub forwards with a sequenced harness
/// event (ADR 0123 C4): one type on both sides of the wire.
pub use engram_host_core::harness::EventDelivery;
use engram_host_core::harness::{EventSink, HarnessHub};
use std::sync::Arc;
use tracing::Instrument as _;

pub struct AgentRuntime {
    pub hub: Arc<HarnessHub>,
    writer: Arc<HarnessEventWriter>,
    pub listen_addr: parking_lot::Mutex<Option<std::net::SocketAddr>>,
    pub outbox_wake: Arc<tokio::sync::Notify>,
    // A boot may complete before the harness attaches. Avoid restarting it in this window.
    pub attach_grace: DashMap<SessionId, chrono::DateTime<chrono::Utc>>,
}

impl AgentRuntime {
    pub(crate) fn new(services: &Services, events: &Arc<SessionEventBus>) -> Self {
        let outbox_wake = Arc::new(tokio::sync::Notify::new());
        let bindings_dir =
            std::env::temp_dir().join(format!("engram-coord-bindings-{}", std::process::id()));
        let bindings = engram_host_core::bindings::BindingStore::open(bindings_dir)
            .expect("open coordinator binding store");
        let writer = Arc::new(HarnessEventWriter {
            events: events.clone(),
            meta: services.meta.clone(),
            clock: services.clock.clone(),
            outbox_wake: outbox_wake.clone(),
            last_kind: DashMap::new(),
        });
        let hub = Arc::new(HarnessHub::new(writer.clone().sink(), bindings));

        Self {
            hub,
            writer,
            listen_addr: parking_lot::Mutex::new(None),
            outbox_wake,
            attach_grace: DashMap::new(),
        }
    }

    pub(crate) fn start_delivery(&self, state: &SharedState) {
        super::outbox_delivery::spawn(state.clone(), self.outbox_wake.clone());
    }

    pub(crate) async fn listen(
        &self,
        address: std::net::SocketAddr,
        host: &dyn engram_core::traits::HostClient,
    ) -> std::io::Result<tokio::task::JoinHandle<()>> {
        let (addr, handle) =
            engram_host_core::harness::spawn_tcp_listener((*self.hub).clone(), address).await?;
        *self.listen_addr.lock() = Some(addr);
        // Both the TCP listener and per-VM vsock connections use the same bindings.
        let hub = self.hub.clone();
        host.set_harness_sink(Arc::new(move |stream| {
            hub.accept_via_session_lookup(stream)
        }));
        Ok(handle)
    }
}

/// Persist a remote harness event and publish it. Delivery metadata advances
/// readiness and supplies the durable replay key. Errors reach the HTTP caller.
pub async fn emit_harness_event(
    state: &SharedState,
    session_id: SessionId,
    sandbox_id: engram_core::SandboxId,
    event: engram_harness_proto::HarnessEvent,
    _at: chrono::DateTime<chrono::Utc>,
    delivery: Option<EventDelivery>,
) -> Result<(), crate::error::ApiError> {
    state
        .agent
        .writer
        .ingest(session_id, sandbox_id, event, delivery)
        .await
}

#[cfg(test)]
pub(crate) fn harness_event_sink(
    events: Arc<SessionEventBus>,
    meta: Arc<dyn engram_core::traits::MetadataStore>,
    clock: Arc<dyn engram_core::traits::Clock>,
    outbox_wake: Arc<tokio::sync::Notify>,
) -> EventSink {
    Arc::new(HarnessEventWriter {
        events,
        meta,
        clock,
        outbox_wake,
        last_kind: DashMap::new(),
    })
    .sink()
}

/// A step span under the current `coord.ingest_harness_event` span, or no
/// span when the ingest has none (an unsampled chunk), so that the steps
/// of an untraced event do not become root spans.
macro_rules! ingest_step_span {
    ($name:literal) => {
        if tracing::Span::current().is_disabled() {
            tracing::Span::none()
        } else {
            tracing::info_span!($name)
        }
    };
}

struct HarnessEventWriter {
    events: Arc<SessionEventBus>,
    meta: Arc<dyn engram_core::traits::MetadataStore>,
    clock: Arc<dyn engram_core::traits::Clock>,
    outbox_wake: Arc<tokio::sync::Notify>,
    last_kind: DashMap<SessionId, &'static str>,
}

impl HarnessEventWriter {
    /// The hub's sink. An append failure is returned, not logged: the hub
    /// withholds the acknowledgement and drops the connection, so the
    /// harness replays the event (ADR 0123 C4).
    fn sink(self: Arc<Self>) -> EventSink {
        Arc::new(move |session, sandbox, event, delivery| {
            let writer = self.clone();
            Box::pin(async move {
                writer
                    .ingest(session, sandbox, event, delivery)
                    .await
                    .map_err(|e| engram_host_core::harness::SinkError(e.to_string()))
            })
        })
    }

    async fn wake_waiting_harness(&self, session_id: SessionId, kind: &str) {
        if matches!(kind, "harness_idle" | "harness_parked" | "harness_busy") {
            let attach_wake = ingest_step_span!("coord.harness_event.attach_wake");
            // ADR 0108 A8: a harness that just announced Idle can
            // take a prompt NOW — a row waiting out ACK_TIMEOUT
            // from a forward into a dead link has no reason to
            // keep waiting. Without this recall the wake below
            // finds nothing due and no-ops; the row then sits out
            // the full timeout after a fast reattach.
            if let Err(e) = self
                .meta
                .outbox_make_due(session_id)
                .instrument(attach_wake.clone())
                .await
            {
                tracing::debug!(
                    session_id = %session_id,
                    error = %e,
                    "outbox make-due on attach signal failed (ack timeout backstops)",
                );
            }
            if let Err(e) = self
                .meta
                .op_wake_queued_kind(session_id, engram_core::types::session_op::OpKind::Deliver)
                .instrument(attach_wake)
                .await
            {
                tracing::debug!(
                    session_id = %session_id,
                    error = %e,
                    "deliver wake on attach signal failed (poll backstops)",
                );
            }
            // The shim scan enqueues a Deliver op when rows are due
            // and none is queued; a wake with nothing due is a
            // no-op.
            self.outbox_wake.notify_one();
        }
    }

    async fn ingest(
        &self,
        session: SessionId,
        sandbox: engram_core::SandboxId,
        event: engram_harness_proto::HarnessEvent,
        delivery: Option<EventDelivery>,
    ) -> Result<(), crate::error::ApiError> {
        let managed_target = if let Some(open) = self.meta.managed_boot_open(session).await? {
            let target = self.meta.managed_policy_target(session).await?;
            if !crate::admission::MANAGED
                || !open
                || target.sandbox_id != sandbox
                || delivery.as_ref().map(|d| d.binding_epoch) != Some(target.binding_epoch)
            {
                return Err(engram_core::MetaError::Conflict(
                    "managed event authority is closed".into(),
                )
                .into());
            }
            Some(target)
        } else {
            None
        };
        self.emit(session, event, delivery, managed_target).await
    }

    async fn emit(
        &self,
        session_id: SessionId,
        ev: engram_harness_proto::HarnessEvent,
        delivery: Option<EventDelivery>,
        managed_target: Option<engram_core::types::managed_deny::ManagedPolicyTarget>,
    ) -> Result<(), crate::error::ApiError> {
        let Self {
            events,
            meta,
            clock,
            outbox_wake: _,
            last_kind,
        } = self;
        if let Some(delivery) = delivery.filter(|_| managed_target.is_none()) {
            // ADR 0123 C5: the first event of a new generation settles the
            // open runs of older generations, except the run this event
            // itself continues (a re-attached harness keeps running it).
            let continued: Vec<String> = ev.run_id().map(str::to_owned).into_iter().collect();
            let settled_at = clock.now_utc();
            let settled = meta
                .settle_harness_generation(
                    session_id,
                    delivery.binding_epoch,
                    &continued,
                    settled_at,
                )
                .instrument(ingest_step_span!("coord.harness_event.settle"))
                .await?;
            if settled.is_some() {
                if let Err(e) = meta
                    .op_wake_queued_kind(
                        session_id,
                        engram_core::types::session_op::OpKind::Teleport,
                    )
                    .await
                {
                    tracing::debug!(%session_id, error = %e,
                        "teleport wake on harness generation failed (poll backstops)");
                }
            }
            for run in settled.into_iter().flatten() {
                events.publish(
                    session_id,
                    IndexedEvent {
                        idx: run.idx,
                        event: SessionEvent::HarnessRunInterrupted {
                            run_id: run.run_id,
                            at: settled_at,
                            cause: Some(RunInterruptCause::HarnessReplaced),
                        },
                        ephemeral: false,
                    },
                );
            }
        }
        let session_event = SessionEvent::from_harness(ev, clock.now_utc());
        let kind = session_event.kind();

        // Issue #527 Phase 1: a run-started with a client prompt_id is
        // the consuming end of the `prompt_received` receipt — captured
        // here (before `session_event` moves into the published
        // `IndexedEvent` below) so the post-append lookup below can join
        // it against the receipt row and record prompt→run-start
        // latency. `None` for the env-seeded initial prompt, which
        // never gets a receipt.
        let run_started_prompt_id = if let SessionEvent::HarnessRunStarted {
            prompt_id: Some(pid),
            ..
        } = &session_event
        {
            Some(pid.clone())
        } else {
            None
        };

        // Managed events retire their outbox row in the append transaction.
        // Ordinary events acknowledge after publication so the write does not
        // delay the live frame. Unknown or acknowledged ids are no-ops.
        let ack_id = outbox_ack_id(session_id, &session_event);

        // Session titles: a harness-suggested title is materialized onto
        // `sessions.suggested_title` (in real time, at ingestion) so the
        // orchestrator can read it as the session's display title without
        // walking the log. Captured before `session_event` moves into the
        // published frame; the write happens after `publish` (below) so it
        // never sits in front of the live SSE frame.
        let suggested_title =
            if let SessionEvent::HarnessTitleSuggested { title, .. } = &session_event {
                Some(title.clone())
            } else {
                None
            };

        // Ordinary attach signals wake delivery before duplicate suppression.
        // Managed signals must pass the atomic target check at append first.
        if managed_target.is_none() {
            self.wake_waiting_harness(session_id, kind).await;
        }

        // Drop a back-to-back duplicate waiting-state marker. The
        // upstream TTL bookkeeping in HarnessHub::reader_loop
        // already saw the event, so suppressing it here only
        // affects the persisted log + SSE bus.
        if delivery.is_none()
            && matches!(kind, "harness_idle" | "harness_parked" | "harness_busy")
            && last_kind
                .get(&session_id)
                .map(|v| *v == kind)
                .unwrap_or(false)
        {
            return Ok(());
        }

        let mut payload = serde_json::to_value(&session_event).map_err(|e| {
            crate::error::ApiError::Internal(format!("harness event serialize: {e}"))
        })?;
        // Postgres `jsonb` cannot represent U+0000 anywhere in a
        // string (SQLSTATE 22P05), and this payload carries raw guest
        // tool output — an `xxd` of a binary file puts literal NULs
        // into `result_summary`, the insert fails, and the event
        // vanishes from the session log (incident 2026-07-10: exactly
        // the two hexdumps of the corrupted files were the events
        // that dropped). Replace NUL with U+FFFD before PG sees it,
        // and rebuild the in-memory event from the sanitized payload
        // so the SSE surface serves the same bytes as the durable log.
        let mut session_event = session_event;
        if strip_jsonb_nul(&mut payload) {
            tracing::debug!(
                session_id = %session_id,
                kind,
                "harness event contained U+0000; sanitized for jsonb",
            );
            match serde_json::from_value::<SessionEvent>(payload.clone()) {
                Ok(ev) => session_event = ev,
                // Persisted payload is the authority; a rebuild
                // failure only leaves the live SSE copy with the
                // original NULs (legal JSON), never drops the event.
                Err(e) => {
                    tracing::warn!(error = %e, "sanitized event rebuild failed; SSE keeps original")
                }
            }
        }

        // Legacy token chunks are ephemeral and are not appended
        // to `session_events`. Fan them out cross-replica on the dedicated
        // `session_event_deltas` NOTIFY channel; every replica's
        // pg_listener re-broadcasts to its local bus, so a client on a
        // replica WITHOUT the harness connection still streams. The
        // producing replica also LISTENs that channel, so the NOTIFY echo
        // is the single delivery path — we do NOT publish locally here
        // (that would double-emit to this replica's own subscribers).
        // Best-effort: a dropped NOTIFY costs only animation, never
        // correctness — the durable `agent_message` (same message_id) is
        // the authoritative record and supersedes every chunk.
        if delivery.is_none() && kind == "agent_message_chunk" {
            if let Err(e) = meta
                .notify_session_delta(session_id, &payload)
                .instrument(ingest_step_span!("coord.harness_event.notify_delta"))
                .await
            {
                tracing::debug!(
                    session_id = %session_id,
                    error = %e,
                    "notify_session_delta failed; dropping ephemeral chunk",
                );
            }
            return Ok(());
        }

        let managed = managed_target.is_some();
        let idx = if let Some(target) = managed_target {
            let delivery = delivery.ok_or_else(|| {
                engram_core::MetaError::Conflict("managed event sequence is missing".into())
            })?;
            let accepted = meta
                .append_managed_harness_event(&engram_core::types::event::ManagedHarnessEvent {
                    target,
                    incarnation: delivery.incarnation,
                    seq: delivery.seq,
                    kind: kind.into(),
                    payload,
                    ack_id: ack_id.clone(),
                })
                .instrument(ingest_step_span!("coord.harness_event.append"))
                .await?;
            if accepted.outbox_acked {
                metrics::counter!(crate::metrics::OUTBOX_ACKED_TOTAL).increment(1);
            }
            self.wake_waiting_harness(session_id, kind).await;
            accepted.idx
        } else if let Some(delivery) = delivery {
            meta.append_session_event_idempotent(
                session_id,
                &format!(
                    "harness:{}:{}:{}",
                    delivery.binding_epoch, delivery.incarnation, delivery.seq
                ),
                kind,
                payload,
            )
            .instrument(ingest_step_span!("coord.harness_event.append"))
            .await?
        } else {
            Some(
                meta.append_session_event(session_id, kind, payload)
                    .instrument(ingest_step_span!("coord.harness_event.append"))
                    .await?,
            )
        };
        if let Some(idx) = idx {
            last_kind.insert(session_id, kind);

            // PR #556 review finding #2: publish FIRST. This is the
            // live SSE frame the ADR-0052 held user-echo waits on to
            // un-hold and render — the metric join below is a
            // synchronous PG round-trip that must never sit in front
            // of it (worst case: the query's full timeout delays
            // every run_started delivery, precisely when a
            // contended Postgres makes that delay most costly).
            let _publish = ingest_step_span!("coord.harness_event.publish").entered();
            events.publish(
                session_id,
                IndexedEvent {
                    idx,
                    event: session_event,
                    ephemeral: false,
                },
            );
        }

        // ADR 0073 fix: retire the durable outbox row this harness
        // event confirms. Placed AFTER `publish` so the ack's PG
        // write never sits in front of the live SSE frame (same
        // rationale as the metric join below). Managed sessions already
        // acknowledged atomically with the accepted event. Without this, the
        // delivery driver never learns the prompt was consumed and
        // redelivers it on every resume forever. The ack runs for a
        // replayed duplicate too (idx None): the first delivery may
        // have stored the event and died before this ack, and the
        // replay is the only retry there is. A failed ack withholds the
        // harness ack so the event is replayed again.
        if let Some(ack_id) = ack_id.as_ref().filter(|_| !managed) {
            match meta
                .outbox_ack(ack_id)
                .instrument(ingest_step_span!("coord.harness_event.outbox_ack"))
                .await
            {
                Ok(true) => {
                    metrics::counter!(crate::metrics::OUTBOX_ACKED_TOTAL).increment(1);
                }
                Ok(false) => {}
                Err(e) => {
                    tracing::warn!(
                        session_id = %session_id,
                        ack_id = %ack_id,
                        error = %e,
                        "outbox ack from harness event failed",
                    );
                    return Err(e.into());
                }
            }
        }

        if let Some(idx) = idx {
            let _ = idx;

            // Session titles: materialize the latest harness-suggested
            // title onto the session row (idempotent). Best-effort — a
            // failure only means the display title lags the log; the
            // event itself is already durably appended above.
            if let Some(title) = &suggested_title {
                if let Err(e) = meta.set_session_suggested_title(session_id, title).await {
                    tracing::warn!(
                        session_id = %session_id,
                        error = %e,
                        "set_session_suggested_title failed",
                    );
                }
            }

            // Issue #527 Phase 1: join this run-start against its
            // `prompt_received` receipt (one PG lookup per run-start —
            // runs are low-rate, acceptable per-event cost) and
            // record the true prompt→run-start latency. Skip
            // silently when there's no receipt (env-seeded initial
            // prompt) rather than treating it as an error.
            //
            // PR #556 review finding #1: the elapsed seconds come
            // back already computed PG-side (`NOW() - created_at`,
            // one clock) — no coordinator-process `Utc::now()` is
            // mixed in, so there's no coordinator/Postgres (or
            // cross-replica) clock skew to bias or drop samples.
            if let Some(pid) = &run_started_prompt_id {
                match meta
                    .prompt_received_seconds_ago(session_id, pid)
                    .instrument(ingest_step_span!("coord.harness_event.run_started_metric"))
                    .await
                {
                    Ok(Some(secs)) if secs >= 0.0 => {
                        metrics::histogram!(crate::metrics::PROMPT_TO_RUN_STARTED_SECONDS)
                            .record(secs);
                    }
                    Ok(Some(secs)) => {
                        // PG-side computation makes this all but
                        // unreachable in practice (would require
                        // Postgres's own clock to step backward
                        // between the two reads in one query) — kept
                        // as a defensive guard, not a routine branch.
                        tracing::warn!(
                            session_id = %session_id,
                            prompt_id = %pid,
                            secs,
                            "prompt_received_seconds_ago went negative; \
                             skipping implausible sample",
                        );
                    }
                    Ok(None) => {}
                    Err(e) => tracing::warn!(
                        session_id = %session_id,
                        prompt_id = %pid,
                        error = %e,
                        "prompt_received_seconds_ago lookup failed",
                    ),
                }
            }
        }
        Ok(())
    }
}

/// Replace every U+0000 in the JSON tree's strings (values AND object
/// keys) with U+FFFD, returning whether anything changed. Postgres
/// `jsonb` rejects NUL outright (SQLSTATE 22P05) — see the caller in
/// `harness_event_sink`; guest tool output is the only producer of NULs
/// in practice, but the sweep is total so no future field regresses.
fn strip_jsonb_nul(v: &mut serde_json::Value) -> bool {
    use serde_json::Value;
    match v {
        Value::String(s) if s.contains('\0') => {
            *s = s.replace('\0', "\u{FFFD}");
            true
        }
        Value::String(_) => false,
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= strip_jsonb_nul(item);
            }
            changed
        }
        Value::Object(map) => {
            let mut changed = false;
            for (_, val) in map.iter_mut() {
                changed |= strip_jsonb_nul(val);
            }
            if map.keys().any(|k| k.contains('\0')) {
                let entries: Vec<(String, Value)> = std::mem::take(map).into_iter().collect();
                for (k, val) in entries {
                    map.insert(k.replace('\0', "\u{FFFD}"), val);
                }
                changed = true;
            }
            changed
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::strip_jsonb_nul;
    #[test]
    fn strip_jsonb_nul_replaces_nul_everywhere_and_reports_change() {
        let mut v = serde_json::json!({
            "result_summary": "before\u{0000}after",
            "nested": { "arr": ["ok", "x\u{0000}y"], "clean": "fine" },
        });
        assert!(strip_jsonb_nul(&mut v));
        assert_eq!(v["result_summary"], "before\u{FFFD}after");
        assert_eq!(v["nested"]["arr"][1], "x\u{FFFD}y");
        assert_eq!(v["nested"]["clean"], "fine");

        // Untouched payloads report no change (the sink skips the
        // event rebuild on this path).
        let mut clean = serde_json::json!({"a": ["b"], "n": 3});
        assert!(!strip_jsonb_nul(&mut clean));

        // NUL in an object KEY is also scrubbed.
        let mut keyed = serde_json::Value::Object(
            [("k\u{0000}ey".to_string(), serde_json::json!("v"))]
                .into_iter()
                .collect(),
        );
        assert!(strip_jsonb_nul(&mut keyed));
        assert!(keyed.get("k\u{FFFD}ey").is_some());
    }
}
