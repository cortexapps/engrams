//! Durable teleport driver (ADR 0123 B).
//!
//! Teleport payloads are either `{source_host, reason}` for planned admission,
//! or `{teleport_id}` for a move that has already been admitted. The row's
//! phase is the recovery cursor. An op step marker never replaces that row.

use crate::error::ApiError;
use crate::session_ops::{OpCtx, OpOutcome};
use crate::state::{SessionEvent, SharedState};
use engram_core::types::host::{HostStatus, RetirementGrant};
use engram_core::types::session_op::{OpKind, OpState};
use engram_core::types::snapshot::{SnapshotMetadata, SnapshotRecord};
use engram_core::types::teleport::TeleportSettle;
use engram_core::types::teleport::*;
use engram_core::types::{BindingDisposition, SessionState};
use engram_core::{HostId, SandboxError, SessionId};
use std::time::Duration;
use tracing::Instrument as _;

/// How long one release attempt waits for the destination's memory
/// drain, and how long the op then gives the session lane back.
const RELEASE_DRAIN_SLICE: Duration = Duration::from_secs(1);
const RELEASE_POLL: Duration = Duration::from_secs(1);

#[derive(Clone, Debug)]
pub struct TeleportConfig {
    pub poll_interval: Duration,
    pub max_open_per_dest: u32,
}
impl Default for TeleportConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(10),
            max_open_per_dest: 1,
        }
    }
}
pub fn spawn(cfg: TeleportConfig, state: SharedState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut timer = engram_core::periodic(cfg.poll_interval);
        loop {
            timer.tick().await;
            if let Err(e) = run_once(&cfg, &state).await {
                tracing::warn!(error=%e,"teleport scan failed");
            }
        }
    })
}
pub async fn run_once(
    cfg: &TeleportConfig,
    state: &SharedState,
) -> Result<(), Box<dyn std::error::Error>> {
    for host in state.services.meta.list_retiring_hosts().await? {
        plan_host_teleports_with_limit(
            state,
            host.id,
            TeleportReason::RetireHost,
            cfg.max_open_per_dest,
        )
        .await;
        if matches!(
            state
                .services
                .meta
                .grant_host_retirement(host.id, state.services.clock.now_utc())
                .await?,
            RetirementGrant::Granted
        ) {
            tracing::info!(host_id=%host.id,"host retirement granted");
            metrics::counter!("engram_host_retirement_granted_total").increment(1);
        }
    }
    for row in state.services.meta.list_open_teleports().await? {
        if !state
            .services
            .meta
            .op_pending_exists(row.session_id, OpKind::Teleport)
            .await?
        {
            enqueue_deferred(
                state,
                row.session_id,
                OpKind::Teleport,
                serde_json::json!({"teleport_id":row.id,"max_open_per_dest":cfg.max_open_per_dest}),
                Some(&format!("teleport:{}", row.id)),
            )
            .await?;
        }
    }
    Ok(())
}
#[derive(Default)]
pub(crate) struct PlanReport {
    pub planned: Vec<SessionId>,
    pub descended: Vec<SessionId>,
    pub skipped: u32,
}
pub(crate) async fn plan_host_teleports(
    state: &SharedState,
    host: HostId,
    reason: TeleportReason,
) -> PlanReport {
    plan_host_teleports_with_limit(
        state,
        host,
        reason,
        TeleportConfig::default().max_open_per_dest,
    )
    .await
}
async fn plan_host_teleports_with_limit(
    state: &SharedState,
    host: HostId,
    reason: TeleportReason,
    max_open_per_dest: u32,
) -> PlanReport {
    let mut report = PlanReport::default();
    let assignments = match state
        .services
        .meta
        .list_resident_sandbox_assignments_on_host(host)
        .await
    {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!(%host,error=%e,"teleport planning failed");
            return report;
        }
    };
    for (id, _, status) in assignments {
        let result = match status {
            SessionState::Active => enqueue_deferred(
                state,
                id,
                OpKind::Teleport,
                serde_json::json!({"source_host":host,"reason":reason,"max_open_per_dest":max_open_per_dest}),
                Some(&format!("teleport:{host}:{id}")),
            )
            .await
            .map(|_| {
                report.planned.push(id);
            }),
            SessionState::Parked => match state.services.meta.get_session(id).await {
                Ok(s) => crate::idle_evictor::descend_parked_session(state, &s, "teleport")
                    .await
                    .map(|done| {
                        if done {
                            report.descended.push(id)
                        } else {
                            report.skipped += 1
                        }
                    }),
                Err(e) => Err(e),
            },
            _ => {
                report.skipped += 1;
                continue;
            }
        };
        if let Err(e) = result {
            report.skipped += 1;
            tracing::warn!(session_id=%id,error=%e,"teleport planning failed");
        }
    }
    report
}

async fn enqueue_deferred(
    state: &SharedState,
    id: SessionId,
    kind: OpKind,
    payload: serde_json::Value,
    key: Option<&str>,
) -> Result<(), engram_core::MetaError> {
    if let engram_core::types::session_op::EnqueueOutcome::Claimed(op) =
        crate::session_ops::enqueue_claim(state, id, kind, payload, key).await?
    {
        state
            .services
            .meta
            .op_requeue_with_backoff(
                op.id,
                op.epoch.expect("claimed epoch"),
                Duration::ZERO,
                "teleport scheduled",
            )
            .await?;
    }
    Ok(())
}

pub(crate) async fn admit_for_rpc(
    state: &SharedState,
    id: SessionId,
    target: Option<HostId>,
) -> Result<TeleportRow, ApiError> {
    let claim=crate::session_ops::OpClaim::try_acquire(state,id,OpKind::Teleport,serde_json::json!({"source_host":state.services.meta.get_session(id).await?.host_id,"reason":TeleportReason::Ui})).await?
        .ok_or_else(||ApiError::Conflict("busy_lane".into()))?;
    let admitted = steps::admit(&claim.as_ctx(), target, TeleportReason::Ui).await;
    match admitted {
        Ok(TeleportAdmitOutcome::Admitted(row)) => {
            // Queue the durable row while the exclusive admission claim still owns the lane.
            enqueue_deferred(
                state,
                id,
                OpKind::Teleport,
                serde_json::json!({"teleport_id":row.id}),
                Some(&format!("teleport:{}", row.id)),
            )
            .await?;
            claim.finish(OpState::Done, None).await;
            Ok(*row)
        }
        other => {
            claim.finish(OpState::Done, None).await;
            match other {
                Ok(TeleportAdmitOutcome::NoFit) => Err(ApiError::Conflict(
                    "no_fit: no candidate host has room for the session, or each one \
                     already receives a move"
                        .into(),
                )),
                Ok(TeleportAdmitOutcome::SessionNotActive(status)) => Err(ApiError::Conflict(
                    format!("not_active: the session is {}", status.as_str()),
                )),
                Ok(TeleportAdmitOutcome::Fenced) => Err(ApiError::Conflict("busy_lane".into())),
                Err(e) => Err(e),
                Ok(TeleportAdmitOutcome::Admitted(_)) => unreachable!(),
            }
        }
    }
}

pub(crate) async fn drive(ctx: &OpCtx<'_>) -> OpOutcome {
    match drive_inner(ctx).await {
        Ok(out) => out,
        Err(e) => OpOutcome::Retry(e.to_string()),
    }
}
async fn drive_inner(ctx: &OpCtx<'_>) -> Result<OpOutcome, ApiError> {
    loop {
        let Some(row) = ctx
            .state
            .services
            .meta
            .open_teleport_for_session(ctx.op.session_id)
            .await?
        else {
            if ctx.op.payload.get("teleport_id").is_some() {
                return Ok(OpOutcome::Done);
            }
            let s = ctx
                .state
                .services
                .meta
                .get_session(ctx.op.session_id)
                .await?;
            let source: Option<HostId> = ctx
                .op
                .payload
                .get("source_host")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            if source.is_none() || source != s.host_id {
                return Ok(OpOutcome::Done);
            }
            let reason = ctx
                .op
                .payload
                .get("reason")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or(TeleportReason::RetireHost);
            match steps::admit(ctx, None, reason).await {
                Ok(TeleportAdmitOutcome::Admitted(_)) => continue,
                Ok(_) => return Ok(OpOutcome::Done),
                // Handled like no fit: the session stays on its source, and
                // a retiring host keeps it as a visible blocker that the
                // planner tries again each tick.
                Err(ApiError::FeatureDisabled(why)) => {
                    tracing::warn!(session_id = %ctx.op.session_id, reason = %why,
                        "teleport: this build cannot move the session; it stays on its source");
                    return Ok(OpOutcome::Done);
                }
                Err(e) => return Err(e),
            }
        };
        if !ctx.step(row.phase.as_str()).await {
            return Ok(OpOutcome::Done);
        }
        let session = ctx.state.services.meta.get_session(row.session_id).await?;
        // Another op (a destroy, the dead-host sweep, a capture) can end
        // or settle the session between two attempts of this op. Neither
        // side of the move is then bound, so the move fails and both
        // sandboxes go.
        if session.sandbox_id.is_none()
            && (session.status.is_terminal() || session.status == SessionState::Idle)
        {
            let error = match (session.status, row.phase) {
                (SessionState::Completed | SessionState::Failed, _) => "session_ended",
                (_, TeleportPhase::RollingBack) => "source_lost_during_rollback",
                (_, TeleportPhase::Attached) => "peer_lost",
                _ => "dest_lost_after_blackout",
            };
            steps::destroy_destination(ctx, &row).await?;
            ctx.state
                .services
                .meta
                .teleport_settle(
                    row.id,
                    ctx.epoch,
                    TeleportSettle {
                        error: error.into(),
                        session: None,
                        entomb_source: true,
                    },
                )
                .await?;
            return Ok(OpOutcome::Done);
        }
        let span = tracing::info_span!(
            "coord.teleport_step",
            teleport_id = %row.id,
            session_id = %row.session_id,
            phase = row.phase.as_str(),
            kind = ?row.kind,
            pause_ms = tracing::field::Empty,
            disk_drain_ms = tracing::field::Empty,
            vmstate_ms = tracing::field::Empty,
            scan_ms = tracing::field::Empty,
            sealed_chunks = tracing::field::Empty,
            sealed_disk_blocks = tracing::field::Empty,
            blackout_ms = tracing::field::Empty,
        );
        let step = async {
            match row.phase {
                TeleportPhase::Admitted => steps::capture(ctx, &row).await,
                TeleportPhase::Captured => steps::restore(ctx, &row).await,
                TeleportPhase::Restored => steps::commit(ctx, &row).await,
                TeleportPhase::Committed => steps::attach(ctx, &row).await,
                TeleportPhase::Attached => steps::release(ctx, &row).await,
                TeleportPhase::RollingBack => steps::rollback(ctx, &row).await,
                TeleportPhase::Done | TeleportPhase::Aborted | TeleportPhase::Failed => {
                    Ok(Some(OpOutcome::Done))
                }
            }
        };
        let outcome = step.instrument(span).await?;
        if let Some(outcome) = outcome {
            return Ok(outcome);
        }
    }
}
async fn advance(
    ctx: &OpCtx<'_>,
    row: &TeleportRow,
    to: TeleportPhase,
    patch: TeleportPatch,
) -> Result<Option<OpOutcome>, ApiError> {
    Ok((!ctx
        .state
        .services
        .meta
        .teleport_advance(row.id, row.phase, to, patch, ctx.epoch)
        .await?)
        .then_some(OpOutcome::Done))
}
async fn rollback_begin(
    ctx: &OpCtx<'_>,
    row: &TeleportRow,
    error: String,
) -> Result<Option<OpOutcome>, ApiError> {
    advance(
        ctx,
        row,
        TeleportPhase::RollingBack,
        TeleportPatch {
            error: Some(error),
            ..Default::default()
        },
    )
    .await
}
/// What `host_meets_capabilities` found for the capability it named.
fn capability_status(caps: &engram_core::types::host::HostCapabilities, missing: &str) -> String {
    let status = match missing.trim_start_matches("live:") {
        "grpc_self_connect" => &caps.grpc_self_connect,
        "bundle_stamp" => &caps.bundle_stamp,
        "base_shm_tmpfs" => &caps.base_shm_tmpfs,
        "uffd_minor_shmem" => &caps.uffd_minor_shmem,
        "session_disk" => &caps.session_disk,
        "backend" => return format!("backend is {}", caps.backend),
        "fc_snapshot_version" => {
            return format!(
                "target reports {}",
                caps.fc_snapshot_version.as_deref().unwrap_or("none")
            )
        }
        _ => return "no detail".into(),
    };
    format!("{status:?}")
}

/// A dead or retired host, or one whose row was deleted: nothing can
/// answer for the sandbox any more.
async fn source_gone(ctx: &OpCtx<'_>, row: &TeleportRow) -> Result<bool, ApiError> {
    Ok(ctx
        .state
        .services
        .meta
        .get_host(row.source_host_id)
        .await?
        .is_none_or(|h| matches!(h.status, HostStatus::Dead | HostStatus::Retired)))
}

mod steps {
    use super::*;
    async fn live_metadata(
        _ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<SnapshotMetadata, ApiError> {
        serde_json::from_value(
            row.live_payload
                .clone()
                .ok_or_else(|| ApiError::Internal("live teleport has no restore payload".into()))?,
        )
        .map_err(|e| ApiError::Internal(format!("live restore payload: {e}")))
    }
    async fn capture_live(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        let state = ctx.state;
        let host = match state.host_registry.backend_for(row.source_host_id).await {
            Ok(host) => host,
            Err(e) => return rollback_begin(ctx, row, e.to_string()).await,
        };
        if row.export_id.is_none() {
            let presetup = match host
                .migration_presetup(row.source_sandbox_id, ctx.fence())
                .await
            {
                Ok(p) => p,
                Err(SandboxError::InvalidSpec(_)) => {
                    return advance(
                        ctx,
                        row,
                        TeleportPhase::Admitted,
                        TeleportPatch {
                            kind: Some(TeleportKind::Snapshot),
                            ..Default::default()
                        },
                    )
                    .await
                }
                Err(e) => return rollback_begin(ctx, row, e.to_string()).await,
            };
            let session = state.services.meta.get_session(row.session_id).await?;
            let durable = state
                .services
                .meta
                .latest_snapshot_for_session(row.session_id)
                .await?;
            let source = state.services.meta.get_host(row.source_host_id).await?;
            let peer_hints = source_peer_hints(state, source.as_ref());
            let source_addr = source
                .and_then(|h| h.host_addr)
                .ok_or_else(|| ApiError::Unavailable("source host has no address".into()))?;
            let hostpart = source_addr
                .trim_start_matches("http://")
                .trim_start_matches("https://");
            let hostname = hostpart.rsplit_once(':').map_or(hostpart, |(h, _)| h);
            let peer_addr = format!("{hostname}:{}", presetup.peer_port);
            let base = crate::api::snapshot::base_manifests_for_image(state, &session.image).await;
            let metadata = SnapshotMetadata {
                id: engram_core::SnapshotId::from(state.services.entropy.uuid()),
                size_bytes: durable.as_ref().map_or(0, |s| s.size_bytes),
                created_at: state.services.clock.now_utc(),
                image_version: durable
                    .as_ref()
                    .map_or_else(|| session.image.clone(), |s| s.image_version.clone()),
                swap_manifest: presetup.swap_manifest_ref,
                disk_manifest: presetup.disk_manifest_ref,
                memory_manifest: Some(presetup.memory_manifest_ref),
                base_memory_manifest: base.memory,
                base_disk_manifest: base.disk,
                migration_source: Some(engram_core::types::snapshot::MigrationSourceInfo {
                    export_id: presetup.export_id.clone(),
                    source_addr,
                    memory_manifest_json: presetup.memory_manifest_json,
                    memory_manifest_ref: presetup.memory_manifest_ref,
                    hot_chunks: presetup.hot_chunks,
                    post_copy: true,
                    peer_addr: Some(peer_addr),
                    peer_token: Some(presetup.peer_token),
                    sidecar_json: presetup.sidecar_json,
                }),
                source_sandbox_id: None,
                state_blob_key: None,
                sidecar_blob_key: None,
                rootfs_blob_key: None,
                working_set_blob_key: None,
                aux_bundles: durable.map(|s| s.aux_bundles).unwrap_or_default(),
                paused_at: None,
                peer_hints,
            };
            return advance(
                ctx,
                row,
                TeleportPhase::Admitted,
                TeleportPatch {
                    export_id: Some(presetup.export_id),
                    live_payload: Some(
                        serde_json::to_value(metadata)
                            .map_err(|e| ApiError::Internal(e.to_string()))?,
                    ),
                    ..Default::default()
                },
            )
            .await;
        }
        let metadata = live_metadata(ctx, row).await?;
        let dest = state.host_registry.backend_for(row.dest_host_id).await?;
        let fence = ctx.fence();
        let mut task = tokio::task::JoinSet::new();
        task.spawn(async move { dest.restore(metadata, fence).await });
        let captured = host
            .migration_capture_postcopy(
                row.source_sandbox_id,
                row.export_id.as_deref().expect("export set"),
                ctx.fence(),
            )
            .await;
        let captured = match captured {
            Ok(out) => out,
            Err(e) => {
                task.abort_all();
                let error = if matches!(e, SandboxError::NotFound | SandboxError::AlreadyExists)
                    || e.to_string().contains("presetup")
                {
                    "live_export_lost".into()
                } else {
                    e.to_string()
                };
                return rollback_begin(ctx, row, error).await;
            }
        };
        let span = tracing::Span::current();
        span.record("pause_ms", captured.pause_ms);
        span.record("disk_drain_ms", captured.disk_drain_ms);
        span.record("vmstate_ms", captured.vmstate_ms);
        span.record("scan_ms", captured.scan_ms);
        span.record("sealed_chunks", captured.sealed_chunks);
        span.record("sealed_disk_blocks", captured.sealed_disk_blocks);
        if let Some(out) =
            advance(ctx, row, TeleportPhase::Captured, TeleportPatch::default()).await?
        {
            task.abort_all();
            return Ok(Some(out));
        }
        let mut captured_row = row.clone();
        captured_row.phase = TeleportPhase::Captured;
        let restored = task
            .join_next()
            .await
            .expect("restore task")
            .map_err(|e| ApiError::Unavailable(e.to_string()))?;
        if restored.is_ok() {
            // The source host's pause stamp to the coordinator's receipt of
            // the restore: an upper bound across two clocks.
            span.record(
                "blackout_ms",
                state.services.clock.now_utc().timestamp_millis() - captured.paused_at_unix_ms,
            );
        }
        finish_live_restore(ctx, &captured_row, restored).await
    }
    async fn finish_live_restore(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
        result: Result<engram_core::SandboxId, SandboxError>,
    ) -> Result<Option<OpOutcome>, ApiError> {
        match result {
            Ok(id) => {
                ctx.state
                    .host_registry
                    .record_sandbox_owner(id, row.dest_host_id);
                advance(
                    ctx,
                    row,
                    TeleportPhase::Restored,
                    TeleportPatch {
                        dest_sandbox_id: Some(id),
                        ..Default::default()
                    },
                )
                .await
            }
            Err(SandboxError::NotFound | SandboxError::AlreadyExists) => {
                rollback_begin(ctx, row, "live_export_lost".into()).await
            }
            // The destination refused the guest's memory image (for
            // example, a guest still on a raw swap file). Every host
            // refuses it the same way, so a retry cannot help; abort the
            // export and keep the source running.
            Err(e)
                if matches!(e, SandboxError::MemoryImageUnusable(_))
                    || e.to_string().contains("postcopy-never-loaded") =>
            {
                ctx.state
                    .host_registry
                    .backend_for(row.source_host_id)
                    .await?
                    .migration_abort(
                        row.source_sandbox_id,
                        row.export_id.as_deref().expect("live export"),
                        ctx.fence(),
                    )
                    .await?;
                rollback_begin(ctx, row, e.to_string()).await
            }
            Err(e) => match abort_unserved(ctx, row).await {
                Ok(true) => rollback_begin(ctx, row, e.to_string()).await,
                // The state was served, so the destination can run it, or
                // the source cannot say. A missing export is no answer: the
                // export registry does not survive a host-agent restart.
                // Resuming the source could fork the guest.
                Ok(false) | Err(_) if ctx.op.attempts <= 3 => {
                    Ok(Some(OpOutcome::Retry(e.to_string())))
                }
                Ok(false) | Err(_) => {
                    fail_move(ctx, row, &format!("dest_lost_after_blackout: {e}"), false).await
                }
            },
        }
    }
    /// Abort the export on the source if no destination fetched its
    /// state. A host without the RPC answers an error, never `Ok(true)`.
    async fn abort_unserved(ctx: &OpCtx<'_>, row: &TeleportRow) -> Result<bool, SandboxError> {
        ctx.state
            .host_registry
            .backend_for(row.source_host_id)
            .await?
            .migration_abort_unserved(
                row.source_sandbox_id,
                row.export_id.as_deref().expect("live export"),
                ctx.fence(),
            )
            .await
    }
    async fn destination_gone(ctx: &OpCtx<'_>, row: &TeleportRow) -> Result<bool, ApiError> {
        Ok(ctx
            .state
            .services
            .meta
            .get_host(row.dest_host_id)
            .await?
            .is_none_or(|h| matches!(h.status, HostStatus::Dead | HostStatus::Retired)))
    }
    pub(super) async fn destroy_destination(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<(), ApiError> {
        if let Some(sandbox) = row.dest_sandbox_id {
            if !destination_gone(ctx, row).await? {
                match ctx
                    .state
                    .host_registry
                    .backend_for(row.dest_host_id)
                    .await?
                    .destroy(sandbox, ctx.fence())
                    .await
                {
                    Ok(()) | Err(SandboxError::NotFound) => {}
                    Err(e) => return Err(e.into()),
                }
            }
            ctx.state
                .services
                .meta
                .record_sandbox_tombstone(row.dest_host_id, sandbox, Some(row.session_id))
                .await?;
        }
        Ok(())
    }
    async fn fail_move(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
        error: &str,
        allow_snapshot: bool,
    ) -> Result<Option<OpOutcome>, ApiError> {
        let state = ctx.state;
        destroy_destination(ctx, row).await?;
        let session = state.services.meta.get_session(row.session_id).await?;
        // Release runs after attach. Return through Evacuating before detaching.
        if session.status == SessionState::Active {
            crate::session_ops::transition_with_fence(
                state,
                row.session_id,
                ctx.fence(),
                SessionState::Evacuating,
                BindingDisposition::Retain,
            )
            .await?;
        }
        let target = settle_target(ctx, row, &session, allow_snapshot).await?;
        // The source tombstone, the session's terminal state, and the
        // failed row land in ONE fenced transaction: a driver that lost the
        // lane writes none of them.
        state
            .services
            .meta
            .teleport_settle(
                row.id,
                ctx.epoch,
                TeleportSettle {
                    error: error.into(),
                    session: Some(target),
                    entomb_source: true,
                },
            )
            .await?;
        Ok(Some(OpOutcome::Done))
    }
    /// Where a session rests when its move fails: the dead-host predicate
    /// (`recovery_target`: Idle with a recoverable snapshot, Dead
    /// otherwise), except that a session parked at
    /// Created by a deterministic spawn failure has no Dead edge and rests
    /// at Failed. `allow_snapshot = false` discards the snapshot evidence
    /// (the move itself produced it and it is not trusted).
    async fn settle_target(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
        session: &engram_core::types::Session,
        allow_snapshot: bool,
    ) -> Result<SessionState, ApiError> {
        let has_recoverable_snapshot = allow_snapshot
            && ctx
                .state
                .services
                .meta
                .latest_snapshot_for_session(row.session_id)
                .await?
                .is_some_and(|s| s.recoverable);
        let target = crate::dead_host::recovery_target(has_recoverable_snapshot);
        Ok(match (session.status, target) {
            (SessionState::Created, SessionState::Dead) => SessionState::Failed,
            (_, t) => t,
        })
    }

    pub(super) async fn admit(
        ctx: &OpCtx<'_>,
        target: Option<HostId>,
        reason: TeleportReason,
    ) -> Result<TeleportAdmitOutcome, ApiError> {
        let state = ctx.state;
        let session = state.services.meta.get_session(ctx.op.session_id).await?;
        if session.status != SessionState::Active {
            return Ok(TeleportAdmitOutcome::SessionNotActive(session.status));
        }
        // Refused before a row exists: the session stays on its source.
        crate::feature::check_stored(state, &session).await?;
        let (mem, cpu) =
            crate::boot_materializer::resolve_resume_budget(&state.services.meta, &session)
                .await
                .ok_or_else(|| ApiError::Unavailable("teleport budget unavailable".into()))?;
        // Two candidate sets: hosts that can restore a post-copy export
        // (the substrate probes `Ok`, backend Firecracker — the migration
        // restore forces UFFD) and hosts that can restore a snapshot. The
        // kind follows the destination: live when a live-capable
        // destination exists (the source may still downgrade at
        // presetup), snapshot otherwise. A pinned target decides alone.
        let fc_snapshot_version = match session.host_id {
            Some(h) => state.services.meta.fc_snapshot_version_for_host(h).await?,
            None => None,
        };
        let caps_for = |live: bool| crate::placement::CapabilityRequirements {
            needs_uffd_substrate: true,
            needs_live_substrate: live,
            fc_snapshot_version: fc_snapshot_version.clone(),
        };
        let context_for =
            |caps: crate::placement::CapabilityRequirements| crate::placement::ScheduleContext {
                repo: &session.image,
                image_version: "",
                snapshot_host: None,
                memory_mib: Some(mem),
                cpu_budget_vcpus: Some(cpu),
                required_image_digest: None,
                exclude_host: session.host_id,
                prefer_host: None,
                caps,
                prefer_bundles: &[],
            };
        let candidates_for = |caps: crate::placement::CapabilityRequirements| {
            let context = context_for(caps);
            async move {
                crate::placement::candidates_for(
                    state.services.meta.as_ref(),
                    &context,
                    state.services.clock.now_utc(),
                )
                .await
                .map(|c| c.hosts)
                .map_err(|e| ApiError::Unavailable(format!("placement: {e:?}")))
            }
        };
        let (kind, candidates) = if let Some(target) = target {
            let host = state
                .services
                .meta
                .get_host(target)
                .await?
                .ok_or_else(|| ApiError::Conflict("no_fit".into()))?;
            if host.cordoned {
                return Err(ApiError::Conflict("target_cordoned".into()));
            }
            let kind = if crate::placement::host_meets_capabilities(&host, &caps_for(true)).is_ok()
            {
                TeleportKind::Live
            } else {
                match crate::placement::host_meets_capabilities(&host, &caps_for(false)) {
                    Ok(()) => TeleportKind::Snapshot,
                    Err(missing) => {
                        return Err(ApiError::Conflict(format!(
                            "target_lacks_capability: {missing} ({})",
                            capability_status(&host.capabilities, missing)
                        )));
                    }
                }
            };
            let caps = caps_for(kind == TeleportKind::Live);
            let candidates = candidates_for(caps.clone()).await?;
            if !candidates.contains(&target) {
                let reason = crate::placement::exclusion_summary(
                    std::slice::from_ref(&host),
                    &context_for(caps),
                    state.services.clock.now_utc(),
                    crate::placement::placement_ttl(),
                )
                .pop()
                .map_or_else(String::new, |(_, reason)| reason);
                return Err(ApiError::Conflict(format!(
                    "no_fit: target host {target} is not a candidate ({reason})"
                )));
            }
            (kind, candidates)
        } else {
            let live = candidates_for(caps_for(true)).await?;
            if live.is_empty() {
                (
                    TeleportKind::Snapshot,
                    candidates_for(caps_for(false)).await?,
                )
            } else {
                (TeleportKind::Live, live)
            }
        };
        state
            .services
            .meta
            .teleport_admit(TeleportAdmitRequest {
                id: engram_core::TeleportId::from(state.services.entropy.uuid()),
                session_id: session.id,
                reason,
                epoch: ctx.epoch,
                candidates,
                pinned_dest: target,
                mem_budget_mib: i64::from(mem),
                cpu_budget_vcpus: i64::from(cpu),
                max_open_per_dest: ctx
                    .op
                    .payload
                    .get("max_open_per_dest")
                    .and_then(|n| n.as_u64())
                    .and_then(|n| u32::try_from(n).ok())
                    .unwrap_or(TeleportConfig::default().max_open_per_dest),
                kind,
            })
            .await
            .map_err(Into::into)
    }
    pub(super) async fn capture(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        if row.kind == TeleportKind::Live {
            return capture_live(ctx, row).await;
        }
        let host = match ctx
            .state
            .host_registry
            .backend_for(row.source_host_id)
            .await
        {
            Ok(host) => host,
            Err(e) => return rollback_begin(ctx, row, e.to_string()).await,
        };
        let captured = host.snapshot_hold(row.source_sandbox_id, ctx.fence()).await;
        let metadata = match captured {
            Ok(m) => m,
            Err(e) => return rollback_begin(ctx, row, e.to_string()).await,
        };
        let record = SnapshotRecord {
            id: metadata.id,
            session_id: Some(row.session_id),
            host_id: Some(row.source_host_id),
            image_version: metadata.image_version.clone(),
            size_bytes: metadata.size_bytes,
            created_at: metadata.created_at,
            last_accessed_at: ctx.state.services.clock.now_utc(),
            swap_manifest: metadata.swap_manifest,
            disk_manifest: metadata.disk_manifest,
            memory_manifest: metadata.memory_manifest,
            recoverable: crate::api::snapshot::verify_snapshot_recoverable(
                ctx.state.services.blob.as_ref(),
                metadata.disk_manifest.as_ref(),
                metadata.memory_manifest.as_ref(),
                metadata.swap_manifest.as_ref(),
            )
            .await,
            aux_bundles: metadata.aux_bundles,
            events_cursor: None,
            fc_snapshot_version: ctx
                .state
                .services
                .meta
                .fc_snapshot_version_for_host(row.source_host_id)
                .await?,
        };
        if !ctx
            .state
            .services
            .meta
            .fenced_record_snapshot(record, ctx.epoch)
            .await?
        {
            return Ok(Some(OpOutcome::Done));
        }
        advance(
            ctx,
            row,
            TeleportPhase::Captured,
            TeleportPatch {
                snapshot_id: Some(metadata.id),
                ..Default::default()
            },
        )
        .await
    }
    pub(super) async fn restore(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        if row.kind == TeleportKind::Live {
            let metadata = live_metadata(ctx, row).await?;
            let result = ctx
                .state
                .host_registry
                .backend_for(row.dest_host_id)
                .await?
                .restore(metadata, ctx.fence())
                .await;
            return finish_live_restore(ctx, row, result).await;
        }
        let state = ctx.state;
        let snapshot =
            state
                .services
                .meta
                .get_snapshot(row.snapshot_id.ok_or_else(|| {
                    ApiError::Internal("captured teleport has no snapshot".into())
                })?)
                .await?
                .ok_or_else(|| ApiError::Internal("teleport snapshot missing".into()))?;
        let session = state.services.meta.get_session(row.session_id).await?;
        let source = state.services.meta.get_host(row.source_host_id).await?;
        let peer_hints = source_peer_hints(state, source.as_ref());
        let base = crate::api::snapshot::base_manifests_for_image(state, &session.image).await;
        let metadata = SnapshotMetadata {
            id: snapshot.id,
            size_bytes: snapshot.size_bytes,
            created_at: snapshot.created_at,
            image_version: snapshot.image_version,
            swap_manifest: snapshot.swap_manifest,
            disk_manifest: snapshot.disk_manifest,
            memory_manifest: snapshot.memory_manifest,
            base_memory_manifest: base.memory,
            base_disk_manifest: base.disk,
            migration_source: None,
            source_sandbox_id: None,
            state_blob_key: Some(engram_chunk_store::snapshot_blob::state_blob_key(
                snapshot.id,
            )),
            sidecar_blob_key: Some(engram_chunk_store::snapshot_blob::sidecar_blob_key(
                snapshot.id,
            )),
            rootfs_blob_key: None,
            working_set_blob_key: None,
            aux_bundles: snapshot.aux_bundles,
            paused_at: None,
            peer_hints,
        };
        let host = match state.host_registry.backend_for(row.dest_host_id).await {
            Ok(host) => host,
            Err(e) => return rollback_begin(ctx, row, e.to_string()).await,
        };
        match host.restore(metadata, ctx.fence()).await {
            Ok(id) => {
                state
                    .host_registry
                    .record_sandbox_owner(id, row.dest_host_id);
                advance(
                    ctx,
                    row,
                    TeleportPhase::Restored,
                    TeleportPatch {
                        dest_sandbox_id: Some(id),
                        ..Default::default()
                    },
                )
                .await
            }
            Err(e) => rollback_begin(ctx, row, e.to_string()).await,
        }
    }
    pub(super) async fn commit(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        match ctx
            .state
            .services
            .meta
            .teleport_commit(row.id, ctx.epoch)
            .await?
        {
            Some(_) => {
                ctx.state
                    .host_registry
                    .invalidate_sandbox(row.source_sandbox_id);
                Ok(None)
            }
            None => rollback_begin(ctx, row, "commit_conflict".into()).await,
        }
    }
    pub(super) async fn attach(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        if destination_gone(ctx, row).await? {
            return fail_move(ctx, row, "dest_lost_after_blackout", true).await;
        }
        let state = ctx.state;
        let session = state.services.meta.get_session(row.session_id).await?;
        let sandbox = row.dest_sandbox_id.ok_or_else(|| {
            ApiError::Internal("committed teleport has no destination sandbox".into())
        })?;
        // A restart after the state transition still has to release the source.
        if matches!(session.status, SessionState::Active | SessionState::Created)
            && session.sandbox_id == Some(sandbox)
        {
            return advance(ctx, row, TeleportPhase::Attached, TeleportPatch::default()).await;
        }
        let (epoch, attached) = state
            .services
            .meta
            .session_binding_generations(row.session_id)
            .await?;
        if attached >= epoch {
            return finish_attach(ctx, row).await;
        }
        crate::api::snapshot::bind_harness_generation(state, row.session_id, sandbox, epoch)
            .await?;
        let plan =
            crate::boot_materializer::materialize_snapshot_resume(state, &session, sandbox, epoch)
                .await?;
        attach_plan(ctx, row, plan, epoch).await
    }
    pub(super) async fn attach_plan(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
        plan: crate::boot_materializer::HarnessPlan,
        epoch: u64,
    ) -> Result<Option<OpOutcome>, ApiError> {
        let state = ctx.state;
        let sandbox = row.dest_sandbox_id.expect("committed destination");
        if let crate::boot_materializer::HarnessPlan::Spawn { agent, policy } = plan {
            let host = state.host_registry.backend_for(row.dest_host_id).await?;
            match host.start_agent(sandbox, agent, *policy, ctx.fence()).await {
                Ok(()) => {}
                // The same classification ordinary resume uses: a guest
                // that cannot spawn this harness today will not spawn it
                // on retry, so the session rests at Created (/exec → 409).
                Err(e)
                    if matches!(&e, SandboxError::InvalidSpec(_))
                        || matches!(&e, SandboxError::HarnessSpawn { kind, .. }
                            if engram_core::harness_spawn_kind_is_deterministic(kind)) =>
                {
                    let error = e.to_string();
                    crate::session_ops::transition_with_fence_emitting(
                        state,
                        row.session_id,
                        ctx.fence(),
                        SessionState::Created,
                        BindingDisposition::Retain,
                        vec![SessionEvent::StatusChanged {
                            from: SessionState::Evacuating,
                            to: SessionState::Created,
                            at: state.services.clock.now_utc(),
                        }],
                    )
                    .await?;
                    return advance(
                        ctx,
                        row,
                        TeleportPhase::Attached,
                        TeleportPatch {
                            error: Some(error),
                            ..Default::default()
                        },
                    )
                    .await;
                }
                Err(e) => return Err(e.into()),
            }
            // The executor heartbeat stays active here. This 5 s wait is
            // below its 180 s stale-claim reclaim threshold.
            let started = state.services.clock.now_mono();
            for _ in 0..50 {
                let (_, attached) = state
                    .services
                    .meta
                    .session_binding_generations(row.session_id)
                    .await?;
                if attached >= epoch {
                    return finish_attach(ctx, row).await;
                }
                let remaining = Duration::from_secs(5)
                    .saturating_sub(state.services.clock.now_mono().saturating_sub(started));
                if remaining.is_zero() {
                    break;
                }
                state
                    .services
                    .clock
                    .sleep(Duration::from_millis(100).min(remaining))
                    .await;
            }
            // Read again after the final sleep before we yield the claim.
            let (_, attached) = state
                .services
                .meta
                .session_binding_generations(row.session_id)
                .await?;
            if attached < epoch {
                return Ok(Some(OpOutcome::RetryAfter(
                    Duration::from_millis(500),
                    "waiting for harness generation".into(),
                )));
            }
        }
        finish_attach(ctx, row).await
    }

    async fn finish_attach(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        let state = ctx.state;
        let mut events = vec![SessionEvent::StatusChanged {
            from: SessionState::Evacuating,
            to: SessionState::Active,
            at: state.services.clock.now_utc(),
        }];
        if let Some(snapshot_id) = row.snapshot_id {
            events.insert(
                0,
                SessionEvent::Resumed {
                    snapshot_id,
                    at: state.services.clock.now_utc(),
                },
            );
        }
        crate::session_ops::transition_with_fence_emitting(
            state,
            row.session_id,
            ctx.fence(),
            SessionState::Active,
            BindingDisposition::Retain,
            events,
        )
        .await?;
        advance(ctx, row, TeleportPhase::Attached, TeleportPatch::default()).await
    }
    pub(super) async fn release(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        if destination_gone(ctx, row).await? {
            return fail_move(ctx, row, "dest_lost_after_blackout", true).await;
        }
        if row.kind == TeleportKind::Live {
            let dest = ctx
                .state
                .host_registry
                .backend_for(row.dest_host_id)
                .await?;
            // The session is Active on the destination while its memory
            // drains. Each attempt waits for the drain only for a short
            // slice and then gives the lane back, so the session's other
            // ops (a prompt) run between slices.
            let drained = tokio::time::timeout(
                RELEASE_DRAIN_SLICE,
                dest.migration_drain_wait(row.dest_sandbox_id.expect("attached destination")),
            )
            .await;
            match drained {
                Err(_) => {
                    return Ok(Some(OpOutcome::RetryAfter(
                        RELEASE_POLL,
                        "waiting for the post-copy drain".into(),
                    )))
                }
                Ok(outcome) => match outcome? {
                    engram_core::types::snapshot::DrainOutcome::Done { .. } => {}
                    engram_core::types::snapshot::DrainOutcome::PeerLost { .. } => {
                        return fail_move(ctx, row, "peer_lost", true).await
                    }
                },
            }
            if !source_gone(ctx, row).await? {
                match ctx
                    .state
                    .host_registry
                    .backend_for(row.source_host_id)
                    .await?
                    .migration_commit(
                        row.source_sandbox_id,
                        row.export_id.as_deref().expect("live export"),
                        ctx.fence(),
                    )
                    .await
                {
                    // Already consumed: an earlier commit passed its point
                    // of no return, or the host's TTL sweep took it. The
                    // destroy below confirms the source is gone either way.
                    Ok(()) | Err(SandboxError::NotFound) => {}
                    Err(e) => return Err(e.into()),
                }
            }
        }
        let result = match ctx
            .state
            .host_registry
            .backend_for(row.source_host_id)
            .await
        {
            Ok(host) => host.destroy(row.source_sandbox_id, ctx.fence()).await,
            Err(e) => Err(e),
        };
        let how = match result {
            Ok(()) | Err(SandboxError::NotFound) => SourceRelease::DestroyAcked,
            Err(_) if source_gone(ctx, row).await? => SourceRelease::SourceHostGone,
            Err(e) => {
                return Ok(Some(OpOutcome::RetryAfter(
                    Duration::from_secs(10),
                    e.to_string(),
                )))
            }
        };
        ctx.state
            .services
            .meta
            .teleport_release_source(row.id, ctx.epoch, how)
            .await?;
        Ok(Some(OpOutcome::Done))
    }
    /// The source is gone during a rollback (dead or retired host, or a
    /// destroyed sandbox): entomb it and settle the session the way a lost
    /// host settles it (`dead_host::recovery_target`): Idle with a
    /// recoverable snapshot, Dead with nothing recoverable.
    async fn settle_lost_source(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        let meta = &ctx.state.services.meta;
        let session = meta.get_session(row.session_id).await?;
        let target = settle_target(ctx, row, &session, true).await?;
        meta.teleport_settle(
            row.id,
            ctx.epoch,
            TeleportSettle {
                error: "source_lost_during_rollback".into(),
                session: Some(target),
                entomb_source: true,
            },
        )
        .await?;
        Ok(Some(OpOutcome::Done))
    }
    pub(super) async fn rollback(
        ctx: &OpCtx<'_>,
        row: &TeleportRow,
    ) -> Result<Option<OpOutcome>, ApiError> {
        destroy_destination(ctx, row).await?;
        if source_gone(ctx, row).await? {
            return settle_lost_source(ctx, row).await;
        }
        let host = ctx
            .state
            .host_registry
            .backend_for(row.source_host_id)
            .await?;
        // A live move that reached presetup fenced its export on the source;
        // migration_abort unfences it and restores the presetup state. A
        // snapshot move (or a live move downgraded before presetup) was held
        // paused by snapshot_hold; resume wakes it and re-arms swap.
        let resumed = match row.export_id.as_deref() {
            Some(export_id) if row.kind == TeleportKind::Live => {
                match host
                    .migration_abort(row.source_sandbox_id, export_id, ctx.fence())
                    .await
                {
                    Ok(()) => Ok(()),
                    // The export is already consumed: an earlier abort passed
                    // its point of no return, or the host's TTL sweep took it.
                    // Only the un-pause can still be missing, and resume is
                    // idempotent on a running guest. Active is declared only
                    // on a resume ack, never on the consumed export alone.
                    Err(SandboxError::NotFound) => {
                        host.resume(row.source_sandbox_id, ctx.fence()).await
                    }
                    Err(e) => Err(e),
                }
            }
            _ => host.resume(row.source_sandbox_id, ctx.fence()).await,
        };
        match resumed {
            Ok(()) => {}
            // The source sandbox itself is gone: there is nothing to go back
            // to, so the move fails honestly instead of retrying forever.
            Err(SandboxError::NotFound) => return settle_lost_source(ctx, row).await,
            Err(e) => {
                return Ok(Some(OpOutcome::RetryAfter(
                    Duration::from_secs(5),
                    e.to_string(),
                )))
            }
        }
        let session = ctx.state.services.meta.get_session(row.session_id).await?;
        if session.status == SessionState::Evacuating {
            crate::session_ops::transition_with_fence_emitting(
                ctx.state,
                row.session_id,
                ctx.fence(),
                SessionState::Active,
                BindingDisposition::Retain,
                vec![SessionEvent::StatusChanged {
                    from: SessionState::Evacuating,
                    to: SessionState::Active,
                    at: ctx.state.services.clock.now_utc(),
                }],
            )
            .await?;
        }
        ctx.state
            .services
            .meta
            .teleport_abort(row.id, ctx.epoch)
            .await?;
        Ok(Some(OpOutcome::Done))
    }
}

/// The source host as the destination's chunk peer, when it can serve:
/// it holds the session's chunks on local disk.
fn source_peer_hints(
    state: &SharedState,
    source: Option<&engram_core::types::host::HostRecord>,
) -> Vec<String> {
    source
        .and_then(|h| {
            crate::placement::host_can_serve_chunks(
                h,
                state.services.clock.now_utc(),
                crate::placement::placement_ttl(),
            )
        })
        .map(str::to_owned)
        .into_iter()
        .collect()
}

#[cfg(test)]
use crate as coordinator;
#[cfg(test)]
#[path = "../tests/support/teleport_scenarios.rs"]
mod tests;

#[cfg(test)]
mod refusal_tests {
    use super::*;
    use engram_core::types::host::{CapStatus, HostCapabilities};

    #[test]
    fn a_capability_refusal_carries_the_probe_result() {
        let caps = HostCapabilities {
            grpc_self_connect: CapStatus::Failed("connect 127.0.0.1:9101: refused".into()),
            backend: "vz".into(),
            ..Default::default()
        };
        assert!(capability_status(&caps, "grpc_self_connect").contains("refused"));
        assert_eq!(capability_status(&caps, "backend"), "backend is vz");
        assert!(capability_status(&caps, "live:session_disk").contains("Unknown"));
    }
}

#[cfg(test)]
mod attach_tests {
    use super::*;
    use std::sync::atomic::Ordering;
    use tests::support::Rig;
    async fn committed() -> Rig {
        let rig = Rig::sim().await;
        let meta = &rig.state.services.meta;
        let epoch = rig.op.epoch.unwrap();
        meta.teleport_advance(
            rig.row.id,
            TeleportPhase::Admitted,
            TeleportPhase::Captured,
            TeleportPatch {
                export_id: Some("export-one".into()),
                ..Default::default()
            },
            epoch,
        )
        .await
        .unwrap();
        meta.teleport_advance(
            rig.row.id,
            TeleportPhase::Captured,
            TeleportPhase::Restored,
            TeleportPatch {
                dest_sandbox_id: Some(rig.dest.sandbox),
                ..Default::default()
            },
            epoch,
        )
        .await
        .unwrap();
        meta.teleport_commit(rig.row.id, epoch)
            .await
            .unwrap()
            .unwrap();
        rig.state
            .host_registry
            .record_sandbox_owner(rig.dest.sandbox, rig.row.dest_host_id);
        rig
    }
    fn plan(rig: &Rig, epoch: u64) -> crate::boot_materializer::HarnessPlan {
        crate::boot_materializer::HarnessPlan::Spawn {
            agent: engram_core::types::sandbox::AgentSpec {
                argv: vec!["harness".into()],
                env: Default::default(),
                session_env: Default::default(),
                binding_epoch: epoch,
                host_ca_pem: None,
            },
            policy: Box::new(crate::api::snapshot::placeholder_egress_policy(
                rig.row.session_id,
                rig.dest.sandbox,
            )),
        }
    }
    #[tokio::test(start_paused = true)]
    async fn attach_waits_for_the_new_generation_before_active() {
        let rig = committed().await;
        let meta = &rig.state.services.meta;
        let row = meta
            .open_teleport_for_session(rig.row.session_id)
            .await
            .unwrap()
            .unwrap();
        let (generation, _) = meta
            .session_binding_generations(row.session_id)
            .await
            .unwrap();
        let ctx = OpCtx {
            state: &rig.state,
            op: &rig.op,
            epoch: rig.op.epoch.unwrap(),
        };
        assert!(matches!(
            steps::attach_plan(&ctx, &row, plan(&rig, generation), generation)
                .await
                .unwrap(),
            Some(OpOutcome::RetryAfter(delay, _)) if delay == Duration::from_millis(500)
        ));
        assert_eq!(
            meta.get_session(row.session_id).await.unwrap().status,
            SessionState::Evacuating
        );
        meta.settle_harness_generation(
            row.session_id,
            generation,
            &[],
            rig.state.services.clock.now_utc(),
        )
        .await
        .unwrap();
        assert!(steps::attach(&ctx, &row).await.unwrap().is_none());
        assert_eq!(rig.dest.spawns.load(Ordering::SeqCst), 1);
        assert_eq!(rig.dest.binds.load(Ordering::SeqCst), 0);
        assert_eq!(
            meta.get_session(row.session_id).await.unwrap().status,
            SessionState::Active
        );
    }
    #[tokio::test(start_paused = true)]
    async fn attach_observes_generation_during_wait_without_respawn() {
        let rig = committed().await;
        let meta = &rig.state.services.meta;
        let row = meta
            .open_teleport_for_session(rig.row.session_id)
            .await
            .unwrap()
            .unwrap();
        let (generation, _) = meta
            .session_binding_generations(row.session_id)
            .await
            .unwrap();
        let ctx = OpCtx {
            state: &rig.state,
            op: &rig.op,
            epoch: rig.op.epoch.unwrap(),
        };
        let settle = async {
            rig.state
                .services
                .clock
                .sleep(Duration::from_millis(250))
                .await;
            assert_eq!(rig.dest.spawns.load(Ordering::SeqCst), 1);
            assert_eq!(
                meta.get_session(row.session_id).await.unwrap().status,
                SessionState::Evacuating
            );
            meta.settle_harness_generation(
                row.session_id,
                generation,
                &[],
                rig.state.services.clock.now_utc(),
            )
            .await
            .unwrap();
        };
        let (outcome, ()) = tokio::join!(
            steps::attach_plan(&ctx, &row, plan(&rig, generation), generation),
            settle
        );
        assert!(outcome.unwrap().is_none());
        assert_eq!(
            meta.get_session(row.session_id).await.unwrap().status,
            SessionState::Active
        );
        assert_eq!(rig.dest.spawns.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn harness_generation_settle_wakes_queued_teleport() {
        let rig = committed().await;
        let meta = &rig.state.services.meta;
        let sid = rig.row.session_id;
        let (generation, _) = meta.session_binding_generations(sid).await.unwrap();
        assert!(meta
            .op_requeue_with_backoff(
                rig.op.id,
                rig.op.epoch.unwrap(),
                Duration::from_secs(44),
                "waiting for harness generation"
            )
            .await
            .unwrap());
        let queued = meta.op_get(rig.op.id).await.unwrap().unwrap();
        assert!(queued
            .not_before
            .is_some_and(|at| at > rig.state.services.clock.now_utc()));
        crate::state::emit_harness_event(
            &rig.state,
            sid,
            rig.dest.sandbox,
            engram_harness_proto::HarnessEvent::Idle,
            rig.state.services.clock.now_utc(),
            Some(crate::state::EventDelivery {
                binding_epoch: generation,
                seq: 1,
                incarnation: 1,
            }),
        )
        .await
        .unwrap();
        let woken = meta.op_get(rig.op.id).await.unwrap().unwrap();
        assert!(woken
            .not_before
            .is_none_or(|at| at <= rig.state.services.clock.now_utc()));
        assert_eq!(
            meta.session_binding_generations(sid).await.unwrap(),
            (generation, generation)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn release_gives_the_lane_back_while_the_drain_runs() {
        let rig = committed().await;
        let meta = &rig.state.services.meta;
        let row = meta
            .open_teleport_for_session(rig.row.session_id)
            .await
            .unwrap()
            .unwrap();
        let (generation, _) = meta
            .session_binding_generations(row.session_id)
            .await
            .unwrap();
        meta.settle_harness_generation(
            row.session_id,
            generation,
            &[],
            rig.state.services.clock.now_utc(),
        )
        .await
        .unwrap();
        let ctx = OpCtx {
            state: &rig.state,
            op: &rig.op,
            epoch: rig.op.epoch.unwrap(),
        };
        assert!(steps::attach(&ctx, &row).await.unwrap().is_none());
        let attached = meta
            .open_teleport_for_session(row.session_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(attached.phase, TeleportPhase::Attached);
        assert_eq!(
            meta.get_session(row.session_id).await.unwrap().status,
            SessionState::Active
        );

        rig.dest.drain_pending.store(true, Ordering::SeqCst);
        assert!(matches!(
            steps::release(&ctx, &attached).await.unwrap(),
            Some(OpOutcome::RetryAfter(delay, _)) if delay == RELEASE_POLL
        ));
        assert_eq!(rig.source.destroys.load(Ordering::SeqCst), 0);

        rig.dest.drain_pending.store(false, Ordering::SeqCst);
        assert!(matches!(
            steps::release(&ctx, &attached).await.unwrap(),
            Some(OpOutcome::Done)
        ));
        assert_eq!(rig.source.destroys.load(Ordering::SeqCst), 1);
        assert_eq!(rig.phase().await, None);
    }

    #[tokio::test]
    async fn attach_deterministic_failure_rests_at_created_and_still_releases_source() {
        let rig = committed().await;
        rig.dest.spawn_fails.store(true, Ordering::SeqCst);
        let meta = &rig.state.services.meta;
        let row = meta
            .open_teleport_for_session(rig.row.session_id)
            .await
            .unwrap()
            .unwrap();
        let (generation, _) = meta
            .session_binding_generations(row.session_id)
            .await
            .unwrap();
        let ctx = OpCtx {
            state: &rig.state,
            op: &rig.op,
            epoch: rig.op.epoch.unwrap(),
        };
        assert!(
            steps::attach_plan(&ctx, &row, plan(&rig, generation), generation)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            meta.get_session(row.session_id).await.unwrap().status,
            SessionState::Created
        );
        assert!(matches!(rig.drive().await, OpOutcome::Done));
        assert_eq!(rig.source.destroys.load(Ordering::SeqCst), 1);
    }
}
