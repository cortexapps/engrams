//! ADR 0013 host → coord HTTP endpoints.
//!
//! Replaces the host-initiated bits of the WS protocol with plain
//! HTTP/JSON POSTs that any coord pod can serve. Wired into the
//! host-agent's real heartbeat loop / event sink / eviction-pusher
//! (`engram-host-agent::coord_client`).
//!
//! Endpoints:
//!   - `POST /api/hosts/register` — once per host-agent startup
//!   - `POST /api/hosts/:id/heartbeat` — every 5s
//!   - `POST /api/hosts/:id/auth/resolve-registry` — host requests
//!     OCI creds during image pull
//!   - `POST /api/hosts/:id/capture-jobs/:job_id/claim` (ADR 0084 P1b) —
//!     host resolves the full dispatch for a `HeartbeatAck.
//!     capture_assignments` entry it doesn't yet own
//!   - `POST /api/sessions/:session_id/harness-events` — host
//!     forwards adapter events one POST at a time
//!   - `POST /api/hosts/:id/idle-eviction-candidates` — host pushes
//!     idle-eviction candidates (ADR 0011 follow-up #2; since
//!     ADR 0034 a fast Active→Evicting nomination — the eviction
//!     scanner runs the pipeline, never this handler)
//!
//! Each handler is a thin shim over existing logic — the WS path's
//! supervisor loop and the existing `AuthRequestHandler::handle`
//! body stay authoritative.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::{DateTime, Utc};
use engram_core::types::host::{HostCapacity, HostHeartbeat, HostMetadata, HostRecord, HostStatus};
use engram_core::types::BindingDisposition;
use engram_core::{HostId, SandboxId, SessionId, SessionState};
use engram_harness_proto::HarnessEvent;
use engram_protocol::heartbeat::{EnabledImageRef, HostCapacityReport, ManifestDigest};
use engram_protocol::HandoffMarker;
use serde::{Deserialize, Serialize};
use tracing::Instrument as _;

use crate::error::ApiError;
use crate::state::{SessionEvent, SharedState};

// ---- POST /api/hosts/register ----

#[derive(Deserialize)]
pub struct RegisterRequest {
    pub host_id: HostId,
    pub hostname: String,
    /// gRPC dial address (e.g. `http://10.10.0.42:9101`). The coord
    /// pod that fields this POST persists it to `hosts.host_addr`
    /// and (once wired) warms its `GrpcHostPool` entry so the next
    /// session-create RPC doesn't pay cold-dial latency.
    pub host_addr: String,
    #[serde(default)]
    pub agent_version: String,
    #[serde(default)]
    pub wire_version: u32,
    #[serde(default)]
    pub cloud_metadata: Option<HostMetadata>,
    /// ADR 0068: the host's self-verified capability vector, probed
    /// before this register POST. `#[serde(default)]` for interop with
    /// a pre-0068 host-agent (decodes to `schema: 0`, soft-tolerated by
    /// `host_meets_capabilities`).
    #[serde(default)]
    pub capabilities: engram_core::types::host::HostCapabilities,
    /// ADR 0116 A-D2: the predecessor's durable handoff marker, adopted
    /// (read + deleted) by this successor at startup. OBSERVABILITY
    /// ONLY — register renews the lease regardless (A-D3); this
    /// distinguishes a roll adoption from a fresh register and measures
    /// real adoption latency, the input that sizes handoff TTLs.
    /// `#[serde(default)]` for legacy host-agents.
    #[serde(default)]
    pub handoff_marker: Option<HandoffMarker>,
}

#[derive(Serialize)]
pub struct RegisterResponse {
    pub server_time: DateTime<Utc>,
    /// Echo of the wire version the coord understands. A host can
    /// compare and refuse to start if there's a mismatch. We don't
    /// gate registration on it today — the bincode-wire-version
    /// invariant that existed on the WS path didn't survive into
    /// gRPC, since gRPC carries its own schema.
    pub coord_wire_version: u32,
    /// ADR 0015 M5: the current enabled-images set, same shape the
    /// heartbeat-ack carries. Piggy-backing on register lets the
    /// host start its prefetch loop immediately, shrinking the
    /// first-ready window from `heartbeat_interval + prefetch_time`
    /// to just `prefetch_time`.
    #[serde(default)]
    pub enabled_images: Vec<EnabledImageRef>,
    /// Every VM-resident binding PG still holds for this host, which a
    /// restarted host re-registers. Empty on a first registration, when
    /// nothing survived, or when the lookup failed (logged; the host
    /// runs blind for the survivors).
    #[serde(default)]
    pub rehydrate_sandboxes: Vec<RehydrateSandboxRef>,
}

/// One VM-resident binding the host re-registers at startup.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct RehydrateSandboxRef {
    pub session_id: SessionId,
    pub sandbox_id: SandboxId,
}

pub async fn register(
    State(state): State<SharedState>,
    Json(req): Json<RegisterRequest>,
) -> Result<Json<RegisterResponse>, ApiError> {
    if req.host_addr.is_empty() {
        return Err(ApiError::BadRequest(
            "host_addr is required for registration".into(),
        ));
    }
    if req.wire_version != 0 && req.wire_version != engram_protocol::WIRE_VERSION {
        // Issue #229: a mixed-version fleet is a NORMAL transient state
        // during a non-atomic rolling deploy. The skew is now handled
        // structurally — the scheduler drains this host off (the
        // heartbeat-reported `wire_version` gates `host_is_schedulable`),
        // and the host's gRPC server refuses any racing coord→host RPC
        // with a retryable 503 (`SandboxError::WireSkew`). This stays a
        // warn for operator visibility into how much of the fleet is mid-skew.
        tracing::warn!(
            host_id = %req.host_id,
            host_wire_version = req.wire_version,
            coord_wire_version = engram_protocol::WIRE_VERSION,
            "wire_version mismatch on host register; host will be drained from \
             scheduling until it rolls to the coordinator's version (issue #229)",
        );
    }
    // ADR 0116 A-D2: a successor adopting a declared handoff reports the
    // predecessor's marker — observability only (the lease renews below
    // regardless). Adoption latency is the number the handoff TTLs are
    // sized against; `stale_only` shadow disagreements plus this
    // histogram together decide when A3 can cut over.
    if let Some(marker) = &req.handoff_marker {
        let declared = chrono::DateTime::<Utc>::from_timestamp_millis(marker.declared_at_unix_ms);
        let adoption_secs = declared
            .map(|d| (state.services.clock.now_utc() - d).num_milliseconds() as f64 / 1000.0)
            .filter(|s| *s >= 0.0);
        if let Some(secs) = adoption_secs {
            ::metrics::histogram!(crate::metrics::HOST_HANDOFF_ADOPTION_SECONDS).record(secs);
        }
        tracing::info!(
            host_id = %req.host_id,
            adoption_secs = ?adoption_secs,
            marker_ttl_secs = marker.ttl_secs,
            resident_sandboxes = marker.resident_sandboxes,
            "host register adopts a declared handoff (roll succession)",
        );
    }
    let stored = state.services.meta.get_host(req.host_id).await?;
    let lifts_cordon = stored
        .as_ref()
        .is_some_and(|h| engram_core::types::host::register_lifts_cordon(h, &req.capabilities));
    let reattach_generation = req.capabilities.reattach_generation;
    let record = HostRecord {
        id: req.host_id,
        hostname: req.hostname,
        cloud_metadata: req.cloud_metadata.unwrap_or_default(),
        capacity: HostCapacity {
            total_gb: 0,
            used_gb: 0,
            total_mib: 0,
            used_mib: 0,
            running_sandboxes: 0,
        },
        // Registration carries no utilization yet — populated on the
        // first heartbeat.
        utilization: Default::default(),
        status: HostStatus::Ready,
        last_heartbeat_at: state.services.clock.now_utc(),
        host_addr: Some(req.host_addr.clone()),
        // ADR 0047: scheduling state arrives with the first heartbeat.
        // NOTE: `upsert_host` deliberately does not write `cordoned` —
        // a re-registering host must not clear an operator cordon.
        ready_images: Vec::new(),
        current_bundles: Vec::new(),
        sandbox_bundles: Vec::new(),
        cordoned: false,
        cordon_owner: None,
        cordon_reason: None,
        retire_requested_at: None,
        retired_at: None,
        total_vcpus: 0,
        // Issue #229: register carries the host's wire version, but the
        // scheduling-state columns (this among them) are owned by the
        // heartbeat path — `upsert_host` deliberately doesn't write them.
        // The first heartbeat persists the version the scheduler filters
        // on; carry it here so the in-memory record is consistent.
        wire_version: req.wire_version,
        // ADR 0036 amendment (issue #538): scheduling state, same as
        // `wire_version` above — the first heartbeat persists the real
        // value; `upsert_host` doesn't write this column at all.
        stages_images: false,
        // ADR 0068: persist the register-time vector too — see the
        // `upsert_host` doc comment on why a first-row host shouldn't
        // sit at `schema: 0` until its first heartbeat.
        capabilities: req.capabilities,
        // ADR 0116 A-D3: a register is a host-agent generation adopting
        // the host — the store REPLACES the lease deadline with this
        // (ending any handoff early), flips it Active, and bumps
        // `lease_epoch`. Coordinator-side regardless of host version.
        lease_expires_at: Some(state.services.clock.now_utc() + crate::config::host_lease_ttl()),
        lease_state: Default::default(),
        lease_epoch: 0,
    };
    state.services.meta.upsert_host(record).await?;
    if lifts_cordon {
        state
            .services
            .meta
            .set_host_cordon(req.host_id, None, None)
            .await?;
        tracing::info!(
            host_id = %req.host_id,
            reattach_generation,
            "host registers a higher reattach generation; the upgrade drain's cordon is lifted",
        );
    }

    // ADR 0013: warm the gRPC pool entry + register the host's
    // GrpcHostClient with `HostRegistry` so subsequent
    // dispatch lands on the right gRPC channel. Pool.warm fires
    // a Ping to force the TCP+H2 handshake; the channel is
    // already inserted into the pool's DashMap regardless of
    // ping outcome (lazy connect tolerates a brief unreachable
    // window — first real RPC retries).
    state
        .services
        .host_pool
        .warm(req.host_id, req.host_addr.clone())
        .await?;
    let grpc_client = state.services.host_pool.get(req.host_id)?;
    let backend: std::sync::Arc<dyn engram_core::traits::HostClient> =
        std::sync::Arc::new(grpc_client);
    state.host_registry.register(req.host_id, backend);

    // ADR 0015 M5: hand the host the current enabled-images set so
    // it can start its prefetch loop without waiting for the first
    // heartbeat tick. Failure here is non-fatal — the heartbeat
    // path re-delivers on the next tick.
    let enabled_images = match state.services.meta.list_enabled_images().await {
        Ok(rows) => enabled_image_refs_from_rows(rows),
        Err(e) => {
            tracing::debug!(
                host_id = %req.host_id,
                error = %e,
                "list_enabled_images failed at register; host will pick them up on next heartbeat",
            );
            Vec::new()
        }
    };

    // Rehydration list: PG persists the session→sandbox→host binding
    // across a host-agent restart, so the host re-registers every
    // VM-resident survivor from it. "Resident" is every
    // `reserves_host_memory` state with a sandbox bound, not just
    // Active: a rung-parked Evicting session's paused VM survives the
    // pod roll too. Failure is non-fatal: a host that does not get the
    // list runs blind for the survivors.
    let rehydrate_sandboxes = match register_rehydrate_list_core(&state, req.host_id).await {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!(
                host_id = %req.host_id,
                error = %e,
                "rehydrate-list query failed at register; host will run blind for survivors",
            );
            Vec::new()
        }
    };

    // ADR 0111: survivor egress recovery is host-local. The host
    // persists every applied policy beside its binding record and
    // rebuilds its proxy registry from those files at startup — the
    // coordinator does not re-push policies after a host restart.

    tracing::info!(
        host_id = %req.host_id,
        host_addr = %req.host_addr,
        agent_version = %req.agent_version,
        enabled_images = enabled_images.len(),
        rehydrate_sandboxes = rehydrate_sandboxes.len(),
        "host registered via /api/hosts/register",
    );

    Ok(Json(RegisterResponse {
        server_time: state.services.clock.now_utc(),
        coord_wire_version: engram_protocol::WIRE_VERSION,
        enabled_images,
        rehydrate_sandboxes,
    }))
}

// ---- POST /api/hosts/:id/heartbeat ----

/// Serde default for `HeartbeatRequest::running_sandboxes_known`
/// (issue #215): a heartbeat that omits the field (pre-fix host-agent
/// mid-roll) is assumed to carry a valid `backend.list()` result.
fn default_running_sandboxes_known() -> bool {
    true
}

#[derive(Deserialize)]
pub struct HeartbeatRequest {
    /// Wire mirror of `engram_protocol::heartbeat::Heartbeat` minus
    /// the redundant `host_id` (which travels in the URL) and
    /// `sent_at` (which the coord doesn't read today).
    pub capacity: HostCapacityReport,
    #[serde(default)]
    pub running_sandboxes: Vec<SandboxId>,
    /// Issue #215: `false` iff the host's `backend.list()` failed this
    /// tick — `running_sandboxes` is then meaningless and the ADR 0009
    /// reconcile MUST be skipped (an empty list there is "no info", not
    /// "no sandboxes", and would strike every active session on the
    /// host). `#[serde(default = ...)]` to `true` so a pre-fix
    /// host-agent mid-roll (which omits the field) is treated as
    /// carrying a valid list — same behaviour as before the fix.
    #[serde(default = "default_running_sandboxes_known")]
    pub running_sandboxes_known: bool,
    #[serde(default)]
    pub draining: bool,
    /// ADR 0013: host's gRPC advertise address. Carried on every
    /// heartbeat (not just register) so any coord pod can self-heal
    /// its in-memory registry from heartbeat traffic alone — even
    /// after a rolling restart where the new pod has no prior state
    /// and the host won't re-register until the next agent restart.
    /// Optional for backward-compat with pre-fix host-agents during
    /// rollout; once they've all redeployed, presence is the norm.
    #[serde(default)]
    pub host_addr: Option<String>,
    /// ADR 0015 M5: manifest digests of images this host has fully
    /// prefetched to local NVMe. The scheduler gates session
    /// placement on `ready_images.contains(&digest)`.
    #[serde(default)]
    pub ready_images: Vec<ManifestDigest>,
    /// ADR 0035: the host's bake-stamp bundle set (`drive_id` →
    /// sha256 as refs). `#[serde(default)]` — coord rolls before the
    /// host MIG, so old hosts mid-roll simply report none.
    #[serde(default)]
    pub current_bundles: Vec<engram_core::types::sandbox::AuxBundleRef>,
    /// ADR 0035 amendment D2: aux bundle generations attached to each running
    /// sandbox this tick. Persisted on the hosts row and unioned into
    /// `bundle_pin_set` so a live-but-unsnapshotted sandbox pins its
    /// generations. `#[serde(default)]` — an old host mid-roll reports
    /// none; the bundle GC's grace period covers that window.
    #[serde(default)]
    pub sandbox_bundles: Vec<engram_core::types::sandbox::SandboxAuxBundles>,
    /// ADR 0028 Fix A: un-acked durable checkpoint records from this
    /// host. The handler reconciles each into PG (idempotent on
    /// snapshot_id) and acks the recorded ids — what makes "the
    /// checkpoint reached GCS" become a PG row regardless of which
    /// coord (if any) survived the original capture pipeline.
    #[serde(default)]
    pub checkpoints: Vec<engram_protocol::heartbeat::CheckpointAdvert>,
    /// Observed disk/mem/cpu utilization this tick. Persisted to the
    /// `hosts` row (migration 0056) so `/api/hosts` and placement read
    /// consistently across coord replicas. `#[serde(default)]`
    /// so a pre-utilization host-agent mid-roll reports none → 0.
    #[serde(default)]
    pub utilization: engram_core::types::host::HostUtilization,
    /// ADR 0048: the host's core count, for the CPU packing budget.
    /// `#[serde(default)]` → 0 (= unknown) from pre-roll host-agents.
    #[serde(default)]
    pub total_vcpus: u32,
    /// Issue #229: the host-agent's bincode `engram_protocol::WIRE_VERSION`.
    /// The scheduler excludes a host reporting a nonzero version that
    /// differs from the coordinator's, so a non-atomic rolling deploy
    /// drains off stale hosts instead of hard-failing on them.
    /// `#[serde(default)]` → 0 (= unknown) from a pre-0066 host-agent
    /// mid-roll, which the placement filter tolerates.
    #[serde(default)]
    pub wire_version: u32,
    /// ADR 0036 amendment (issue #538): true iff this host's image-prefetch
    /// supervisor is spawned (`chunk_store` + `chunk_cache` configured). The
    /// enable scanner's prestage stage waits only on hosts reporting this —
    /// a fleet with zero eligible staging hosts passes the stage vacuously.
    /// `#[serde(default)]` → `false` from a pre-0538 host-agent mid-roll,
    /// the safe/exempt posture.
    #[serde(default)]
    pub stages_images: bool,
    /// ADR 0068: this tick's re-probed capability vector.
    /// `#[serde(default)]` → `schema: 0` (soft-tolerated) from a
    /// pre-0068 host-agent mid-roll.
    #[serde(default)]
    pub capabilities: engram_core::types::host::HostCapabilities,
    /// ADR 0073 phase 4: hub-attached sandboxes (see the host-side
    /// twin). Disagreement-alarm input only.
    #[serde(default)]
    pub harness_attached: Vec<SandboxId>,
    /// ADR 0084 P1b: un-acked `capture_jobs` progress/terminal reports
    /// from this host's durable capture-job records — the
    /// `CheckpointAdvert`/`checkpoints` pattern verbatim, for capture.
    #[serde(default)]
    pub capture_job_reports: Vec<engram_core::types::CaptureJobReport>,
    /// ADR 0091: control-plane-dead guests (host's 3/3-probe verdict) —
    /// the handler flips each owning session Active → Unreachable.
    #[serde(default)]
    pub unreachable_guests: Vec<(SandboxId, SessionId)>,
}

#[derive(Serialize)]
pub struct HeartbeatResponse {
    pub server_time: DateTime<Utc>,
    /// Sessions the coord is revoking from this host. Today this is
    /// always empty (revocation lands via a separate path); kept on
    /// the wire so a future revocation flow doesn't need a new
    /// endpoint.
    pub revoked_sessions: Vec<SessionId>,
    /// ADR 0015 M5: coord's authoritative enabled-images set. The
    /// host's prefetch supervisor diffs this against its local
    /// `ready_images` and pulls missing chunks.
    #[serde(default)]
    pub enabled_images: Vec<EnabledImageRef>,
    /// ADR 0036 amendment (issue #538): base-snapshot refs of images
    /// currently in the `prestaging` enable-job stage — advertised so
    /// eligible hosts warm them via the SAME prefetch supervisor path as
    /// `enabled_images` (the supervisor consumes the deduped union), before
    /// the enable scanner's `enabled_images` upsert makes the digest
    /// visible to session-create. `#[serde(default)]` for interop: a
    /// pre-0538 host-agent ignores the field.
    #[serde(default)]
    pub prestage_images: Vec<EnabledImageRef>,
    /// The disk manifest of every image whose capture is in flight. Hosts
    /// stage these as image volumes during the capture, so the captured
    /// disk stages as a delta over them. Absent when the read failed: the
    /// host keeps the set it has. An older host ignores the field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capturing_disk_manifests: Option<Vec<engram_core::types::manifest::ManifestRef>>,
    /// ADR 0035 §5: the bundle pin set (every generation some
    /// snapshot row references). Drives the host's bundle
    /// prefetch + sweep supervisor. Always present — the host side
    /// deliberately hard-fails decode when it's missing rather than
    /// treating "absent" as "empty pin set" (which would sweep
    /// generations resumes still need).
    pub live_bundles: Vec<engram_core::types::sandbox::AuxBundleRef>,
    /// ADR 0028 Fix A: adverts from this heartbeat now recorded in
    /// PG. The host deletes the matching durable record files.
    #[serde(default)]
    pub acked_checkpoints: Vec<engram_core::types::SnapshotId>,
    /// ADR 0084 P1b: `(job_id, epoch)` assignments this host should be
    /// running (or should claim, if it isn't yet) — read unconditionally
    /// every tick via `capture_assignments_for_host`. `None` means the
    /// read FAILED (unknown, do nothing); `Some(vec![])` means the
    /// authoritative answer is "no assignments" — the host cancels any
    /// still-running attempt absent from a `Some` list (it was
    /// reassigned away or terminally superseded). Collapsing an error
    /// into an empty list would make a PG blip destroy healthy in-flight
    /// captures fleet-wide.
    #[serde(default)]
    pub capture_assignments: Option<Vec<engram_core::types::CaptureJobAssignment>>,
    /// ADR 0084 P1b: terminal reports from this heartbeat that landed in
    /// PG (or were already terminal at a matching epoch) — the host
    /// deletes the matching durable capture-job records.
    #[serde(default)]
    pub acked_capture_jobs: Vec<engram_core::types::CaptureJobId>,
    /// ADR 0116 A-D5: sandboxes this host must destroy — their bindings
    /// were cleared without host-affirmed absence (dead-host bulk
    /// orphan, failed-destroy unbinds). Advertised every tick until the
    /// sandbox leaves the host's reported running set (ack-by-absence).
    /// `#[serde(default)]` both sides: additive, no wire bump; an old
    /// coordinator simply never populates it.
    #[serde(default)]
    pub tombstoned_sandboxes: Vec<SandboxId>,
}

/// ADR 0116 A-D2: `POST /api/hosts/:id/handoff {ttl_secs}` — the host
/// SIGTERM ladder's best-effort belt (the operator's authoritative
/// declaration rides app-gRPC `FleetService::BeginHostHandoff`; both
/// call the same core). Body carries a DURATION; the deadline is
/// computed on the coordinator clock.
pub async fn handoff(
    State(state): State<SharedState>,
    Path(host_id): Path<HostId>,
    Json(req): Json<HandoffRequest>,
) -> Result<Json<HandoffResponse>, ApiError> {
    let accepted =
        crate::api::admin::begin_host_handoff_core(&state, host_id, req.ttl_secs).await?;
    Ok(Json(HandoffResponse { host_id, accepted }))
}

#[derive(Deserialize)]
pub struct HandoffRequest {
    pub ttl_secs: u64,
}

#[derive(Serialize)]
pub struct HandoffResponse {
    pub host_id: HostId,
    pub accepted: bool,
}

#[tracing::instrument(name = "coord.heartbeat", skip_all, fields(host_id = %host_id))]
pub async fn heartbeat(
    State(state): State<SharedState>,
    Path(host_id): Path<HostId>,
    Json(hb): Json<HeartbeatRequest>,
) -> Result<Json<HeartbeatResponse>, ApiError> {
    // This replica dials the host at the address its heartbeat carries:
    // (re)warm and register when the host is unknown here (this pod
    // started after the host registered) or its address changed (a
    // replaced node keeps its host id but not its IP). A host's heartbeats
    // reach one replica; the others pick up a changed address from the
    // `hosts` row once their entry passes the TTL (`HostRegistry::backend_for`).
    if let Some(host_addr) = hb.host_addr.as_deref() {
        let known = state.host_registry.contains(host_id);
        let addr_changed =
            state.services.host_pool.current_addr(host_id).as_deref() != Some(host_addr);
        if !known || addr_changed {
            tracing::info!(
                host_id = %host_id,
                host_addr = %host_addr,
                known,
                addr_changed,
                "heartbeat: (re)warming pool + registering (new host or changed dial addr)",
            );
            state
                .services
                .host_pool
                .warm(host_id, host_addr.to_string())
                .await?;
            let client = state.services.host_pool.get(host_id)?;
            let backend: std::sync::Arc<dyn engram_core::traits::HostClient> =
                std::sync::Arc::new(client);
            state.host_registry.register(host_id, backend);
        }
    }

    // ADR 0068: persist BEFORE reconcile. A heartbeat the coordinator
    // refuses to ack (5xx on persist failure, issue #231) must not
    // have ALREADY driven session flips from its `running_sandboxes`
    // payload — "Postgres is the authority" means reconcile can only
    // act on a heartbeat that's actually landed. (The dead-host
    // detector's probe, the other path that flips sessions from host
    // state, gates the same way — see `dead_host.rs`.)
    //
    // ADR 0047: the single per-heartbeat persist — capacity +
    // utilization + the scheduling state every coordinator replica
    // places from (ready_images / current_bundles /
    // total_vcpus / capabilities). `status` is the HOST-reported side
    // (`draining` = the agent's own shutdown flag); the
    // coordinator-owned `cordoned` bit is deliberately not written here.
    //
    // Issue #231: this persist is NOT best-effort. It renews the
    // host's binding lease, which is exactly what the dead-host
    // detector keys on (ADR 0116 A-D4, `list_lease_expired_hosts`:
    // ready + lease expired → mark dead + orphan every session on
    // the host). If we swallow the error and ack 200, an asymmetric
    // PG failure — this pod's pool saturated while a sibling pod's
    // detector is healthy — silently staled a *live* host's row and
    // orphaned its sessions, with the host getting 200s the whole time
    // so it neither retried nor re-registered. So on failure we count
    // the metric, warn, and return 5xx: the host's loop tolerates a
    // failed tick and a 5xx engages its backoff/re-register and makes
    // the failure visible in the host's own metrics.
    let row_status = if hb.draining {
        HostStatus::Draining
    } else {
        HostStatus::Ready
    };
    let row_heartbeat = HostHeartbeat {
        status: row_status,
        capacity: HostCapacity {
            total_gb: 0,
            used_gb: 0,
            total_mib: hb.capacity.total_mib,
            used_mib: hb.capacity.used_mib,
            running_sandboxes: hb.capacity.running_sandboxes,
        },
        utilization: hb.utilization.clone(),
        ready_images: hb
            .ready_images
            .iter()
            .map(|d| d.as_str().to_string())
            .collect(),
        current_bundles: hb.current_bundles.clone(),
        sandbox_bundles: hb.sandbox_bundles.clone(),
        total_vcpus: hb.total_vcpus,
        wire_version: hb.wire_version,
        stages_images: hb.stages_images,
        capabilities: hb.capabilities.clone(),
        // ADR 0116 A-D3: the coordinator renews the binding lease on
        // EVERY heartbeat, regardless of host-agent version — the renewal
        // rides the same single UPDATE as the persist (GREATEST inside,
        // so a racing predecessor can never shrink a handoff deadline).
        lease_renew_until: Some(state.services.clock.now_utc() + crate::config::host_lease_ttl()),
    };
    match state
        .services
        .meta
        .touch_host_heartbeat(host_id, row_heartbeat)
        .await
    {
        Ok(engram_core::types::host::HeartbeatAck::Accepted) => {}
        Ok(engram_core::types::host::HeartbeatAck::Refused(status)) => {
            return Err(ApiError::Gone(format!("host is {}", status.as_str())));
        }
        Err(e) => {
            ::metrics::counter!(crate::metrics::HEARTBEAT_PERSIST_FAILURES_TOTAL).increment(1);
            tracing::warn!(host_id = %host_id, error = %e, "heartbeat persistence failed; returning 5xx so the host backs off — its last_heartbeat_at did NOT advance and the dead-host detector keys on it (issue #231)");
            return Err(ApiError::Internal(format!(
                "heartbeat persistence failed; ack withheld so the host retries: {e}"
            )));
        }
    }

    // ADR 0009 §1-§3: reconcile AFTER the persist above lands — a
    // heartbeat we 5xx'd never reaches here (early return above).
    // Same dispatch as the WS supervisor loop (`api/hosts.rs:266-284`).
    //
    // Issue #215: skip reconcile when the host couldn't enumerate its
    // sandboxes this tick (`running_sandboxes_known == false`). The
    // empty `running_sandboxes` it sends is "no information", not "no
    // sandboxes running"; reconciling against it would strike every
    // active session on the host on a single host-side `list()` blip.
    if !hb.running_sandboxes_known {
        tracing::warn!(
            host_id = %host_id,
            "heartbeat: host reported running_sandboxes_known=false (backend.list() failed); skipping reconcile this tick",
        );
    } else {
        let flipped = state
            .reconciler
            .reconcile_host(&state, host_id, &hb.running_sandboxes)
            .await;
        if !flipped.is_empty() {
            tracing::info!(
                host_id = %host_id,
                count = flipped.len(),
                "heartbeat reconcile flipped missing-sandbox sessions",
            );
        }
    }

    // Bump the routing cache's freshness stamp for this host (ADR
    // 0015 M3). The scheduling payload itself lives in PG above — ADR
    // 0047 removed the in-memory scheduler mirror.
    state.host_registry.touch_seen(host_id);
    // ADR 0073 phase 4 → ADR 0108 A8: the disagreement check is a
    // REPAIR now, not just an alarm. An Active session whose sandbox
    // the host reports RUNNING but not hub-ATTACHED has a delivery
    // hole: a forward into that hub reaches a socket with no reader,
    // and the outbox row waits out the full ACK_TIMEOUT.
    // `harness_desync::run_once` recalls the waiting rows
    // and enqueues the Deliver op directly; the decision logic lives
    // there — not here — so the DST swarm drives it without this HTTP
    // handler. Best-effort and deliberately coarse: sessions
    // mid-create/resume legitimately have no attach yet, and the
    // repair only recalls rows that were already waiting.
    if hb.running_sandboxes_known && !hb.running_sandboxes.is_empty() {
        let running: std::collections::BTreeSet<_> = hb.running_sandboxes.iter().copied().collect();
        let attached: std::collections::BTreeSet<_> = hb.harness_attached.iter().copied().collect();
        let _ = crate::harness_desync::run_once(&state, host_id, &running, &attached).await;
    }

    // The enabled, prestaging and capturing images and the fleet's host
    // rows: the same for every host, so read once per replica per
    // FLEET_READS_TTL. A failed enabled or prestaging read withholds the
    // ack: the host keeps exactly these images' volumes, so an empty set
    // would make it delete them. Every other ack field is idempotent and
    // rides the next heartbeat.
    //
    // ADR 0035 §5: the bundle pin set. NOT best-effort either — an empty
    // set is an instruction to sweep. ADR 0035 amendment D2 ordering
    // invariant: this read runs strictly AFTER `touch_host_heartbeat`
    // persisted THIS tick's `sandbox_bundles` (early-return on failure
    // above), so a freshly rolled host's FIRST ack already pins its own
    // reattached sandboxes' attachments. Do not move it above the persist,
    // and do not cache it.
    let (fleet, live_bundles) = tokio::join!(
        state.heartbeat_fleet.get(&state),
        state.services.meta.bundle_pin_set()
    );
    let fleet = fleet.map_err(|e| {
        ApiError::Internal(format!(
            "fleet image reads failed; heartbeat ack withheld: {e}"
        ))
    })?;
    let live_bundles = live_bundles.map_err(|e| {
        ApiError::Internal(format!(
            "bundle_pin_set failed; heartbeat ack withheld: {e}"
        ))
    })?;
    let mut enabled_images = fleet.enabled_images.clone();
    let mut prestage_images = fleet.prestage_images.clone();
    // ADR 0095: peer-fill seeds per image — fleet siblings whose
    // `ready_images` carry the digest. Chosen per recipient, never
    // persisted. No host rows ⇒ no seeds ⇒ pure GCS.
    if let Some(hosts) = &fleet.active_hosts {
        let now = state.services.clock.now_utc();
        attach_warm_peers(&mut enabled_images, hosts, host_id, now);
        attach_warm_peers(&mut prestage_images, hosts, host_id, now);
    }

    // ADR 0028 Fix A: reconcile the host's un-acked durable checkpoint
    // records into PG. `record_snapshot` is idempotent on snapshot_id
    // (the eviction pipeline may already have recorded one of these —
    // the re-record is a harmless refresh), so a checkpoint that
    // reached GCS becomes a PG row regardless of which coord (if any)
    // survived the original capture. Per-advert best-effort: an
    // un-acked advert just rides the next heartbeat.
    let mut acked_checkpoints = Vec::new();
    for adv in &hb.checkpoints {
        let events_cursor = state
            .services
            .meta
            .latest_event_idx_at_or_before(adv.session_id, adv.paused_at)
            .await
            .unwrap_or_default();
        let recoverable = crate::api::snapshot::verify_snapshot_recoverable(
            state.services.blob.as_ref(),
            adv.disk_manifest.as_ref(),
            adv.memory_manifest.as_ref(),
            adv.swap_manifest.as_ref(),
        )
        .await;
        let record = engram_core::types::snapshot::SnapshotRecord {
            id: adv.snapshot_id,
            session_id: Some(adv.session_id),
            host_id: Some(host_id),
            image_version: adv.image_version.clone(),
            size_bytes: adv.size_bytes,
            created_at: adv.captured_at,
            last_accessed_at: state.services.clock.now_utc(),
            swap_manifest: adv.swap_manifest,
            disk_manifest: adv.disk_manifest,
            memory_manifest: adv.memory_manifest,
            recoverable,
            aux_bundles: adv.aux_bundles.clone(),
            events_cursor,
            // ADR 0068: this heartbeat's own capability vector already
            // carries the recording host's FC snapshot-version — no
            // separate lookup needed (unlike the eviction pipeline,
            // which stamps from a different host's perspective and has
            // to ask PG for it).
            fc_snapshot_version: hb.capabilities.fc_snapshot_version.clone(),
        };
        match state.services.meta.record_snapshot(record).await {
            Ok(inserted) => {
                acked_checkpoints.push(adv.snapshot_id);
                // Issue #529: the eviction finalize job is host-owned and
                // never talks to the coordinator again once
                // `snapshot_begin` returns — THIS reconcile, on the row's
                // first landing, is now the only place `SnapshotTaken`
                // emits for a D5 eviction. A periodic checkpoint's row
                // (or a re-record of either kind) must NOT re-emit it.
                if inserted && adv.kind == engram_protocol::heartbeat::CheckpointKind::EvictionFinal
                {
                    let _ = state
                        .emit(
                            adv.session_id,
                            SessionEvent::SnapshotTaken {
                                snapshot_id: adv.snapshot_id,
                                size_bytes: adv.size_bytes,
                                at: state.services.clock.now_utc(),
                            },
                        )
                        .await;
                }
                // ADR 0101 C: the durability-floor settle. The evict op
                // no longer flips Idle at capture time — the session is
                // honestly `evicting` until THIS reconcile records the
                // recoverable row, then one guarded UPDATE detaches the
                // sandbox and flips `Evicting → Idle`. Idempotent + CAS:
                // a re-record, a session that already settled, a rebound
                // successor sandbox, or a non-recoverable row all make it
                // a clean `false` no-op. Runs on EVERY eviction-final
                // advert (not just first landing): if the settle itself
                // raced/failed once, the host's re-advert retries it.
                if recoverable
                    && adv.kind == engram_protocol::heartbeat::CheckpointKind::EvictionFinal
                {
                    // The settle's lifecycle facts ride ITS transaction:
                    // the settle is CAS-once (a re-advert after success is
                    // a clean no-op), so facts emitted here afterwards had
                    // a crash window in which they were lost forever —
                    // the same event-loss class as the fenced
                    // post-transition emits, crash-shaped. See the trait
                    // doc on `settle_evicted_session_idle`.
                    let now = state.services.clock.now_utc();
                    let events = vec![
                        SessionEvent::Evicted { at: now },
                        SessionEvent::StatusChanged {
                            from: SessionState::Evicting,
                            to: SessionState::Idle,
                            at: now,
                        },
                    ];
                    let wire = match crate::state::wire_events(&events) {
                        Ok(wire) => wire,
                        Err(e) => {
                            tracing::warn!(
                                session_id = %adv.session_id,
                                error = %e,
                                "eviction settle: event serialize failed; \
                                 the host's re-advert retries it",
                            );
                            continue;
                        }
                    };
                    match state
                        .services
                        .meta
                        .settle_evicted_session_idle(
                            adv.session_id,
                            adv.sandbox_id,
                            adv.snapshot_id,
                            &wire,
                        )
                        .await
                    {
                        Ok(Some(indices)) => {
                            // Best-effort rung clear (the park stamp is
                            // ascent/ledger metadata; lifecycle already
                            // settled above).
                            let _ = state
                                .services
                                .meta
                                .set_session_park_rung(adv.session_id, 0, None)
                                .await;
                            for (idx, event) in indices.into_iter().zip(events) {
                                state.events.publish(
                                    adv.session_id,
                                    crate::state::IndexedEvent {
                                        idx,
                                        event,
                                        ephemeral: false,
                                    },
                                );
                            }
                            tracing::info!(
                                session_id = %adv.session_id,
                                snapshot_id = %adv.snapshot_id,
                                "eviction settled Idle: recoverable snapshot row landed \
                                 (ADR 0101 C durability floor)",
                            );
                        }
                        Ok(None) => {}
                        Err(e) => {
                            tracing::warn!(
                                session_id = %adv.session_id,
                                snapshot_id = %adv.snapshot_id,
                                error = %e,
                                "eviction settle failed; the host's re-advert retries it",
                            );
                        }
                    }
                }
            }
            Err(e) => {
                tracing::warn!(
                    host_id = %host_id,
                    snapshot_id = %adv.snapshot_id,
                    session_id = %adv.session_id,
                    error = %e,
                    "checkpoint advert reconcile failed; host re-advertises next heartbeat",
                );
            }
        }
    }
    if !acked_checkpoints.is_empty() {
        tracing::info!(
            host_id = %host_id,
            count = acked_checkpoints.len(),
            "reconciled host-advertised checkpoints into PG",
        );
    }

    // ADR 0091: flip sessions whose guest control plane is dead. The
    // host re-advertises until a successful capture or destroy clears
    // the entry, so this is idempotent (already-Unreachable sessions
    // skip). Pre-fix a dead guest read `active` indefinitely with every
    // exec bouncing (2026-07-11 campaign C1: a 16+ minute zombie only
    // in-guest execs could unmask).
    for (sandbox_id, session_id) in &hb.unreachable_guests {
        match state.services.meta.get_session(*session_id).await {
            Ok(s)
                if s.status == engram_core::types::SessionState::Active
                    && s.sandbox_id == Some(*sandbox_id) =>
            {
                match state
                    .services
                    .meta
                    .transition_session(
                        *session_id,
                        engram_core::types::SessionState::Unreachable,
                        BindingDisposition::Retain,
                    )
                    .await
                {
                    Ok(prev) => {
                        tracing::warn!(
                            host_id = %host_id,
                            session_id = %session_id,
                            %sandbox_id,
                            "guest control plane dead — session flipped Unreachable (ADR 0091)",
                        );
                        let _ = state
                            .emit(
                                *session_id,
                                crate::state::SessionEvent::StatusChanged {
                                    from: prev,
                                    to: engram_core::types::SessionState::Unreachable,
                                    at: state.services.clock.now_utc(),
                                },
                            )
                            .await;
                    }
                    Err(e) => tracing::warn!(
                        session_id = %session_id, error = %e,
                        "unreachable flip failed (state raced?); host re-advertises next tick",
                    ),
                }
            }
            // Not Active / rebound elsewhere / unknown — nothing to flip;
            // the host clears its entry on destroy.
            _ => {}
        }
    }

    // ADR 0084 P1b: reconcile this host's un-acked capture-job reports.
    // Each write is fenced by `(job_id, epoch)` — any coord replica can
    // perform it, no lease-holder identity involved. A terminal report is
    // acked when either the fenced write actually landed it, OR the row
    // is already terminal at a MATCHING epoch (idempotent re-advertise —
    // e.g. a prior ack this host somehow didn't observe). A terminal
    // report whose epoch no longer matches (the job was reassigned away)
    // is silently dropped: the host's own stale-epoch bookkeeping evicts
    // that attempt, and a fresh report at the new epoch supersedes it.
    let mut acked_capture_jobs = Vec::new();
    for report in &hb.capture_job_reports {
        let applied = match state.services.meta.record_capture_job_report(report).await {
            Ok(applied) => applied,
            Err(e) => {
                tracing::warn!(
                    host_id = %host_id,
                    job_id = %report.job_id,
                    error = %e,
                    "capture job report reconcile failed; host re-advertises next heartbeat",
                );
                false
            }
        };
        // One lookup serves both the ack-idempotency check below and the
        // dashboard mirror's `enable_job_id`. Keep PG errors distinct
        // from "row genuinely absent": an error must NEVER ack (the
        // report may still be landable — losing it would discard a
        // finished capture), while a genuinely-missing row can never
        // land and must ack or the host re-advertises forever.
        let row_lookup = state.services.meta.get_capture_job(report.job_id).await;
        let row = row_lookup.as_ref().ok().and_then(|r| r.as_ref());
        if report.terminal.is_some()
            && should_ack_capture_terminal(applied, &row_lookup, report.epoch)
        {
            acked_capture_jobs.push(report.job_id);
        }
        // Mirror onto the enable_jobs dashboard columns — best-effort,
        // cosmetic only (see `mirror_capture_progress_to_enable_job`'s
        // doc: it does NOT renew any enable-job claim). Gated on
        // `applied` so a fenced-off stale-epoch report can't overwrite
        // the live attempt's dashboard columns.
        if let (true, Some(row)) = (applied, &row) {
            let capture_phase = capture_job_stage_to_phase(report.stage);
            let warm_stage = report.progress.as_ref().and_then(|p| p.detail.as_deref());
            // Empty-string tails must NOT reach the COALESCE mirror: the
            // seed's dump/upload leg frames carry no hook output, and
            // `COALESCE('', old)` takes '' — the 2026-07-14 dev-brain
            // failure wiped the very hook tail the column exists to
            // preserve (the diagnosis survived only in host logs).
            let output_tail = report
                .progress
                .as_ref()
                .and_then(|p| p.log_tail.as_deref())
                .filter(|t| !t.is_empty());
            // ADR 0088 addendum: the capture timeline → the (previously
            // orphaned) `enable_jobs.warm_stages` column. Empty ⇒ None
            // ⇒ COALESCE keeps the last-known timeline.
            let warm_stages = report
                .progress
                .as_ref()
                .filter(|p| !p.warm_stages.is_empty())
                .and_then(|p| serde_json::to_value(&p.warm_stages).ok());
            if let Err(e) = state
                .services
                .meta
                .mirror_capture_progress_to_enable_job(
                    row.enable_job_id,
                    capture_phase.map(|p| p.as_str()),
                    warm_stage,
                    output_tail,
                    warm_stages.as_ref(),
                )
                .await
            {
                tracing::debug!(
                    host_id = %host_id,
                    job_id = %report.job_id,
                    error = %e,
                    "capture job dashboard mirror failed (non-fatal)",
                );
            }
        }
    }
    // This host's current `(job_id, epoch)` assignments — read
    // unconditionally every tick regardless of whether any capture jobs
    // exist fleet-wide (mirrors `list_prestaging_refs`'s posture).
    let capture_assignments = match state
        .services
        .meta
        .capture_assignments_for_host(host_id)
        .await
    {
        Ok(assignments) => Some(assignments),
        Err(e) => {
            tracing::debug!(host_id = %host_id, error = %e, "capture_assignments_for_host failed");
            None
        }
    };

    // ADR 0116 A-D5: ack tombstones the host's running set no longer
    // contains, then advertise what is still outstanding. The `known`
    // flag gates the ack/entomb arms (the issue-#215 "no information ≠
    // empty" asymmetry).
    let tombstoned_sandboxes = crate::dead_host::process_sandbox_tombstones(
        &state.services.meta,
        host_id,
        &hb.running_sandboxes,
        hb.running_sandboxes_known,
    )
    .await;

    Ok(Json(HeartbeatResponse {
        server_time: state.services.clock.now_utc(),
        revoked_sessions: Vec::new(),
        enabled_images,
        prestage_images,
        capturing_disk_manifests: fleet.capturing_disk_manifests.clone(),
        live_bundles,
        acked_checkpoints,
        capture_assignments,
        acked_capture_jobs,
        tombstoned_sandboxes,
    }))
}

/// How long one replica answers heartbeats from one set of fleet-wide
/// reads. Each host heartbeats every 5 s, so one read serves every
/// heartbeat the replica takes in this window; a change to the image sets
/// reaches a host at most this much later.
const FLEET_READS_TTL: std::time::Duration = std::time::Duration::from_secs(1);

/// The heartbeat-ack inputs that are the same for every host.
pub struct FleetReads {
    enabled_images: Vec<EnabledImageRef>,
    prestage_images: Vec<EnabledImageRef>,
    /// `None` when the read failed: the host then keeps the capturing set
    /// it has.
    capturing_disk_manifests: Option<Vec<engram_core::types::manifest::ManifestRef>>,
    /// `None` when the read failed: the acks then carry no warm peers.
    active_hosts: Option<Vec<HostRecord>>,
}

impl FleetReads {
    /// A failed enabled or prestaging read fails the load: the host keeps
    /// exactly the images of those sets, and the wire has no "unknown" for
    /// them. The capturing set and the host rows are optional on the ack.
    async fn load(
        meta: &dyn engram_core::traits::MetadataStore,
    ) -> Result<Self, engram_core::error::MetaError> {
        let (enabled, prestaging, capturing, active_hosts) = tokio::join!(
            meta.list_enabled_images(),
            meta.list_prestaging_refs(),
            meta.capturing_disk_manifests(),
            meta.list_active_hosts(),
        );
        let enabled_images = enabled_image_refs_from_rows(enabled?);
        // A row that fails to deserialize (wire skew mid-roll) is skipped
        // rather than failing every ack.
        let prestage_images: Vec<EnabledImageRef> = prestaging?
            .into_iter()
            .filter_map(|v| match serde_json::from_value::<EnabledImageRef>(v) {
                Ok(r) => Some(r),
                Err(e) => {
                    tracing::warn!(error = %e, "prestage_ref failed to deserialize; skipping");
                    None
                }
            })
            .collect();
        let capturing_disk_manifests = capturing
            .inspect_err(|e| {
                tracing::warn!(error = %e, "capturing_disk_manifests failed; the ack omits the set");
            })
            .ok();
        let active_hosts = active_hosts
            .inspect_err(|e| {
                tracing::debug!(error = %e, "list_active_hosts failed; no warm peers this tick");
            })
            .ok();
        Ok(Self {
            enabled_images,
            prestage_images,
            capturing_disk_manifests,
            active_hosts,
        })
    }
}

type FleetLoad = futures::future::Shared<
    futures::future::BoxFuture<
        'static,
        Result<std::sync::Arc<FleetReads>, std::sync::Arc<engram_core::error::MetaError>>,
    >,
>;

/// One replica's [`FleetReads`], kept for [`FLEET_READS_TTL`] on the
/// injected monotonic clock from the start of the read. Every heartbeat
/// that arrives during a read gets that read's result, success or error.
/// A failed read is not kept: the next heartbeat after it reads again.
#[derive(Default)]
pub struct FleetReadCache {
    slot: parking_lot::Mutex<Option<(std::time::Duration, FleetLoad)>>,
}

impl FleetReadCache {
    async fn get(
        &self,
        state: &crate::state::AppState,
    ) -> Result<std::sync::Arc<FleetReads>, std::sync::Arc<engram_core::error::MetaError>> {
        use futures::FutureExt;
        let load = {
            let mut slot = self.slot.lock();
            let now = state.services.clock.now_mono();
            match slot.as_ref() {
                Some((started, load))
                    if now.saturating_sub(*started) < FLEET_READS_TTL
                        && !matches!(load.peek(), Some(Err(_))) =>
                {
                    load.clone()
                }
                _ => {
                    let meta = state.services.meta.clone();
                    let load = async move {
                        FleetReads::load(meta.as_ref())
                            .await
                            .map(std::sync::Arc::new)
                            .map_err(std::sync::Arc::new)
                    }
                    .boxed()
                    .shared();
                    *slot = Some((now, load.clone()));
                    load
                }
            }
        };
        load.await
    }
}

/// ADR 0084 P1b: map a `CaptureJobStage` to the `CapturePhase` the
/// `enable_jobs.capture_phase` dashboard column has always stored —
/// `Booting -> Boot`, `Warming -> Warm`, `Freezing -> Snapshot`;
/// `Assigned`/`Done`/`Failed` have no rendered phase (`None` leaves the
/// column at its last-known value via `COALESCE`).
/// ADR 0084 §A: may a host's TERMINAL capture-job report be acked (so the
/// host deletes its durable record and stops re-advertising)?
///
/// The rule: ack iff the report either landed (`applied`) or can NEVER
/// land —
///   - the row is genuinely gone, or
///   - the row's epoch has moved past the report's (reassigned away —
///     dead history, fenced off forever), or
///   - the row is already terminal at the same epoch (idempotent
///     re-advertise of an already-landed terminal).
///
/// A LOOKUP ERROR must never ack: the report may still be landable, and
/// acking it would make the host delete the only durable copy of a
/// (possibly successful) capture result on a PG blip. Conversely, the
/// superseded-epoch arm must ack, or a host whose attempt was reassigned
/// away re-advertises its fenced-off terminal every heartbeat FOREVER
/// and leaks the record file.
fn should_ack_capture_terminal(
    applied: bool,
    row_lookup: &Result<Option<engram_core::types::CaptureJobRow>, engram_core::error::MetaError>,
    report_epoch: i64,
) -> bool {
    if applied {
        return true;
    }
    match row_lookup {
        Err(_) => false,
        Ok(None) => true,
        Ok(Some(row)) => {
            row.epoch > report_epoch || (row.epoch == report_epoch && row.stage.is_terminal())
        }
    }
}

fn capture_job_stage_to_phase(
    stage: engram_core::types::CaptureJobStage,
) -> Option<engram_core::types::CapturePhase> {
    use engram_core::types::{CaptureJobStage, CapturePhase};
    match stage {
        CaptureJobStage::Booting => Some(CapturePhase::Boot),
        CaptureJobStage::Warming => Some(CapturePhase::Warm),
        CaptureJobStage::Freezing => Some(CapturePhase::Snapshot),
        CaptureJobStage::Assigned | CaptureJobStage::Done | CaptureJobStage::Failed => None,
    }
}

/// ADR 0015 M5: project enabled-image rows down to the wire
/// representation the host consumes — `(image_uri, manifest_digest)` plus,
/// since ADR 0021 P2, the base snapshot's disk manifest so the host can warm
/// the rootfs working set on NVMe (residency) before sessions restore.
fn enabled_image_refs_from_rows(
    rows: Vec<engram_core::types::EnabledImage>,
) -> Vec<EnabledImageRef> {
    rows.iter().filter_map(enabled_image_ref).collect()
}

/// ADR 0036 amendment (issue #538): the single-row half of
/// [`enabled_image_refs_from_rows`]'s projection, shared with
/// `enable_scanner`'s `Prestaging`-stage advertisement so the two build
/// paths can't drift — a row the enable scanner just captured (about to be
/// upserted) and a row already live in `enabled_images` project to the
/// SAME wire shape.
pub(crate) fn enabled_image_ref(row: &engram_core::types::EnabledImage) -> Option<EnabledImageRef> {
    // base_snapshot_disk_manifest is NOT NULL on a persisted row (migration
    // 0042); the Option here is only the build-then-stamp shape.
    // Defensively skip (rather than panic) the impossible None so one
    // malformed row can't break the whole advertisement.
    let Some(base_snapshot_disk_manifest) = row.base_snapshot_disk_manifest else {
        tracing::error!(
            image_uri = %row.image_uri,
            "enabled image has no base_snapshot_disk_manifest (NOT NULL invariant violated); not advertising",
        );
        return None;
    };
    // ADR 0022 Option A: base_snapshot_id is NOT NULL (migration 0038); same
    // defensive skip — the host needs it to key the per-template memfile
    // residency path.
    let Some(base_snapshot_id) = row.base_snapshot_id else {
        tracing::error!(
            image_uri = %row.image_uri,
            "enabled image has no base_snapshot_id (NOT NULL invariant violated); not advertising",
        );
        return None;
    };
    // ADR 0021 P2 (memory residency): nullable since migration 0049. `None`
    // for cold-boot backends (VZ) that capture a disk-only base snapshot —
    // advertise the row anyway; the host's prefetch warms only the disk
    // tier when memory is absent.
    Some(EnabledImageRef {
        image_uri: row.image_uri.clone(),
        manifest_digest: ManifestDigest(row.manifest_digest.clone()),
        base_snapshot_id,
        base_snapshot_disk_manifest,
        base_snapshot_memory_manifest: row.base_snapshot_memory_manifest,
        warm_peers: Vec::new(),
    })
}

/// ADR 0095: how many peer-fill seeds ride each image entry. Two: one
/// primary plus one alternate, so a requester's bounded second dial has
/// somewhere to go without waiting a heartbeat tick.
const WARM_PEER_SEEDS: usize = 2;

/// ADR 0095: stamp `warm_peers` onto image entries — fleet siblings
/// whose `ready_images` carry the digest, schedulable
/// ([`crate::placement::host_is_schedulable`]: Ready, uncordoned,
/// heartbeat-fresh, wire-compatible), with a dialable addr, excluding
/// the recipient. Pure so it unit-tests without PG.
///
/// Seed spread: candidates rotate by a hash of (recipient, digest), so
/// concurrent warmers fan out across the ready set instead of camping
/// on one seed, and a given recipient keeps stable seeds across ticks
/// (connection reuse) until the ready set changes.
pub(crate) fn attach_warm_peers(
    refs: &mut [EnabledImageRef],
    hosts: &[engram_core::types::host::HostRecord],
    recipient: engram_core::HostId,
    now: chrono::DateTime<chrono::Utc>,
) {
    use std::hash::{Hash, Hasher};
    let ttl = crate::placement::placement_ttl();
    for r in refs.iter_mut() {
        let mut candidates: Vec<(engram_core::HostId, &str)> = hosts
            .iter()
            .filter(|h| {
                h.id != recipient
                    && h.ready_images
                        .iter()
                        .any(|d| d == r.manifest_digest.as_str())
            })
            // `host_can_serve_chunks`, NOT `host_is_schedulable`: a
            // cordoned host mid-drain still serves reads happily, and
            // during a roll it's often the warmest seed available.
            .filter_map(|h| crate::placement::host_can_serve_chunks(h, now, ttl).map(|a| (h.id, a)))
            .collect();
        if candidates.is_empty() {
            r.warm_peers = Vec::new();
            continue;
        }
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        recipient.hash(&mut hasher);
        r.manifest_digest.as_str().hash(&mut hasher);
        let rot = (hasher.finish() as usize) % candidates.len();
        candidates.rotate_left(rot);
        r.warm_peers = candidates
            .into_iter()
            .take(WARM_PEER_SEEDS)
            .map(|(host_id, addr)| engram_protocol::heartbeat::PeerRef {
                host_id,
                addr: addr.to_string(),
            })
            .collect();
    }
}

// ---- POST /api/hosts/:id/auth/resolve-registry ----

#[derive(Deserialize)]
pub struct ResolveRegistryAuthRequest {
    /// OCI registry host (e.g. `ghcr.io`).
    pub registry_host: String,
}

#[derive(Serialize)]
pub struct ResolveRegistryAuthResponse {
    /// `None` for anonymous / unknown registries; `Some` for an
    /// entry the coord resolved via its `PgAuthResolver`.
    pub creds: Option<RegistryCreds>,
}

#[derive(Serialize)]
pub struct RegistryCreds {
    pub username: String,
    pub password: String,
}

pub async fn resolve_registry_auth(
    State(state): State<SharedState>,
    Path(host_id): Path<HostId>,
    Json(req): Json<ResolveRegistryAuthRequest>,
) -> Result<Json<ResolveRegistryAuthResponse>, ApiError> {
    tracing::debug!(
        host_id = %host_id,
        host = %req.registry_host,
        "host-agent requested OCI auth resolution (HTTP)"
    );
    let creds = state
        .services
        .auth_resolver
        .resolve(&req.registry_host)
        .await
        .map_err(|e| ApiError::Internal(format!("resolve registry auth: {e}")))?
        .map(|c| RegistryCreds {
            username: c.username,
            password: c.password,
        });
    Ok(Json(ResolveRegistryAuthResponse { creds }))
}

// ---- POST /api/hosts/:id/capture-jobs/:job_id/claim ----

/// ADR 0084 P1b: the epoch a host is claiming — sent so the coordinator
/// can reject a stale claim (a host that raced a reassignment, or one
/// replaying an old `HeartbeatAck.capture_assignments` entry) instead of
/// silently handing out a fresh `CaptureJobSpec` for an epoch it no
/// longer owns.
#[derive(Deserialize)]
pub struct ClaimCaptureJobRequest {
    pub epoch: i64,
}

/// ADR 0084 §A: resolve the full dispatch for `(host_id, job_id, epoch)`
/// — `SandboxSpec` (same construction `capture_and_record_base_snapshot`
/// used to do directly), the image's optional `[warm]` hook, the
/// capture-time env resolved FRESH against `SecretStore` (fail-loud), and
/// the capture egress policy keyed by a synthetic session id derived
/// deterministically from `job_id` (stable across every claim of the
/// same job). Secrets ride only this authed response — never PG, never
/// the heartbeat, never the durable host-side record.
///
/// Validates the row is actually assigned to `host_id` at `epoch` and
/// non-terminal before doing any of that work. A resolve-env failure
/// (missing/unresolvable secret) is NOT retried by the host — it's a
/// deterministic misconfiguration, so THIS handler fails the job
/// directly (non-retryable) via a synthetic terminal report through the
/// same fenced `record_capture_job_report` path the heartbeat reconcile
/// uses, then returns the error to the host (which never gets a spec to
/// run, so it never starts an executor for this job/epoch).
pub async fn claim_capture_job(
    State(state): State<SharedState>,
    Path((host_id, job_id)): Path<(HostId, engram_core::types::CaptureJobId)>,
    Json(req): Json<ClaimCaptureJobRequest>,
) -> Result<Json<engram_core::types::capture_job::CaptureJobSpec>, ApiError> {
    let row = state
        .services
        .meta
        .get_capture_job(job_id)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("capture job {job_id} not found")))?;
    // ADR 0084 (c): `host_id` is `None` while WAITING for capacity — a
    // waiting job is never dispatched to any host, so a claim for one is a
    // stale/forged request. Only a job bound to exactly this host claims.
    if row.host_id != Some(host_id) {
        return Err(ApiError::BadRequest(format!(
            "capture job {job_id} is assigned to host {:?}, not {host_id}",
            row.host_id
        )));
    }
    if row.stage.is_terminal() {
        return Err(ApiError::Conflict(format!(
            "capture job {job_id} is already terminal ({})",
            row.stage
        )));
    }
    if row.epoch != req.epoch {
        return Err(ApiError::Conflict(format!(
            "capture job {job_id} claim requested epoch {}, current epoch is {}",
            req.epoch, row.epoch
        )));
    }

    let config = row.image_config.merged_with(&row.oci_defaults);
    let disk_manifest: engram_core::types::manifest::ManifestRef =
        row.disk_manifest.parse().map_err(|e| {
            ApiError::Internal(format!(
                "capture job {job_id}: stored disk_manifest {:?} failed to parse: {e}",
                row.disk_manifest
            ))
        })?;

    // Same construction `capture_and_record_base_snapshot` used to do
    // directly (issue #192: digest-pin `spec.image` so a moving tag can't
    // let the host's local OCI cache serve a different bake than the one
    // materialized; ADR 0057: capture boots with allow-all egress — a
    // trusted, ephemeral build step).
    let capture_uri = engram_oci::digest_pinned_uri(
        &row.image_uri,
        &engram_oci::Digest256(row.manifest_digest.clone()),
    );
    let capture_network = engram_core::types::image::NetworkPolicy {
        default: engram_core::types::image::NetworkDefault::Allow,
        allow_hosts: Vec::new(),
        allow_host_patterns: Vec::new(),
    };
    let spec = crate::boot_materializer::capture_boot_spec(
        &capture_uri,
        &config,
        Some(disk_manifest),
        capture_network,
    );

    let warm_env = config
        .warm
        .as_ref()
        .map(|w| w.env.as_slice())
        .unwrap_or(&[]);
    let resolved_env = match crate::api::enabled_images::resolve_capture_env(
        &state,
        &row.image_uri,
        warm_env,
    )
    .await
    {
        Ok(env) => env,
        Err(e) => {
            // Deterministic misconfiguration — fail the job directly
            // (non-retryable) rather than hand the host a spec it
            // can't run, and rather than let the host report a
            // retryable transport-shaped failure for what is really
            // an operator fix (add the secret / fix the ref).
            let report = engram_core::types::CaptureJobReport {
                job_id,
                epoch: row.epoch,
                stage: engram_core::types::CaptureJobStage::Failed,
                progress: None,
                fc_snapshot_version: None,
                terminal: Some(engram_core::types::CaptureTerminalReport::Failed {
                    error: e.to_string(),
                    error_stage: "assigned".to_string(),
                    retryable: false,
                }),
            };
            if let Err(write_err) = state.services.meta.record_capture_job_report(&report).await {
                tracing::warn!(%job_id, error = %write_err, "claim_capture_job: failed to record env-resolve failure");
            }
            return Err(e);
        }
    };

    let capture_egress = config
        .warm
        .as_ref()
        .and_then(|w| w.network.as_ref())
        .and_then(|n| {
            crate::session_boot::assemble_capture_egress_policy(
                n,
                crate::session_boot::synthetic_capture_session_id(job_id),
            )
        });

    let cold_base_plan =
        crate::api::enabled_images::resolve_cold_base_plan(&state, host_id, &row, &config).await;

    tracing::info!(
        host_id = %host_id,
        %job_id,
        epoch = req.epoch,
        image_uri = %row.image_uri,
        cold_base_plan = ?cold_base_plan,
        "host claimed capture job",
    );
    Ok(Json(engram_core::types::capture_job::CaptureJobSpec {
        spec,
        warm: config.warm,
        resolved_env,
        capture_egress,
        cold_base_plan,
    }))
}

// ---- POST /api/sessions/:session_id/harness-events ----

#[derive(Deserialize)]
pub struct HarnessEventRequest {
    #[serde(default)]
    pub delivery: Option<crate::state::EventDelivery>,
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
    // Same call the WS supervisor makes
    // (`api/hosts.rs:357-360`). Existing `state.emit` semantics
    // de-dupe back-to-back duplicate harness-idle events; out-of-
    // order arrival across coord pods is safe because session_event
    // rows carry a monotonic `idx` from Postgres.
    crate::state::emit_harness_event(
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

// ---- POST /api/sessions/:session_id/integration-asset (ADR 0056 Phase 4) ----

#[derive(Deserialize)]
pub struct IntegrationAssetReport {
    pub provider: String,
    pub asset_kind: String,
    /// `"action"` | `"asset"` — anything but `"asset"` is treated as `Action`.
    pub surface: String,
    pub data: serde_json::Value,
    #[serde(default)]
    pub fetchable_url: Option<String>,
    pub at: DateTime<Utc>,
}

/// The host-agent's egress proxy observed a response on a marked endpoint and
/// built an asset from the *real* response bytes (never a guest claim — the
/// proxy is the trusted observer). Append it as an `IntegrationAsset` session
/// event, the same `state.emit` path the mediated forge PR uses.
pub async fn integration_asset_ingest(
    State(state): State<SharedState>,
    Path(session_id): Path<SessionId>,
    Json(req): Json<IntegrationAssetReport>,
) -> Result<StatusCode, ApiError> {
    let surface = match req.surface.as_str() {
        "asset" => crate::state::AssetSurface::Asset,
        _ => crate::state::AssetSurface::Action,
    };
    let fetchable = req
        .fetchable_url
        .map(|url| crate::state::FetchableRef::External { url });
    state
        .emit(
            session_id,
            crate::state::SessionEvent::IntegrationAsset {
                provider: req.provider,
                asset_kind: req.asset_kind,
                surface,
                data: req.data,
                fetchable,
                at: req.at,
            },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---- POST /api/hosts/:id/sessions/:session_id/inject/refresh (WS4) ----

#[derive(Deserialize)]
pub struct RefreshInjectRequest {
    /// Immutable host-side authority stored on the inject entry at boot.
    pub mint_source: engram_core::types::integration::CredentialMintSource,
    #[serde(default)]
    pub purpose: engram_core::types::integration::CredentialPurpose,
}

#[derive(Serialize)]
pub struct RefreshInjectResponse {
    /// The header the credential renders into (unchanged across a refresh, but
    /// returned so the proxy needn't assume the scheme).
    pub header_name: String,
    /// The freshly rendered header value (e.g. `Bearer ghs_…`) — the proxy
    /// substitutes it verbatim. Host-side only; never reaches the guest.
    pub secret: String,
    /// When the new credential expires (drives the proxy's next refresh).
    pub expires_at: DateTime<Utc>,
}

/// Refresh a credential for a non-terminal session bound to the requesting host.
/// The mint source must be one that the session's persisted policy holds.
pub async fn refresh_inject(
    State(state): State<SharedState>,
    Path((host_id, session_id)): Path<(HostId, SessionId)>,
    Json(req): Json<RefreshInjectRequest>,
) -> Result<Json<RefreshInjectResponse>, ApiError> {
    let session = state.services.meta.get_session(session_id).await?;
    // Check ownership first, so that a host cannot read the state of a
    // session that it does not run.
    if session.host_id != Some(host_id) {
        return Err(ApiError::Forbidden(format!(
            "session {session_id} is not assigned to host {host_id}"
        )));
    }
    if session.status.is_terminal() {
        return Err(ApiError::Conflict(format!(
            "session {session_id} is terminal ({})",
            session.status.as_str()
        )));
    }
    let policy = crate::api::sessions::load_session_policy(&state, session_id).await?;
    if !policy.is_some_and(|p| p.grants_mint_source(&req.mint_source)) {
        return Err(ApiError::Forbidden(format!(
            "session {session_id} has no credential source {:?}",
            req.mint_source
        )));
    }
    // A host-only purpose exists only for a source the orchestrator mints.
    let remote_connection = {
        use engram_core::types::integration::CredentialMintSource as Source;
        match &req.mint_source {
            Source::Federated { connection_id, .. } => Some(connection_id),
            Source::Connection {
                connection_id,
                provider,
            } if !state.integrations.has_local_provider(provider) => Some(connection_id),
            Source::Connection { .. }
            | Source::OauthConnector { .. }
            | Source::OauthUser { .. } => None,
        }
    };
    let (header_name, secret, expires_at) = if req.purpose.as_str() == "api" {
        let (header, expires_at) =
            crate::session_boot::refresh_inject_header(&state, session_id, &req.mint_source)
                .await?
                .ok_or_else(|| {
                    ApiError::Internal(format!(
                        "inject refresh for {:?} on session {session_id} could not be minted",
                        req.mint_source
                    ))
                })?;
        (header.name, header.value, expires_at)
    } else if let Some(connection_id) = remote_connection {
        let (token, expires_at) = crate::session_boot::mint_remote_connection_credential(
            &state,
            session_id,
            connection_id,
            req.purpose.clone(),
        )
        .await
        .ok_or_else(|| ApiError::Internal("host credential could not be minted".into()))?;
        (String::new(), token, expires_at)
    } else {
        return Err(ApiError::BadRequest(
            "credential purpose is invalid for source".into(),
        ));
    };
    tracing::debug!(
        %host_id,
        %session_id,
        source = ?req.mint_source,
        purpose = ?req.purpose,
        %expires_at,
        "minted host-side connection credential",
    );
    Ok(Json(RefreshInjectResponse {
        header_name,
        secret,
        expires_at,
    }))
}

/// The store-level core of the [`register`] handler's rehydration list.
/// Returns the VM-resident sandboxes PG has bound to `host_id`: every
/// `reserves_host_memory` state, so rung-parked Evicting survivors count as
/// well as Active ones. The boundary simulator's register-rehydrate leg
/// drives this exact listing.
pub async fn register_rehydrate_list_core(
    state: &SharedState,
    host_id: HostId,
) -> Result<Vec<RehydrateSandboxRef>, ApiError> {
    let rows = state
        .services
        .meta
        .list_resident_sandbox_assignments_on_host(host_id)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(session_id, sandbox_id, _)| RehydrateSandboxRef {
            session_id,
            sandbox_id,
        })
        .collect())
}

/// ADR 0034: fast control-plane nomination. The snapshot pipeline must
/// not run inline here: a fat session's eviction (60-90s+) outlives the
/// host's POST timeout, the connection drop cancels the handler future
/// mid-pipeline, and the eviction dies silently. The handler only flips `Active → Evicting` — a single PG UPDATE — and
/// the eviction scanner (`idle_evictor::spawn_eviction_scanner`)
/// drives the pipeline outside any request lifetime.
///
/// Response semantics: `accepted` = "the candidate is in (or already
/// past) the Evicting lane" — including the no-op cases below;
/// `failed` = "couldn't read or transition the row." The host
/// re-nominates a still-Evicting sandbox on every 10s tick until the
/// pipeline destroys it; counting those re-nominations as accepted
/// no-ops is what keeps that loop silent and cheap.
/// ADR 0045 C1: the migration export TTL's dumb-host ownership check.
/// A source host-agent holding a frozen export past its TTL (no
/// commit/abort arrived — a coordinator death mid-move) asks: "does
/// session X still bind my sandbox Y?" `true` ⇒ the move never landed,
/// un-pause in place (abort). `false` ⇒ the session moved on (the
/// scanner rehomed it, or the rebind landed without the commit) —
/// destroying the stale frozen source is safe and REQUIRED (resuming
/// it would split state).
pub async fn sandbox_ownership(
    State(state): State<SharedState>,
    Path((_host_id, session_id, sandbox_id)): Path<(HostId, SessionId, SandboxId)>,
) -> Result<Json<SandboxOwnershipResponse>, ApiError> {
    let owned = sandbox_ownership_core(&state, session_id, sandbox_id).await?;
    Ok(Json(SandboxOwnershipResponse { owned }))
}

/// The store-level core of [`sandbox_ownership`] (ADR 0098 R-CoSim, the
/// run_once pattern applied to handlers). Zero behavior change — the
/// ADR 0092 non-terminal predicate lives here so the boundary simulator
/// drives the exact ownership answer the host-agent's reconcile tick reads.
pub async fn sandbox_ownership_core(
    state: &SharedState,
    session_id: SessionId,
    sandbox_id: SandboxId,
) -> Result<bool, ApiError> {
    // ADR 0092 hardening: a terminal row owns nothing, even if its
    // `sandbox_id` column still carries the binding — a create that
    // failed AFTER the VM spawned flips the session Failed and leans on
    // the teardown reconciler to reap the live VM; answering
    // `owned=true` here kept those orphans alive (and their guest
    // memory pinned) indefinitely. Mirrors `session_owning_sandbox`'s
    // non-terminal predicate.
    //
    // ADR 0123 B: an open teleport owns BOTH its endpoints. After commit
    // the session names the destination, but the source is still the
    // page server of a live move (or a held snapshot source awaiting
    // release); answering `false` would let the host's export TTL sweep
    // destroy it under a draining destination.
    let session = match state.services.meta.get_session(session_id).await {
        Ok(s) => s,
        Err(engram_core::MetaError::NotFound) => return Ok(false),
        Err(e) => return Err(ApiError::Internal(format!("get_session: {e}"))),
    };
    if session.sandbox_id == Some(sandbox_id) && !session.status.is_terminal() {
        return Ok(true);
    }
    let moving = state
        .services
        .meta
        .open_teleport_for_session(session_id)
        .await
        .map_err(|e| ApiError::Internal(format!("open_teleport_for_session: {e}")))?;
    Ok(moving.is_some_and(|t| {
        t.source_sandbox_id == sandbox_id || t.dest_sandbox_id == Some(sandbox_id)
    }))
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct SandboxOwnershipResponse {
    pub owned: bool,
}

/// ADR 0090: the teardown reconciler's unknown-binding form — "does ANY
/// session own sandbox Y on this host?" A fresh host-agent generation
/// whose binding rehydrate failed has no local binding for a pidfd-reattached
/// survivor; before the reconciler may count an orphan strike it must ask
/// here. Returns the owning session id (non-terminal states only, incl.
/// `host_lost`) so the host can also repopulate its binding table.
pub async fn sandbox_owner(
    State(state): State<SharedState>,
    Path((host_id, sandbox_id)): Path<(HostId, SandboxId)>,
) -> Result<Json<SandboxOwnerResponse>, ApiError> {
    let session_id = sandbox_owner_core(&state, host_id, sandbox_id).await?;
    Ok(Json(SandboxOwnerResponse { session_id }))
}

/// The store-level core of [`sandbox_owner`] (ADR 0098 R-CoSim, the
/// run_once pattern applied to handlers). Zero behavior change.
pub async fn sandbox_owner_core(
    state: &SharedState,
    host_id: HostId,
    sandbox_id: SandboxId,
) -> Result<Option<SessionId>, ApiError> {
    state
        .services
        .meta
        .session_owning_sandbox(host_id, sandbox_id)
        .await
        .map_err(|e| ApiError::Internal(format!("session_owning_sandbox: {e}")))
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct SandboxOwnerResponse {
    pub session_id: Option<SessionId>,
}

#[cfg(test)]
// tests drive a live system; wall clock/OS entropy here is input, not a decision source (ADR 0098 D1)
#[allow(clippy::disallowed_methods)]
mod tests {
    use super::*;
    use crate::config::CoordinatorConfig;
    use crate::host_registry::HostRegistry;
    use crate::state::tests::MiniMeta;
    use crate::state::AppState;
    use crate::Services;
    use engram_core::traits::SandboxBackend;

    use crate::test_support::sim_state;

    /// Persist a session policy that holds one inject entry per mint source.
    async fn bind_mint_sources(
        meta: &engram_sim::SimMetadataStore,
        session: SessionId,
        sources: &[engram_core::types::integration::CredentialMintSource],
    ) {
        use engram_core::traits::MetadataStore;
        use engram_core::types::integration::{IntegrationInject, IntegrationPolicy};
        let policy = IntegrationPolicy {
            injects: sources
                .iter()
                .map(|source| IntegrationInject {
                    hosts: vec!["api.example.com".into()],
                    header_name: String::new(),
                    header_template: String::new(),
                    secret_ref: String::new(),
                    mint_source: Some(source.clone()),
                    methods: Vec::new(),
                    path_globs: Vec::new(),
                    graphql_operation: String::new(),
                    graphql_field: String::new(),
                })
                .collect(),
            ..Default::default()
        };
        meta.bind_session_integration_policy(session, &serde_json::to_string(&policy).unwrap())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn refresh_requires_a_bound_nonterminal_session() {
        use engram_core::traits::MetadataStore;
        use engram_core::types::integration::{CredentialMintSource, CredentialPurpose};
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = sim_state(meta.clone(), clock);
        let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github(
            "test-token",
        ));
        Arc::get_mut(&mut state).unwrap().integrations =
            crate::integrations::IntegrationBroker::with(forge.clone());
        let session = meta
            .create_session(engram_core::types::session::SessionSpec {
                image: "test/image:v1".into(),
                mode: Default::default(),
            })
            .await
            .unwrap();
        bind_mint_sources(
            &meta,
            session,
            &[
                CredentialMintSource::Connection {
                    connection_id: "test-connection".into(),
                    provider: "github".into(),
                },
                CredentialMintSource::Connection {
                    connection_id: "test-connection".into(),
                    provider: "gcp".into(),
                },
            ],
        )
        .await;
        let host = HostId::from(uuid::Uuid::from_u128(1));
        let other = HostId::from(uuid::Uuid::from_u128(2));
        let missing = SessionId::from(uuid::Uuid::from_u128(3));
        let request = || {
            Json(RefreshInjectRequest {
                mint_source: CredentialMintSource::Connection {
                    connection_id: "test-connection".into(),
                    provider: "github".into(),
                },
                purpose: CredentialPurpose::default(),
            })
        };
        let call =
            |host, session| refresh_inject(State(state.clone()), Path((host, session)), request());
        assert!(matches!(
            call(host, missing).await,
            Err(ApiError::NotFound(_))
        ));
        assert!(matches!(
            call(host, session).await,
            Err(ApiError::Forbidden(_))
        ));
        meta.assign_session_host(session, Some(host)).await.unwrap();
        assert!(matches!(
            call(other, session).await,
            Err(ApiError::Forbidden(_))
        ));
        for status in [
            SessionState::Completed,
            SessionState::Failed,
            SessionState::Dead,
        ] {
            meta.with_db_mut(|db| db.sessions.get_mut(&session).unwrap().session.status = status);
            assert!(matches!(
                call(host, session).await,
                Err(ApiError::Conflict(_))
            ));
            assert!(matches!(
                call(other, session).await,
                Err(ApiError::Forbidden(_))
            ));
        }
        let remote_request = || {
            Json(RefreshInjectRequest {
                mint_source: CredentialMintSource::Connection {
                    connection_id: "test-connection".into(),
                    provider: "gcp".into(),
                },
                purpose: CredentialPurpose::new("tunnel"),
            })
        };
        assert!(matches!(
            refresh_inject(
                State(state.clone()),
                Path((host, session)),
                remote_request()
            )
            .await,
            Err(ApiError::Conflict(_))
        ));
        meta.with_db_mut(|db| {
            db.sessions.get_mut(&session).unwrap().session.status = SessionState::Active
        });
        assert!(matches!(
            refresh_inject(
                State(state.clone()),
                Path((other, session)),
                remote_request()
            )
            .await,
            Err(ApiError::Forbidden(_))
        ));
        assert!(matches!(
            refresh_inject(
                State(state.clone()),
                Path((host, missing)),
                remote_request()
            )
            .await,
            Err(ApiError::NotFound(_))
        ));
        assert!(forge.recorded_mint_caps().is_empty());
        let response = call(host, session).await.unwrap();
        assert!(!response.secret.is_empty());
        assert_eq!(forge.recorded_mint_caps().len(), 1);
        meta.set_outage(true);
        assert!(matches!(
            call(host, session).await,
            Err(ApiError::Internal(_))
        ));
        assert_eq!(forge.recorded_mint_caps().len(), 1);
    }

    /// A refresh mints only for a source in the session's persisted policy.
    #[tokio::test]
    async fn refresh_refuses_a_source_outside_the_session_policy() {
        use engram_core::traits::MetadataStore;
        use engram_core::types::integration::{CredentialMintSource, CredentialPurpose};
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = sim_state(meta.clone(), clock);
        let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github(
            "test-token",
        ));
        Arc::get_mut(&mut state).unwrap().integrations =
            crate::integrations::IntegrationBroker::with(forge.clone());
        let session = meta
            .create_session(engram_core::types::session::SessionSpec {
                image: "test/image:v1".into(),
                mode: Default::default(),
            })
            .await
            .unwrap();
        let host = HostId::from(uuid::Uuid::from_u128(1));
        meta.assign_session_host(session, Some(host)).await.unwrap();
        let source = |connection_id: &str| CredentialMintSource::Connection {
            connection_id: connection_id.into(),
            provider: "github".into(),
        };
        let call = |mint_source| {
            refresh_inject(
                State(state.clone()),
                Path((host, session)),
                Json(RefreshInjectRequest {
                    mint_source,
                    purpose: CredentialPurpose::default(),
                }),
            )
        };

        // No persisted policy: no source is granted.
        assert!(matches!(
            call(source("conn-held")).await,
            Err(ApiError::Forbidden(_))
        ));
        bind_mint_sources(&meta, session, &[source("conn-held")]).await;
        for refused in [
            source("conn-other"),
            CredentialMintSource::Connection {
                connection_id: "conn-held".into(),
                provider: "gcp".into(),
            },
            CredentialMintSource::OauthConnector {
                connection_id: "conn-held".into(),
                provider: "github".into(),
            },
        ] {
            assert!(matches!(call(refused).await, Err(ApiError::Forbidden(_))));
        }
        assert!(forge.recorded_mint_caps().is_empty());
        let response = call(source("conn-held")).await.unwrap();
        assert!(!response.secret.is_empty());
        assert_eq!(forge.recorded_mint_caps().len(), 1);
    }

    /// A host-only purpose (a Cloud SQL tunnel login) returns the raw token
    /// for both remote sources, and is refused for a source the orchestrator
    /// does not mint.
    #[tokio::test]
    async fn a_host_only_purpose_mints_the_raw_token_for_remote_sources() {
        use crate::test_support::{FakeConnectionBroker, FAKE_BROKER_EXPIRY};
        use engram_core::traits::MetadataStore;
        use engram_core::types::integration::{CredentialMintSource, CredentialPurpose};
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = sim_state(meta.clone(), clock);
        let broker = FakeConnectionBroker::start().await;
        Arc::get_mut(&mut state).unwrap().integrations = broker.integrations();
        let session = meta
            .create_session(engram_core::types::session::SessionSpec {
                image: "test/image:v1".into(),
                mode: Default::default(),
            })
            .await
            .unwrap();
        let host = HostId::from(uuid::Uuid::from_u128(1));
        meta.assign_session_host(session, Some(host)).await.unwrap();
        bind_mint_sources(
            &meta,
            session,
            &[
                CredentialMintSource::Federated {
                    connection_id: "conn-new".into(),
                    provider: "gcp".into(),
                },
                CredentialMintSource::Connection {
                    connection_id: "conn-old".into(),
                    provider: "gcp".into(),
                },
                CredentialMintSource::OauthConnector {
                    connection_id: "conn-linear".into(),
                    provider: "linear".into(),
                },
                CredentialMintSource::Connection {
                    connection_id: "conn-github".into(),
                    provider: "github".into(),
                },
            ],
        )
        .await;
        let call = |mint_source| {
            refresh_inject(
                State(state.clone()),
                Path((host, session)),
                Json(RefreshInjectRequest {
                    mint_source,
                    purpose: CredentialPurpose::new("cloud_sql_login"),
                }),
            )
        };

        for (index, mint_source) in [
            CredentialMintSource::Federated {
                connection_id: "conn-new".into(),
                provider: "gcp".into(),
            },
            CredentialMintSource::Connection {
                connection_id: "conn-old".into(),
                provider: "gcp".into(),
            },
        ]
        .into_iter()
        .enumerate()
        {
            let response = call(mint_source).await.unwrap();
            assert_eq!(response.header_name, "");
            assert_eq!(response.secret, format!("tok-{}", index + 1));
            assert_eq!(
                response.expires_at,
                FAKE_BROKER_EXPIRY.parse::<DateTime<Utc>>().unwrap()
            );
        }
        let requests = broker.requests();
        assert_eq!(
            requests
                .iter()
                .map(|request| (
                    request.body["connectionId"].as_str().unwrap(),
                    request.body["purpose"].as_str().unwrap()
                ))
                .collect::<Vec<_>>(),
            vec![
                ("conn-new", "cloud_sql_login"),
                ("conn-old", "cloud_sql_login")
            ]
        );

        for local in [
            CredentialMintSource::OauthConnector {
                connection_id: "conn-linear".into(),
                provider: "linear".into(),
            },
            CredentialMintSource::Connection {
                connection_id: "conn-github".into(),
                provider: "github".into(),
            },
        ] {
            assert!(matches!(call(local).await, Err(ApiError::BadRequest(_))));
        }
        assert_eq!(broker.requests().len(), 2);
    }

    /// Heartbeats within one window share a read; the next window reads
    /// again, and a failed read is not kept.
    #[tokio::test]
    async fn fleet_reads_are_shared_within_the_window_and_a_failure_is_not_kept() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(7)),
        );
        let state = sim_state(meta.clone(), clock.clone());
        state.heartbeat_fleet.get(&state).await.expect("first read");

        meta.set_outage(true);
        state
            .heartbeat_fleet
            .get(&state)
            .await
            .expect("a heartbeat inside the window reads nothing");
        clock.advance(FLEET_READS_TTL);
        assert!(
            state.heartbeat_fleet.get(&state).await.is_err(),
            "the next window reads again"
        );
        meta.set_outage(false);
        state
            .heartbeat_fleet
            .get(&state)
            .await
            .expect("the failed read was not kept");
    }

    /// The host decides which chunks are traced: a chunk without trace
    /// context gets no ingest span, and every other event gets one.
    #[test]
    fn ingest_span_follows_the_host_chunk_sampling() {
        let _subscriber = tracing::subscriber::set_default(tracing_subscriber::registry());
        let request = |event| HarnessEventRequest {
            delivery: None,
            sandbox_id: SandboxId::new(),
            event,
            at: Utc::now(),
        };
        let chunk = request(HarnessEvent::AgentMessageChunk {
            run_id: "r1".into(),
            message_id: "m1".into(),
            chunk: "token".into(),
        });
        let idle = request(HarnessEvent::Idle);
        let traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
        let session_id = SessionId::new();

        assert!(ingest_span(session_id, &chunk, None).is_none());
        assert!(!ingest_span(session_id, &chunk, Some(traceparent)).is_none());
        assert!(!ingest_span(session_id, &idle, None).is_none());
    }

    use engram_core::types::session::SessionMode;
    use engram_core::types::Session;
    use engram_core::types::SessionState;
    use engram_sandbox_process::ProcessBackend;
    use engram_secrets_dev::InMemorySecretStore;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn build_state_for_session(session: Session) -> (SharedState, Arc<MiniMeta>, TempDir) {
        let local = TempDir::new().unwrap();
        let backend: Arc<dyn SandboxBackend> =
            Arc::new(ProcessBackend::new(local.path().join("sandboxes")));
        let meta = Arc::new(MiniMeta::new(session));
        let host_registry = Arc::new(HostRegistry::new(
            meta.clone() as Arc<dyn engram_core::traits::MetadataStore>
        ));
        let local_host: Arc<dyn engram_core::traits::HostClient> = Arc::new(
            engram_host_agent::LocalHostClient::with_noop_hub(backend.clone()),
        );
        host_registry.register(engram_core::HostId::new(), local_host);
        let services = Services {
            meta: meta.clone(),
            host: host_registry.clone() as Arc<dyn engram_core::traits::HostClient>,
            secrets: Arc::new(InMemorySecretStore::new()),
            kek: Arc::new(engram_crypto::EnvVarKeyProvider::from_bytes(
                [0u8; 32], "test:v1",
            )),
            oci: std::sync::Arc::new(engram_oci::OciClient::new(std::sync::Arc::new(
                engram_oci::AnonymousResolver,
            ))),
            auth_resolver: std::sync::Arc::new(engram_oci::AnonymousResolver),
            blob: std::sync::Arc::new(engram_storage_local::LocalBlobStorage::new(
                std::env::temp_dir().join("engram-blobs-test"),
            )),
            chunk_store: engram_chunk_store::ChunkStore::new(std::sync::Arc::new(
                engram_storage_local::LocalBlobStorage::new(
                    std::env::temp_dir().join("engram-blobs-test"),
                ),
            )),
            host_pool: std::sync::Arc::new(engram_protocol::grpc_pool::GrpcHostPool::new()),
            materialize_dir: None,
            clock: Arc::new(engram_core::traits::SystemClock::new()),
            entropy: Arc::new(engram_core::traits::OsEntropy),
        };
        let cfg = CoordinatorConfig {
            local_path: local.path().to_path_buf(),
            ..CoordinatorConfig::default()
        };
        let state = Arc::new(AppState::new_with_registry(cfg, services, host_registry));
        (state, meta, local)
    }

    fn session_with_status(
        id: engram_core::SessionId,
        sandbox: SandboxId,
        status: SessionState,
    ) -> Session {
        Session {
            id,
            status,
            host_id: None,
            sandbox_id: Some(sandbox),
            image: "test/repo:evict".into(),
            mode: SessionMode::Agent,
            created_at: chrono::Utc::now(),
            last_active_at: chrono::Utc::now(),
            last_event_at: None,
            park_rung: 0,
            parked_at: None,
            suggested_title: None,
            labels: Default::default(),
        }
    }

    /// ADR 0092 hardening: a terminal session whose `sandbox_id` column
    /// still carries the binding must answer `owned=false`. Before this,
    /// a create that failed after the VM spawned (session flipped Failed,
    /// binding never cleared) kept its orphan alive forever: the host's
    /// teardown reconciler asked here, got `owned=true`, and never
    /// counted an orphan strike.
    #[tokio::test]
    async fn sandbox_ownership_denies_terminal_sessions() {
        let sid = engram_core::SessionId::new();
        let sandbox = SandboxId::new();
        for (status, want) in [
            (SessionState::Active, true),
            (SessionState::Idle, true),
            (SessionState::Failed, false),
            (SessionState::Completed, false),
            (SessionState::Dead, false),
        ] {
            let (state, _meta, _tmp) =
                build_state_for_session(session_with_status(sid, sandbox, status));
            let Json(resp) = sandbox_ownership(
                State(state),
                Path((engram_core::HostId::new(), sid, sandbox)),
            )
            .await
            .expect("handler");
            assert_eq!(resp.owned, want, "status {status:?}: expected owned={want}");
        }
    }

    /// Issue #215: a heartbeat that OMITS `running_sandboxes_known`
    /// (pre-fix host-agent mid-roll) must deserialize to `true` so the
    /// coord keeps reconciling against its list — same behaviour as
    /// before the fix. A heartbeat that explicitly sends `false`
    /// (post-fix host that hit a `backend.list()` error) parses as
    /// `false` so the handler skips reconcile for that tick.
    #[test]
    fn running_sandboxes_known_defaults_true_but_honors_false() {
        // Omitted → true (interop with pre-fix host-agents).
        let omitted: HeartbeatRequest = serde_json::from_value(serde_json::json!({
            "capacity": { "total_mib": 1024, "used_mib": 0, "running_sandboxes": 0 },
            "running_sandboxes": [],
        }))
        .expect("deserialize heartbeat without the flag");
        assert!(
            omitted.running_sandboxes_known,
            "a heartbeat omitting the flag must be treated as carrying a valid list"
        );

        // Explicit false → false (host's list() errored this tick).
        let errored: HeartbeatRequest = serde_json::from_value(serde_json::json!({
            "capacity": { "total_mib": 1024, "used_mib": 0, "running_sandboxes": 0 },
            "running_sandboxes": [],
            "running_sandboxes_known": false,
        }))
        .expect("deserialize heartbeat with the flag");
        assert!(
            !errored.running_sandboxes_known,
            "an explicit false must be honored so the coord skips reconcile this tick"
        );
    }

    /// ADR 0068 / issue #531 regression (PR #564): a heartbeat whose
    /// `touch_host_heartbeat` persist fails must 5xx AND must never
    /// reach `reconcile_host` for this tick — "Postgres is the
    /// authority" means reconcile can only act on a heartbeat that
    /// actually landed. Proves the EARLY RETURN, not just "no flip
    /// happened" — this fixture's `apply_missing_sandbox_strikes` never
    /// flips regardless (the trait's no-op default), so a weaker
    /// "assert no flip" test would pass even if the persist/reconcile
    /// order were swapped back. `reconcile_probe_calls` counts entry
    /// into `list_resident_sandbox_assignments_on_host` — the call
    /// `Reconciler::reconcile_with_deps` makes on every tick it
    /// actually runs — so it distinguishes "reconcile ran and found
    /// nothing" from "reconcile never ran".
    #[tokio::test]
    async fn heartbeat_persist_failure_skips_reconcile_this_tick() {
        let host_id = HostId::new();
        let sandbox_id = SandboxId::new();
        let session_id = engram_core::SessionId::new();
        let mut session = session_with_status(session_id, sandbox_id, SessionState::Active);
        session.host_id = Some(host_id);
        let (state, meta, _local) = build_state_for_session(session);

        let hb_json = serde_json::json!({
            "capacity": { "total_mib": 1024, "used_mib": 0, "running_sandboxes": 1 },
            "running_sandboxes": [sandbox_id],
        });

        // Tick 1: force the persist to fail.
        *meta.fail_next_heartbeat_persist.lock() = true;
        let hb: HeartbeatRequest =
            serde_json::from_value(hb_json.clone()).expect("deserialize heartbeat");
        let result = heartbeat(State(state.clone()), Path(host_id), Json(hb)).await;
        assert!(
            result.is_err(),
            "a heartbeat whose persist fails must 5xx, not silently ack"
        );
        assert_eq!(
            *meta.reconcile_probe_calls.lock(),
            0,
            "reconcile must not run this tick — the persist never landed"
        );

        // Tick 2: persist succeeds, so reconcile DOES run — proves the
        // zero count above is specifically caused by the persist
        // failure, not some other reason this fixture never reconciles.
        let hb2: HeartbeatRequest = serde_json::from_value(hb_json).expect("deserialize heartbeat");
        let result2 = heartbeat(State(state.clone()), Path(host_id), Json(hb2)).await;
        assert!(
            result2.is_ok(),
            "a heartbeat with a healthy persist must succeed: {:?}",
            result2.err()
        );
        // ADR 0073: the disagreement-alarm liveness check (added by the
        // binding-epoch work) ALSO probes `list_active_sandbox_assignments_
        // on_host` after a successful persist, so the exact count is ≥1 (not
        // exactly 1 as on pre-binding-epoch main). The load-bearing assertion
        // is the 0-vs-nonzero split: tick 1 (persist failed) probed 0, tick 2
        // (persist succeeded) probed at least once — proving the early return.
        assert!(
            *meta.reconcile_probe_calls.lock() >= 1,
            "reconcile must run once the persist succeeds"
        );
    }

    #[tokio::test]
    async fn heartbeat_refused_host_returns_gone_without_reconcile() {
        for status in [HostStatus::Dead, HostStatus::Retired] {
            let host_id = HostId::new();
            let sandbox_id = SandboxId::new();
            let mut session = session_with_status(
                engram_core::SessionId::new(),
                sandbox_id,
                SessionState::Active,
            );
            session.host_id = Some(host_id);
            let (state, meta, _local) = build_state_for_session(session);
            meta.add_ready_host(host_id);
            meta.hosts.lock()[0].status = status;
            let hb = serde_json::from_value(serde_json::json!({
                "capacity": { "total_mib": 1024, "used_mib": 0, "running_sandboxes": 0 },
                "running_sandboxes": [],
            }))
            .unwrap();
            let result = heartbeat(State(state), Path(host_id), Json(hb)).await;
            assert!(matches!(result, Err(ApiError::Gone(_))));
            assert_eq!(*meta.reconcile_probe_calls.lock(), 0);
            assert_eq!(meta.hosts.lock()[0].status, status);
        }
    }

    /// ADR 0084 §A: the terminal-report ack rule. The two failure modes
    /// this pins: (a) a superseded-epoch terminal MUST ack, or the old
    /// host re-advertises its fenced-off record every heartbeat forever;
    /// (b) a PG lookup error must NEVER ack, or a blip deletes the only
    /// durable copy of a finished capture before it landed.
    #[test]
    fn capture_terminal_ack_rule() {
        use engram_core::error::MetaError;
        use engram_core::types::capture_job::{CaptureJobRow, CaptureJobStage};

        fn row(epoch: i64, stage: CaptureJobStage) -> CaptureJobRow {
            let now = chrono::Utc::now();
            CaptureJobRow {
                id: engram_core::types::CaptureJobId::new(),
                enable_job_id: uuid::Uuid::new_v4(),
                image_uri: "reg.test/img:tag".into(),
                manifest_digest: "0".repeat(64),
                disk_manifest: "manifest".into(),
                image_config: Default::default(),
                oci_defaults: Default::default(),
                host_id: Some(HostId::new()),
                mem_budget_mib: 2_048,
                cpu_budget_vcpus: 2,
                waiting_since: None,
                epoch,
                stage,
                stage_started_at: now,
                stage_progress: None,
                last_progress_at: now,
                attempts: 1,
                retryable: None,
                error: None,
                error_stage: None,
                fc_snapshot_version: None,
                result_json: None,
                created_at: now,
                updated_at: now,
            }
        }

        // Applied: always ack, whatever the lookup said.
        assert!(should_ack_capture_terminal(
            true,
            &Err(MetaError::Migration("pg down".into())),
            1
        ));
        // Lookup error, not applied: never ack (retry next heartbeat).
        assert!(!should_ack_capture_terminal(
            false,
            &Err(MetaError::Migration("pg down".into())),
            1
        ));
        // Row gone: the report can never land — ack.
        assert!(should_ack_capture_terminal(false, &Ok(None), 1));
        // Superseded epoch (reassigned away): ack, even though the live
        // row is non-terminal — the immortal-re-advertise regression.
        assert!(should_ack_capture_terminal(
            false,
            &Ok(Some(row(2, CaptureJobStage::Booting))),
            1
        ));
        // Same epoch, already terminal: idempotent re-advertise — ack.
        assert!(should_ack_capture_terminal(
            false,
            &Ok(Some(row(1, CaptureJobStage::Failed))),
            1
        ));
        // Same epoch, NON-terminal, not applied (transient write failure):
        // don't ack — the report is still landable.
        assert!(!should_ack_capture_terminal(
            false,
            &Ok(Some(row(1, CaptureJobStage::Warming))),
            1
        ));
        // A row somehow BEHIND the report's epoch (shouldn't happen —
        // epochs only move forward): not ours to discard.
        assert!(!should_ack_capture_terminal(
            false,
            &Ok(Some(row(1, CaptureJobStage::Booting))),
            2
        ));
    }

    /// ADR 0095: `attach_warm_peers` seed-selection matrix.
    mod warm_peers {
        use super::*;
        use chrono::Utc;
        use engram_core::types::host::{
            HostCapacity, HostMetadata, HostRecord, HostStatus, HostUtilization,
        };
        use engram_core::HostId;
        use engram_protocol::heartbeat::ManifestDigest;

        fn hid(id: u128) -> HostId {
            HostId(uuid::Uuid::from_u128(id))
        }

        fn host(id: u128, ready: &[&str]) -> HostRecord {
            HostRecord {
                id: hid(id),
                hostname: format!("h{id}"),
                cloud_metadata: HostMetadata::default(),
                capacity: HostCapacity {
                    total_gb: 0,
                    used_gb: 0,
                    total_mib: 0,
                    used_mib: 0,
                    running_sandboxes: 0,
                },
                utilization: HostUtilization::default(),
                status: HostStatus::Ready,
                last_heartbeat_at: Utc::now(),
                host_addr: Some(format!("http://10.0.0.{id}:9101")),
                ready_images: ready.iter().map(|s| s.to_string()).collect(),
                current_bundles: Vec::new(),
                sandbox_bundles: Vec::new(),
                cordoned: false,
                cordon_owner: None,
                cordon_reason: None,
                retire_requested_at: None,
                retired_at: None,
                total_vcpus: 0,
                wire_version: 0, // 0 = not-yet-reported, tolerated
                stages_images: true,
                capabilities: Default::default(),
                lease_expires_at: None,
                lease_state: Default::default(),
                lease_epoch: 0,
            }
        }

        fn image_ref(digest: &str) -> EnabledImageRef {
            EnabledImageRef {
                image_uri: "localhost/x:1".into(),
                manifest_digest: ManifestDigest::new(digest.to_string()),
                base_snapshot_id: engram_core::SnapshotId::new(),
                base_snapshot_disk_manifest: engram_core::types::manifest::ManifestRef {
                    manifest_id: uuid::Uuid::nil(),
                    version: 1,
                },
                base_snapshot_memory_manifest: None,
                warm_peers: Vec::new(),
            }
        }

        const D: &str = "sha256:aaa";

        #[test]
        fn seeds_ready_holders_excluding_recipient_capped_at_two() {
            let hosts = vec![
                host(1, &[D]),
                host(2, &[D]),
                host(3, &[D]),
                host(4, &["sha256:other"]),
            ];
            let mut refs = vec![image_ref(D)];
            attach_warm_peers(&mut refs, &hosts, hid(1), Utc::now());
            let peers = &refs[0].warm_peers;
            assert_eq!(peers.len(), 2, "capped at {WARM_PEER_SEEDS}");
            assert!(
                peers.iter().all(|p| p.host_id != hid(1)),
                "recipient must never seed itself"
            );
            assert!(
                peers.iter().all(|p| p.host_id != hid(4)),
                "a host without the digest must not seed it"
            );
        }

        #[test]
        fn cordoned_host_still_seeds_but_dead_and_skewed_do_not() {
            let mut cordoned = host(2, &[D]);
            cordoned.cordoned = true; // mid-drain: warmest seed there is
            let mut dead = host(3, &[D]);
            dead.last_heartbeat_at = Utc::now() - chrono::Duration::hours(1);
            let mut skewed = host(4, &[D]);
            skewed.wire_version = engram_protocol::WIRE_VERSION - 1;
            let mut addrless = host(5, &[D]);
            addrless.host_addr = None;
            let hosts = vec![cordoned, dead, skewed, addrless];
            let mut refs = vec![image_ref(D)];
            attach_warm_peers(&mut refs, &hosts, hid(1), Utc::now());
            let peers = &refs[0].warm_peers;
            assert_eq!(
                peers.iter().map(|p| p.host_id).collect::<Vec<_>>(),
                vec![hid(2)],
                "cordoned seeds; dead / wire-skewed / addr-less never do"
            );
        }

        #[test]
        fn no_candidates_means_empty_hints_never_self() {
            let hosts = vec![host(1, &[D])]; // only the recipient itself
            let mut refs = vec![image_ref(D)];
            attach_warm_peers(&mut refs, &hosts, hid(1), Utc::now());
            assert!(refs[0].warm_peers.is_empty());
        }

        #[test]
        fn rotation_spreads_recipients_across_seeds() {
            let hosts: Vec<HostRecord> = (2..=5).map(|i| host(i, &[D])).collect();
            // Different recipients should not all camp on the same
            // first seed. With 4 candidates and a hash rotation, at
            // least two distinct primaries must appear across a set of
            // recipients (deterministic given fixed UUIDs).
            let primaries: std::collections::HashSet<_> = (10u128..30)
                .map(|r| {
                    let mut refs = vec![image_ref(D)];
                    attach_warm_peers(&mut refs, &hosts, hid(r), Utc::now());
                    refs[0].warm_peers[0].host_id
                })
                .collect();
            assert!(
                primaries.len() >= 2,
                "hash rotation must spread primaries, got {primaries:?}"
            );
        }
    }
}
