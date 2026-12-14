//! `SimMetadataStore` — an in-memory `MetadataStore` faithful to
//! `PostgresStore`'s observable semantics (ADR 0098 D4).
//!
//! # The fidelity contract
//!
//! Each `MetadataStore` method corresponds to one SQL statement or one
//! transaction in `PostgresStore` — the trait was designed so no app
//! logic sits between round trips of a single method. Every method here
//! therefore takes ONE `parking_lot::Mutex<SimDb>` lock, mutates
//! synchronously, and unlocks — never holding the lock across an await
//! (there are none). That reproduces PG's per-statement/per-transaction
//! atomicity exactly; the nondeterminism PG exhibits (which replica's
//! `FOR UPDATE SKIP LOCKED` claim wins, `ON CONFLICT` race winners) is
//! reproduced by the *scheduler's interleaving of method calls*, not
//! modeled inside the store.
//!
//! All collections are `BTreeMap`/`BTreeSet` — deterministic iteration
//! is load-bearing; never add a HashMap. `serial` mimics BIGSERIAL for
//! ordering tie-breaks.
//!
//! Methods NOT implemented panic loudly (see `sim_unimplemented!`)
//! instead of inheriting the trait's no-op defaults, so a newly-driven
//! code path fails at the call site rather than silently observing an
//! empty default.
//!
//! **Process rule:** any PR adding a `MetadataStore` method or changing
//! `PostgresStore` SQL semantics must extend `tests/` (the conformance
//! suite, which runs each scenario against BOTH stores) in the same PR.
//!
//! Note on `InMemoryOpLog` (engram-core): deliberately NOT reused here.
//! It carries its own mutex; `op_enqueue_and_claim` must bump
//! `sessions.current_epoch` and mutate the op row in ONE atomic unit
//! (one PG transaction), and composing two locks would open an
//! interleaving window between them that PG does not have.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use chrono::{DateTime, Utc};
use engram_core::traits::{Clock, Entropy};
use engram_core::MetaError;
use parking_lot::Mutex;

mod managed_operator;
mod mcp_policy;
mod store_impl;

/// A would-be `pg_notify` recorded instead of fired. The D5 scheduler
/// drains these and decides delivery (or dropping) explicitly; the
/// polling drivers must converge without them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SimNotify {
    pub channel: &'static str,
    pub payload: String,
}

pub struct SimMetadataStore {
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) entropy: Arc<dyn Entropy>,
    pub(crate) db: Mutex<SimDb>,
    /// Fault hook: while set, every method returns the retryable
    /// `MetaError::Db` shape the drivers already classify (a simulated
    /// PG outage window).
    outage: AtomicBool,
    notifications: Mutex<VecDeque<SimNotify>>,
}

impl std::fmt::Debug for SimMetadataStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SimMetadataStore").finish_non_exhaustive()
    }
}

impl SimMetadataStore {
    pub fn new(clock: Arc<dyn Clock>, entropy: Arc<dyn Entropy>) -> Arc<Self> {
        Arc::new(Self {
            clock,
            entropy,
            db: Mutex::new(SimDb::default()),
            outage: AtomicBool::new(false),
            notifications: Mutex::new(VecDeque::new()),
        })
    }

    /// Simulated PG outage window: while set, every trait method fails
    /// with a retryable `MetaError::Db`.
    pub fn set_outage(&self, on: bool) {
        self.outage.store(on, Ordering::SeqCst);
    }

    /// Direct read access for invariant checkers (D5+). Callers must be
    /// synchronous and must not re-enter the store while holding this.
    pub fn with_db<R>(&self, f: impl FnOnce(&SimDb) -> R) -> R {
        f(&self.db.lock())
    }

    /// Direct MUTABLE access — for tests that inject corruption to prove
    /// an oracle is non-vacuous (e.g. drop a live session row and assert
    /// the model auditor fires). Not used by production drivers.
    pub fn with_db_mut<R>(&self, f: impl FnOnce(&mut SimDb) -> R) -> R {
        f(&mut self.db.lock())
    }

    pub(crate) fn gate(&self) -> Result<(), MetaError> {
        if self.outage.load(Ordering::SeqCst) {
            return Err(MetaError::Db("sim: pg outage window".into()));
        }
        Ok(())
    }

    pub(crate) fn notify(&self, channel: &'static str, payload: impl Into<String>) {
        self.notifications.lock().push_back(SimNotify {
            channel,
            payload: payload.into(),
        });
    }

    pub(crate) fn now(&self) -> DateTime<Utc> {
        self.clock.now_utc()
    }
}

// ---------------------------------------------------------------------------
// The database.
// ---------------------------------------------------------------------------

use engram_core::types::capture_job::CaptureJobRow;
use engram_core::types::event::{ArtifactRow, PersistedEvent};
use engram_core::types::host::HostRecord;
use engram_core::types::outbox::OutboxRow;
use engram_core::types::registry::EnableJob;
use engram_core::types::registry::{EnabledImage, RegistryCredential, SessionSecrets};
use engram_core::types::session::{QueueOrigin, Session};
use engram_core::types::session_op::{OpKind, OpState};
use engram_core::types::snapshot::SnapshotRecord;
use engram_core::{HostId, SessionId, SnapshotId};

/// `sessions` row: the domain `Session` plus the columns PostgresStore
/// keeps that the domain type doesn't carry.
#[derive(Clone, Debug)]
pub struct SessRow {
    pub mcp_write_policy: Option<engram_core::types::mcp_policy::StoredWritePolicy>,
    pub mcp_policy_parent_id: Option<SessionId>,
    pub session: Session,
    pub mem_budget_mib: i64,
    pub cpu_budget_vcpus: i32,
    pub queue_origin: Option<QueueOrigin>,
    pub queued_at: Option<DateTime<Utc>>,
    pub missing_strikes: i32,
    pub current_epoch: i64,
    pub binding_epoch: i64,
    pub attached_binding_epoch: i64,
    pub next_event_idx: i64,
    pub recovery_epoch: i64,
    pub shell_pinned_until: Option<DateTime<Utc>>,
    pub durable_head: Option<SnapshotId>,
    pub evict_attempts: i32,
    pub updated_at: DateTime<Utc>,
}

/// `session_ops` row: the domain `SessionOp` fields plus the DB-only
/// lease bookkeeping (`claimed_at`, `heartbeat_at`).
#[derive(Clone, Debug)]
pub struct OpRow {
    pub id: i64,
    pub session_id: SessionId,
    pub kind: OpKind,
    pub payload: serde_json::Value,
    pub state: OpState,
    pub step: Option<String>,
    pub epoch: Option<i64>,
    pub attempts: i32,
    pub not_before: Option<DateTime<Utc>>,
    pub idempotency_key: Option<String>,
    pub claimed_by: Option<String>,
    pub claimed_at: Option<DateTime<Utc>>,
    pub heartbeat_at: Option<DateTime<Utc>>,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// Mirrors the `chunk_gc_sweep_state` singleton (migration 0119).
#[derive(Debug, Clone, Default)]
pub struct ChunkGcSweepState {
    pub next_shard: u32,
    pub claimed_by: Option<String>,
    pub claimed_at: Option<DateTime<Utc>>,
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug)]
pub struct GcCandidate {
    pub first_seen_at: DateTime<Utc>,
    pub last_seen_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct EnableJobRow {
    pub job: EnableJob,
    pub claimed_by: Option<String>,
    pub claimed_at: Option<DateTime<Utc>>,
}

#[derive(Default)]
pub struct SimDb {
    pub serial: u64,
    pub teleports: std::collections::BTreeMap<
        engram_core::TeleportId,
        engram_core::types::teleport::TeleportRow,
    >,
    pub sessions: std::collections::BTreeMap<SessionId, SessRow>,
    pub hosts: std::collections::BTreeMap<HostId, HostRecord>,
    pub snapshots: std::collections::BTreeMap<SnapshotId, SnapshotRecord>,
    pub session_events: std::collections::BTreeMap<SessionId, Vec<PersistedEvent>>,
    pub artifacts: std::collections::BTreeMap<(SessionId, uuid::Uuid), ArtifactRow>,
    pub registry_credentials: std::collections::BTreeMap<String, RegistryCredential>,
    /// `image_uri -> (image, soft_deleted_at)`.
    pub enabled_images: std::collections::BTreeMap<String, (EnabledImage, Option<DateTime<Utc>>)>,
    pub enable_jobs: std::collections::BTreeMap<uuid::Uuid, EnableJobRow>,
    pub capture_jobs: std::collections::BTreeMap<engram_core::CaptureJobId, CaptureJobRow>,
    pub session_secrets: std::collections::BTreeMap<SessionId, SessionSecrets>,
    /// PG: `session_credential_values`, PK `session_id`, ON DELETE CASCADE. No
    /// entry for a terminal session (see [`SimDb::log_transition`]).
    pub session_credential_values: std::collections::BTreeMap<SessionId, SessionSecrets>,
    pub org_secret_purposes: std::collections::BTreeMap<
        String,
        Option<engram_core::types::org_secret::McpSecretReservation>,
    >,
    pub org_secrets: std::collections::BTreeMap<
        String,
        (
            engram_core::types::org_secret::SealedOrgSecret,
            engram_core::types::org_secret::OrgSecret,
        ),
    >,
    /// ADR 0106: sealed payloads keyed by opaque subject + provider.
    pub oauth_credentials: std::collections::BTreeMap<
        engram_core::types::oauth::OAuthCredentialKey,
        engram_core::types::oauth::SealedOAuthCredential,
    >,
    /// Advisory refresh claims (PG: `oauth_credentials.refresh_claim_until`).
    /// Kept beside the rows because the claim is store-internal scheduling
    /// state, not part of the domain credential type.
    pub oauth_refresh_claims:
        std::collections::BTreeMap<engram_core::types::oauth::OAuthCredentialKey, DateTime<Utc>>,
    pub mcp_refresh_claims: std::collections::BTreeMap<
        engram_core::types::oauth::OAuthCredentialKey,
        engram_core::types::mcp::McpRefreshClaim,
    >,
    pub mcp_oauth_admission:
        std::collections::BTreeMap<uuid::Uuid, engram_core::types::mcp::McpOAuthAdmission>,
    pub mcp_flow_states:
        std::collections::BTreeMap<uuid::Uuid, engram_core::types::mcp::McpSealedState>,
    pub oauth_flows: std::collections::BTreeMap<uuid::Uuid, engram_core::types::oauth::OAuthFlow>,
    pub session_oauth_bindings:
        std::collections::BTreeMap<SessionId, engram_core::types::oauth::SessionOAuthBinding>,

    pub session_ops: std::collections::BTreeMap<i64, OpRow>,
    pub outbox: std::collections::BTreeMap<String, OutboxRow>,
    pub bundle_gc: std::collections::BTreeMap<String, GcCandidate>,
    pub snapshot_blob_gc: std::collections::BTreeMap<SnapshotId, GcCandidate>,
    pub chunk_gc: std::collections::BTreeMap<Vec<u8>, GcCandidate>,
    /// Migration 0119's singleton sweep row: the shard cursor plus the
    /// single-writer lease `(claimed_by, claimed_at)`.
    pub chunk_gc_sweep: ChunkGcSweepState,
    pub chunk_generation: u64,
    /// `dead_host_inflight`: host -> (claimed_by, claimed_at).
    pub dead_host_inflight: std::collections::BTreeMap<HostId, (String, DateTime<Utc>)>,
    /// ADR 0116 A-D5 `sandbox_tombstones`: (host, sandbox) ->
    /// (session_id, created_at). Exactly the migration-0116 PK shape.
    pub sandbox_tombstones: std::collections::BTreeMap<
        (HostId, engram_core::SandboxId),
        (Option<SessionId>, DateTime<Utc>),
    >,
    /// ADR 0116 A5 `sandbox_unbound_sightings`: (host, sandbox) ->
    /// first_seen_at. The lost-destroy debounce.
    pub sandbox_unbound_sightings:
        std::collections::BTreeMap<(HostId, engram_core::SandboxId), DateTime<Utc>>,
    pub session_harnesses: std::collections::BTreeMap<SessionId, String>,
    pub runtime_specs:
        std::collections::BTreeMap<SessionId, engram_core::types::runtime_spec::RuntimeSpec>,
    pub session_capabilities:
        std::collections::BTreeMap<SessionId, Vec<engram_core::types::capability::Capability>>,
    pub managed_captures: std::collections::BTreeMap<
        SnapshotId,
        (
            engram_core::types::managed_boot::ManagedCaptureRequest,
            Option<engram_core::types::managed_boot::ManagedCaptureAuthority>,
        ),
    >,
    pub managed_boots:
        std::collections::BTreeMap<SessionId, engram_core::types::managed_boot::ManagedBootRecord>,
    /// Actual published gate state; only explicit test fixtures seed this before a publisher exists.
    pub managed_operator_gate: Option<(u64, String, bool)>,
    pub operator_publication: engram_core::types::managed_operator::OperatorPublication,
    pub operator_readiness: std::collections::BTreeMap<
        (u64, SessionId),
        (
            engram_core::types::managed_operator::OperatorParticipant,
            Option<engram_core::types::managed_operator::OperatorReadiness>,
        ),
    >,
    pub managed_interrupted_floors: std::collections::BTreeMap<SessionId, i64>,
    pub managed_interrupted: std::collections::BTreeSet<(SessionId, u64)>,
    pub managed_boot_selections: std::collections::BTreeMap<
        SessionId,
        engram_core::types::managed_bridge::ManagedBootSelection,
    >,
    pub managed_boot_intents:
        std::collections::BTreeMap<String, engram_core::types::managed_bridge::ManagedBootIntent>,
    pub managed_creations:
        std::collections::BTreeMap<SessionId, engram_core::types::managed_create::ManagedCreation>,
    pub session_integration_policy: std::collections::BTreeMap<SessionId, String>,
    /// `cold_bases`: content-keyed base snapshots, also pinned against GC.
    pub cold_bases:
        std::collections::BTreeMap<String, engram_core::types::capture_job::ColdBaseRow>,
    /// Every session-status flip this store performed, in order — the
    /// D6 transition-legality oracle's input (defense-in-depth over the
    /// FSM checks in the write paths, and it catches direct-write bugs
    /// in SimMeta itself). `exempt` marks the documented
    /// mark_host_dead_if_lease_expired bulk flip, which is broader
    /// than the FSM table (ADR 0099 H6 finding, design call pending).
    pub transition_log: Vec<TransitionLogEntry>,
}

#[derive(Clone, Debug)]
pub struct TransitionLogEntry {
    pub session: SessionId,
    pub from: engram_core::types::session::SessionState,
    pub to: engram_core::types::session::SessionState,
    pub exempt: bool,
}

impl SimDb {
    pub(crate) fn next_serial(&mut self) -> u64 {
        self.serial += 1;
        self.serial
    }

    /// Record a session status write. A terminal status drops the session's
    /// sealed credential values under the same lock, as PG's
    /// `session_status_written` does in the same transaction.
    pub(crate) fn log_transition(&mut self, entry: TransitionLogEntry) {
        self.status_written(
            entry.session,
            entry.to,
            self.sessions[&entry.session].session.last_active_at,
        );
        self.transition_log.push(entry);
    }

    /// The status-write rule for a path that writes no transition log entry.
    pub(crate) fn status_written(
        &mut self,
        session: SessionId,
        to: engram_core::types::session::SessionState,
        now: chrono::DateTime<chrono::Utc>,
    ) {
        let row = &mut self
            .sessions
            .get_mut(&session)
            .expect("status written to existing session")
            .session;
        if to == engram_core::types::SessionState::Active {
            row.first_active_at.get_or_insert(now);
        }
        if to.is_terminal() {
            row.terminated_at.get_or_insert(now);
            self.session_credential_values.remove(&session);
        }
    }
}
