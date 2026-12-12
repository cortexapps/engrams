use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;

use super::ids::{HostId, SandboxId, SessionId};

/// ADR 0015 M2: explicit session lifecycle state machine.
///
/// Each variant has a published meaning; transitions are validated
/// against [`SessionState::can_transition_to`] / [`try_transition_to`]
/// so illegal moves surface as runtime errors instead of silently
/// corrupting the row. The legality table is the single source of
/// truth — call sites do not encode their own preconditions.
///
/// Persistence: the column is `TEXT`; the wire form is the
/// snake_case spelling of each variant. (`Pending` is persisted since
/// ADR 0046 — a sandbox-less `pending` row is the placement
/// reservation — and is also the `from` of the first `StatusChanged`
/// event a freshly-created session emits.)
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    /// Request accepted; a host has been reserved (ADR 0046 — a
    /// sandbox-less `pending` row IS the reservation) but the sandbox
    /// isn't bound yet. Also the `from` side of the first
    /// `StatusChanged` event a freshly-created session emits.
    Pending,
    /// ADR 0048: accepted but no host had capacity, so instead of a 503
    /// the session waits in a FIFO queue (`host_id` NULL, `queued_at`
    /// set). The queue scanner re-attempts placement each tick and
    /// either drives it forward (`Queued → Pending` for a create,
    /// `Queued → Idle` to resume) or fails it on timeout
    /// (`Queued → Failed`). Holds no host memory reservation.
    Queued,
    /// Sandbox is bound to a host (`host_id` + `sandbox_id` populated)
    /// but nothing further is proven. `start_agent` has not yet run;
    /// agentd may not be reachable; harness (if any) has not been
    /// spawned. Calls into `/exec`, `/shell`, `/prompt` against a
    /// `Created` session return 409.
    Created,
    /// Harness is running (or `harness=none` and agentd is ready). The
    /// only state in which `/exec`, `/shell`, `/prompt` proceed
    /// without a state-mismatch error.
    Active,
    /// ADR 0091: the coordinator believes a sandbox exists on a live,
    /// heartbeating host, but the GUEST is not responding on the
    /// control plane (the host's periodic-checkpoint driver hit N
    /// consecutive socket-level failures against the FC API socket).
    /// Distinct from `HostLost` (the whole host vanished): the host is
    /// fine, the VM is dead/wedged. Non-terminal — a prompt/exec
    /// auto-drives the existing checkpoint recovery (relocating if
    /// needed), and a healed probe flips back to `Active`. Pre-ADR, a
    /// dead guest read `active` indefinitely with every exec bouncing.
    Unreachable,
    /// ADR 0101 C: the VM is PAUSED IN PLACE on its host — sandbox and
    /// host stay bound, guest RAM stays resident (rung-2 park, ADR
    /// 0074). Un-park is ~1s (resume the paused VM, no restore). This
    /// used to be spelled `Evicting && park_rung == 2`, which conflated
    /// "intentionally retained, cheap to wake" with "a descent is
    /// underway" — sessions read `evicting` for up to the 8h hard TTL.
    /// Descent (pressure / hard TTL / operator) is an explicit
    /// `Parked → Evicting` nomination keyed by `parked_at`.
    Parked,
    /// Sandbox has been evicted to a snapshot in BlobStorage. Resumes
    /// via `Idle → Created → Active` (the resume path re-runs the
    /// create-shape transitions on the new sandbox). ADR 0101 C: `Idle`
    /// is granted only once the snapshot's closure is verified durable
    /// (the recoverable PG snapshot row, written by the heartbeat
    /// reconcile after HEAD-checking the manifests) — never on the
    /// host-local capture alone.
    ///
    /// Normally unbound (`sandbox_id` cleared by the evict pipeline's
    /// fused flip), with ONE documented exception (#896, ADR 0090
    /// addendum): the evac resumer's budget-exhaustion fallback arrives
    /// here with the UNCONFIRMED source binding retained — ownership is
    /// never released on a guess. The resume verb's stale-binding gate
    /// (`resume_from_idle`) is the sole consumer of that residue.
    Idle,
    /// Heartbeat-loss against the bound host. Non-terminal: the
    /// dead-host detector's second stage moves it to `Idle` when a
    /// recoverable snapshot exists (the next `/resume` recovers it) or
    /// to `Dead` when nothing is recoverable.
    HostLost,
    /// ADR 0123: a durable teleport owns this relocation. The source binding
    /// stays in place until commit atomically installs the destination binding.
    /// The source remains paused until rollback resumes it or release destroys it.
    Evacuating,
    /// ADR 0034: durable idle-eviction intent marker. The candidates
    /// handler (or the PG detection backstop) transitions
    /// `Active → Evicting` and returns immediately; the coord-side
    /// evict op's pipeline (ADR 0079, `run_evict_pipeline`) drives it
    /// to its terminal `Evicting → Idle`. A *pre-pipeline* marker, not
    /// the pipeline's target: the pipeline's internals (op claim, K5
    /// guard, abort-on-failure) are unchanged, and a coord restart
    /// mid-eviction leaves an op row the executor's reclaim sweep (or
    /// the scanner's re-enqueue) picks up. Unlike `Idle`/`Evacuating`, the sandbox is
    /// (usually) still RUNNING — `sandbox_id` stays bound until the
    /// pipeline nulls it, and `/exec`/`/prompt`/`/resume` return a
    /// retryable 409 rather than auto-resuming. After 20 failed
    /// pipeline attempts (~3 min) falls back to `HostLost` (honest:
    /// "coord can't reconcile this runtime"; loop-free — see the ADR
    /// for why Active/Idle/Dead are each wrong).
    Evicting,
    /// Terminal: create failed mid-flight (insert failed,
    /// `start_agent` failed, or scheduling collapsed after row
    /// insertion).
    Failed,
    /// Terminal: user-initiated delete.
    Completed,
    /// Terminal: the session cannot resume. Engram is a one-shot task
    /// runner; `Dead` ends the session. A session reaches `Dead` when
    /// its chunked manifests are unreferenceable (ADR 0007 GC, never
    /// written, chunk store lost them) or when the user explicitly
    /// destroys. Callers either accept the loss or start a fresh
    /// session.
    Dead,
}

impl SessionState {
    /// ADR 0046: states in which the session has a live VM resident on its host
    /// and therefore holds a memory reservation. Excludes `Idle` (sandbox torn
    /// down to a snapshot), `HostLost` (host gone), and the terminal states. The
    /// reservation is held across the *entire* eviction — the snapshot can take
    /// minutes (#147) and the VM is resident the whole time — and released only
    /// at teardown to `Idle`/terminal. A paused VM keeps status `Active`, so it
    /// stays reserved.
    pub fn reserves_host_memory(&self) -> bool {
        matches!(
            self,
            Self::Pending
                | Self::Created
                | Self::Active
                | Self::Unreachable
                | Self::Parked
                | Self::Evacuating
                | Self::Evicting
        )
    }

    /// SQL-literal twin of [`Self::reserves_host_memory`], for the
    /// `status IN (…)` reservation aggregate. Kept in lockstep with the matcher
    /// by `reserving_states_match` (test).
    pub const fn host_memory_reserving_states() -> &'static [&'static str] {
        &[
            "pending",
            "created",
            "active",
            "unreachable",
            "parked",
            "evacuating",
            "evicting",
        ]
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Queued => "queued",
            Self::Created => "created",
            Self::Active => "active",
            Self::Unreachable => "unreachable",
            Self::Parked => "parked",
            Self::Idle => "idle",
            Self::HostLost => "host_lost",
            Self::Evacuating => "evacuating",
            Self::Evicting => "evicting",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Dead => "dead",
        }
    }

    /// Terminal states reject every outgoing transition. Used by the
    /// legality table; exposed so callers can short-circuit cheaply
    /// (e.g. skip enqueuing work for a `Completed` session).
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Failed | Self::Completed | Self::Dead)
    }

    /// SQL-literal twin of [`Self::is_terminal`]. Kept in lockstep with the
    /// matcher by `terminal_states_match` (test).
    pub const fn terminal_states() -> &'static [&'static str] {
        &["failed", "completed", "dead"]
    }

    /// Single source of truth for legal transitions. Per ADR 0015 M2
    /// + ADR 0018 commit 12 (Evacuating) + ADR 0034 (Evicting):
    ///
    /// ```text
    /// Pending     -> Created | Failed | Queued
    /// Queued      -> Pending (placed create) | Idle (resume dequeue
    ///                / resume-origin timeout) | Failed (create timeout
    ///                / cancel)
    /// Created     -> Active | Failed | HostLost
    /// Active      -> Idle | HostLost | Evacuating | Evicting | Failed
    ///              | Completed | Dead
    /// Created     -> Active | Failed | HostLost | Idle (re-plan, ADR 0116)
    /// Idle        -> Created (resume) | Dead | Completed | Queued (resume
    ///                hit no capacity, ADR 0048)
    /// HostLost    -> Created | Idle | Dead | Completed
    /// Evacuating  -> Active (teleport attach or rollback)
    ///              | Created (harness start failed on destination)
    ///              | Idle (scanner exhausted retries; user /resume)
    ///              | Dead (terminal; chunks gone)
    ///              | Completed (user delete mid-evac)
    /// Parked      -> Active (un-park: user returned; resume the paused
    ///                 VM in place, ~1s — ADR 0101 C)
    ///              | Evicting (descent nomination: pressure / hard TTL
    ///                / operator, keyed by parked_at)
    ///              | HostLost (host died while parked — RAM-resident
    ///                state is gone; never Idle)
    ///              | Dead | Completed
    /// Evicting    -> Active (ADR 0074 rung-1 cancel: the user came back
    ///                 before capture began; lease-guarded)
    /// Evicting    -> Parked (rung-2 park: VM paused in place instead of
    ///                 captured — ADR 0101 C makes this a real state
    ///                 instead of a park_rung stamp)
    ///              | Idle (eviction pipeline success — ADR 0101 C: only
    ///                once the recoverable PG snapshot row exists)
    ///              | HostLost (scanner exhausted retries; host died
    ///                mid-eviction via the dead-host sweep)
    ///              | Dead (chunks unreferenceable)
    ///              | Completed (user delete mid-eviction)
    /// Failed      -> (terminal)
    /// Completed   -> (terminal)
    /// Dead        -> (terminal)
    /// ```
    ///
    /// Self-transitions (e.g. `Active → Active`) are illegal: every
    /// state change must be observable by event subscribers, and a
    /// no-op transition is almost certainly a logic bug (concurrent
    /// callers racing on the same UPDATE, double-fired event).
    pub const fn can_transition_to(&self, target: Self) -> bool {
        use SessionState::*;
        // One arm per `from` state — keeps the table readable when
        // adding/removing edges (and stays in sync with the doc-
        // comment block above). Every `from` state covered, including
        // the three terminal arms that always return false.
        match self {
            Pending => matches!(target, Created | Failed | Queued),
            // ADR 0048: a placed create flips Queued → Pending (re-enters
            // the normal boot path); a resume dequeue or a resume-origin
            // timeout goes Queued → Idle; a create-origin timeout / cancel
            // goes Queued → Failed.
            Queued => matches!(target, Pending | Idle | Failed),
            // ADR 0116 B-D3: Created -> Idle is the resume RE-PLAN edge —
            // a deterministic harness-spawn failure (or shortcut
            // exhaustion) confirms the freshly-restored VM'''s teardown
            // and returns the row to Idle UNBOUND, so the next attempt
            // re-materializes from scratch instead of retrying the
            // identical finish (the 2026-08-12 60-retry burn). Guarded
            // by RequireUnbound at the call site.
            Created => matches!(target, Active | Failed | HostLost | Idle),
            Active => matches!(
                target,
                Idle | HostLost | Evacuating | Evicting | Failed | Completed | Dead | Unreachable
            ),
            // ADR 0091: Unreachable reaches everything Active can (the
            // recovery machinery is unchanged) plus back to Active when
            // the guest heals / recovery lands.
            Unreachable => matches!(
                target,
                Active | Idle | HostLost | Evicting | Failed | Completed | Dead
            ),
            // ADR 0077 phase 4 (Revive): Idle -> Active directly — a
            // successful resume binds the sandbox and reattaches the
            // harness, then flips straight to Active in ONE step, with
            // no `Created` limbo (Created stays the start_agent-FAILED
            // resting state, /exec 409). Created remains legal for the
            // create path and for the harness-failed resume arm.
            Idle => matches!(target, Active | Created | Dead | Completed | Queued),
            HostLost => matches!(target, Created | Idle | Dead | Completed),
            // ADR 0123 B8: attach and rollback return to Active.
            Evacuating => matches!(target, Active | Created | Idle | Dead | Completed),
            // ADR 0074 rung 1: `Active` is the cancel edge — a returning
            // user's prompt un-nominates an eviction whose capture has
            // not begun (lease-guarded CAS; see
            // api::snapshot::try_cancel_nominated_eviction). The ONLY
            // new FSM edge in the 2026-07 overhaul.
            Evicting => matches!(target, Active | Parked | Idle | HostLost | Dead | Completed),
            // ADR 0101 C: a parked VM either wakes in place (Active),
            // descends (Evicting), or is lost with its host (HostLost —
            // its RAM-resident state died with the host, so Idle would
            // lie about recoverability of the un-captured tail).
            Parked => matches!(target, Active | Evicting | HostLost | Dead | Completed),
            Failed | Completed | Dead => false,
        }
    }

    /// The FSM-legal terminal a forced termination (operator delete, drain,
    /// give-up) should drive this state to: `Completed` for states that
    /// actually ran, `Failed` for the early states that never became
    /// usable, `None` if already terminal (nothing to do). Single source of
    /// truth for "what terminal does terminating this session mean" — kept
    /// beside [`Self::can_transition_to`] so it can't drift from the table
    /// above (and debug-asserted to be a legal edge).
    pub fn terminal_target(&self) -> Option<Self> {
        use SessionState::*;
        let target = match self {
            Active | Unreachable | Parked | Idle | HostLost | Evacuating | Evicting => Completed,
            // Queued never ran → Failed, alongside the other never-usable
            // early states.
            Pending | Queued | Created => Failed,
            Failed | Completed | Dead => return None,
        };
        // ADR 0099 H6: cold path (forced-termination routing), so pay for
        // the always-on `invariant!` — it upgrades the prior debug-assert
        // to `#[track_caller]` provenance and fires in prod too, where a
        // `terminal_target` that names an illegal edge would silently
        // drive a session off the FSM.
        crate::invariant!(
            self.can_transition_to(target),
            "terminal_target({self:?}) = {target:?} must be a legal transition",
        );
        Some(target)
    }

    /// Consume `self` and produce the next state if the transition is
    /// legal. Used by [`MetadataStore::transition_session`] (engram-
    /// postgres) to gate every `UPDATE sessions SET status = ...` —
    /// every persistence-layer write to `sessions.status` flows
    /// through this check.
    pub fn try_transition_to(self, target: Self) -> Result<Self, IllegalTransition> {
        if self.can_transition_to(target) {
            Ok(target)
        } else {
            Err(IllegalTransition {
                from: self,
                to: target,
            })
        }
    }
}

/// Error returned by [`SessionState::try_transition_to`] when the
/// requested move is not in the legality table. Carries both sides so
/// the error surfaces in logs and HTTP bodies without the caller
/// having to reconstruct context.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct IllegalTransition {
    pub from: SessionState,
    pub to: SessionState,
}

impl fmt::Display for IllegalTransition {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "illegal session state transition: {} -> {}",
            self.from.as_str(),
            self.to.as_str()
        )
    }
}

impl std::error::Error for IllegalTransition {}

/// What a session state transition does to the row's `sandbox_id`
/// binding — an explicit, mandatory part of every transition (#896,
/// ADR 0090 addendum). The binding used to be managed BESIDE the state
/// machine (separate `detach_sandbox` flags and blind assign calls),
/// which let one caller change a state's binding expectations while
/// another silently relied on the old ones — the #896 dead-end row.
///
/// Store-level enforcement is by-state
/// ([`SessionState::binding_disposition_legal`]); the per-SITE
/// discipline (e.g. `Retain` into `Idle` is authorized ONLY for the
/// evac-exhaustion residue) is held by the binding-writer inventory
/// test and the ADR 0090 addendum — a store cannot know its caller.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BindingDisposition {
    /// Clear `sandbox_id` in the same atomic write as the flip
    /// (`host_id` untouched — resume affinity survives). Idempotent on
    /// an unbound row. The caller destroyed/abandoned the VM or is
    /// flipping to a state that must not own one.
    Detach,
    /// Leave the binding exactly as-is. Legal only into states that may
    /// own a sandbox; arriving bound at Pending/Queued/terminals with
    /// `Retain` is a Conflict.
    Retain,
    /// The caller believes an ownership gate already released the
    /// binding; arriving bound is a Conflict. Turns gate-ordering bugs
    /// into loud failures instead of silent blind-releases (the ADR
    /// 0090 anti-pattern) or accidental retention.
    RequireUnbound,
}

impl SessionState {
    /// Store-level legality of `disposition` when arriving at `self`
    /// (the TARGET state) on a row whose binding is currently
    /// `arriving_bound`. Checked by both stores inside the same
    /// transaction/lock as the state-pair legality; a violation is a
    /// `Conflict`, never a silent write.
    pub const fn binding_disposition_legal(
        self,
        arriving_bound: bool,
        disposition: BindingDisposition,
    ) -> bool {
        if !arriving_bound {
            // Nothing to dispose of: Detach is an idempotent no-op,
            // Retain retains nothing, RequireUnbound holds.
            return true;
        }
        match disposition {
            BindingDisposition::Detach => true,
            BindingDisposition::RequireUnbound => false,
            BindingDisposition::Retain => matches!(
                self,
                SessionState::Created
                    | SessionState::Active
                    | SessionState::Unreachable
                    | SessionState::Parked
                    | SessionState::Evacuating
                    | SessionState::Evicting
                    | SessionState::HostLost
                    // The #896 evac-exhaustion residue: ownership of an
                    // UNCONFIRMED sandbox is never released on a guess;
                    // the resume verb's stale-binding gate consumes it.
                    | SessionState::Idle
            ),
        }
    }
}

/// Full OCI reference (registry host + repo path + tag) for the
/// image this session boots from. Examples:
///   - `ghcr.io/cortex/api:warm-2026-01-01T00:00:00Z`
///   - `localhost:5001/cortex/api:warm-X` (dev registry)
///   - `us-east1-docker.pkg.dev/proj/repo/img:v1` (GAR)
///
/// Engram doesn't maintain a curated catalog at the `(repo, tag)`
/// granularity — operators explicitly enable URIs via
/// `enabled_images`, sessions reference them by the full URI, and
/// the host-agent pulls them via the auth resolver.
pub type ImageRef = String;

/// Split a `host[:port]/repo[/path]:tag` reference into
/// `(host_and_path, tag)`. Used by `SecretContext` namespacing and
/// `SnapshotRecord` labelling — places that want either the path
/// portion (without the tag) or just the tag.
///
/// Returns `(uri, "")` if there's no `:tag` suffix (a digest-only
/// reference uses `@sha256:...` syntax which we don't decompose
/// here).
/// ADR 0048: whether a queued session is waiting to boot a fresh create
/// or to resume an idle session — they have different dequeue + timeout
/// targets (`Queued → Pending` vs `Queued → Idle`; timeout → `Failed`
/// vs back to `Idle`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QueueOrigin {
    Create,
    Resume,
}

impl QueueOrigin {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Resume => "resume",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "create" => Some(Self::Create),
            "resume" => Some(Self::Resume),
            _ => None,
        }
    }
}

/// ADR 0048: a row the queue scanner sees — the session plus its queue
/// metadata (origin, the budgets to reserve with, and when it was queued
/// for FIFO + timeout). The create-time prompt is NOT here: it was enqueued
/// to the durable outbox at create (ADR 0073), so the scanner only needs to
/// boot the session for the delivery driver to forward it.
#[derive(Clone, Debug)]
pub struct QueuedSession {
    pub session: Session,
    pub origin: QueueOrigin,
    pub mem_budget_mib: i64,
    pub cpu_budget_vcpus: i32,
    pub queued_at: DateTime<Utc>,
}

/// One open run that `settle_harness_generation` closed, with the index of
/// the `run_interrupted` event it appended (ADR 0123 C5).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettledRun {
    pub run_id: String,
    pub idx: i64,
}

/// ADR 0048 C8: an Active session bound to a host, with its reservation
/// budgets — the drain don't-strand guard needs the budgets to ask
/// "does some survivor fit this session?".
#[derive(Clone, Copy, Debug)]
pub struct SandboxAssignment {
    pub session_id: SessionId,
    pub sandbox_id: SandboxId,
    /// The session's status at listing time — the drain partitions on
    /// this (Active → live-first move; Parked → descent evict).
    pub status: SessionState,
    pub mem_budget_mib: i64,
    pub cpu_budget_vcpus: i32,
}

/// ADR 0048: the queue's aggregate demand — the autoscaler's scale-up
/// signal (`/admin/fleet/demand`).
#[derive(Clone, Copy, Debug, Default)]
pub struct QueuedDemand {
    pub sessions: u64,
    pub mem_mib: u64,
    pub vcpus: u64,
}

pub fn split_image_ref(uri: &str) -> (&str, &str) {
    // Find the LAST ':' AFTER the last '/' — protects against
    // splitting on the registry's port (e.g. `localhost:5001/...`).
    if let Some(slash) = uri.rfind('/') {
        if let Some(colon_in_tail) = uri[slash..].rfind(':') {
            let cut = slash + colon_in_tail;
            return (&uri[..cut], &uri[cut + 1..]);
        }
    } else if let Some(colon) = uri.rfind(':') {
        return (&uri[..colon], &uri[colon + 1..]);
    }
    (uri, "")
}

/// How a session uses its image (ADR 0021 P1.3). Whether a harness
/// runs at all is now an *image* property (the `[harness]` block in
/// `engram.toml`); the session only chooses whether the host actually
/// drives the resident harness or treats the VM as a shell-only dev
/// machine.
///
/// For a harness-less image (no `[harness]` block) `Agent` is
/// effectively the same as `DevVm` — there's nothing for the host to
/// drive — but the surface stays uniform: the session-create API
/// always carries a `mode`, and the legacy `HarnessSpec` selection
/// per session is gone (the harness is baked at image-bake time, not
/// session-create time).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionMode {
    /// Run the image's baked harness (if any). The host calls
    /// `SpawnHarness` with the manifest-declared argv; the resident
    /// agent serves the session.
    #[default]
    Agent,
    /// Boot the image as a pure dev VM. If the image has a baked
    /// harness, it's left resident in the warm snapshot but never
    /// driven — `SpawnHarness` arrives with empty argv as a readiness
    /// probe, just like the old `HarnessSpec::None` path. Sessions
    /// interact via shell / `engram exec`.
    DevVm,
}

impl SessionMode {
    /// True for the dev-VM case — no harness child spawn, regardless
    /// of whether the image has one baked in.
    pub fn is_dev_vm(self) -> bool {
        matches!(self, Self::DevVm)
    }

    /// Wire-string used in the DB (`sessions.mode` TEXT column,
    /// CHECK-constrained to this exact set in migration 0039) and in
    /// the HTTP API. Matches the serde `rename_all = "snake_case"`
    /// output for the same variants.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::DevVm => "dev_vm",
        }
    }
}

/// Whether a session's memory and disk may be captured to object storage.
/// Set at create; no store method writes it after create. Independent of
/// [`SessionState`].
///
/// A new value needs a release that reads it before any release writes it:
/// an older build ignores the column and would capture such a session.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionDurability {
    /// Snapshots and evictions capture the session to object storage.
    #[default]
    Durable,
    /// Nothing of the session is captured to object storage.
    Ephemeral,
}

impl SessionDurability {
    /// The stored form: `sessions.durability`, CHECK-constrained to this set.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Durable => "durable",
            Self::Ephemeral => "ephemeral",
        }
    }

    /// The inverse of [`Self::as_str`]. An unknown string is `None`; a
    /// reader must treat it as an error, never as a default.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "durable" => Some(Self::Durable),
            "ephemeral" => Some(Self::Ephemeral),
            _ => None,
        }
    }
}

/// User-facing request to create a session. Two axes:
/// image (immutable rootfs that supplies the workspace + the optional
/// baked harness) + mode (drive the harness or treat the VM as a dev
/// machine). ADR 0005 retired the `WorkspaceSpec` axis; ADR 0021 P1.3
/// retired the per-session `HarnessSpec` axis — the harness is an
/// image property now.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SessionSpec {
    pub image: ImageRef,
    #[serde(default)]
    pub mode: SessionMode,
}

/// A persisted session row.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Session {
    pub id: SessionId,
    pub status: SessionState,
    pub host_id: Option<HostId>,
    /// In-memory `SandboxId` of the live sandbox serving this
    /// session. Populated from `Created` onward; cleared back to
    /// `None` on `Idle` (sandbox evicted), `HostLost` (host gone),
    /// terminal states.
    #[serde(default)]
    pub sandbox_id: Option<SandboxId>,
    pub image: ImageRef,
    #[serde(default)]
    pub mode: SessionMode,
    pub created_at: DateTime<Utc>,
    /// State-machine clock: stamped by `transition_session` on EVERY status
    /// flip and by session creation, so it answers "when did this session
    /// last CHANGE STATE", not "when was it last doing something". The
    /// eviction scanner keys its idempotency dedup on it precisely because
    /// it stays frozen while a row sits in `Evicting` — don't repurpose it
    /// as an activity signal. Use [`Self::last_event_at`] for that.
    pub last_active_at: DateTime<Utc>,
    /// Activity clock (migration 0068): bumped by every
    /// `append_session_event`, so it moves while the harness is actually
    /// producing. `None` for rows that predate the migration and for a
    /// session that has not emitted an event yet — read it as
    /// `last_event_at.unwrap_or(last_active_at)`. Surfaced on the wire so
    /// the orchestrator can order the task list by real activity rather
    /// than by the last state transition.
    #[serde(default)]
    pub last_event_at: Option<DateTime<Utc>>,
    /// ADR 0074 parking ladder: which rung this session's sandbox is
    /// currently parked at. `0` = not parked (normal). `1` = nominated
    /// for eviction (still Active, cancellable). `2` = parked-paused
    /// (VM paused in place, sandbox bound, un-pause to ascend). `3` =
    /// parked-local (data plane retained on-host after destroy). The
    /// coordinator reads this on the cancel/ascent path to choose how
    /// to bring the session back (un-pause vs. resume vs. rebuild).
    #[serde(default)]
    pub park_rung: i16,
    /// ADR 0074: when this session entered its current parking rung.
    /// Drives the rung-2 dwell cap (reclaim a paused VM's RAM if the
    /// user hasn't returned within the cap) and rung-3 retention
    /// accounting. `None` when `park_rung == 0`.
    #[serde(default)]
    pub parked_at: Option<DateTime<Utc>>,
    /// Session titles: the latest harness-suggested (LLM-generated) title for
    /// this session, or `None` until the harness emits one. Written in real
    /// time by the coordinator's harness event sink; the orchestrator reads it
    /// (via the Session proto) as a task's display title. A self-descriptive
    /// operational fact, never user attribution.
    #[serde(default)]
    pub suggested_title: Option<String>,
    /// Operator labels set at create; immutable. Written only from a
    /// validated [`super::labels::SessionLabels`]; a read returns the stored
    /// map and does not validate it again.
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    /// See [`SessionDurability`]. Set at create; no store method writes it
    /// after create.
    pub durability: SessionDurability,
    /// Lifetime limit in seconds, set at create; `None` is no limit. Only a
    /// build that stamps `first_active_at` and `ended_at` can set it, so a
    /// limit applies only when this is `Some`, and then the stamps exist.
    pub max_lifetime_secs: Option<i64>,
    /// Seconds without activity after which the session ends in a terminal
    /// state; it is not evicted to a snapshot. `None` is no limit. Set at
    /// create; nothing enforces it yet.
    pub idle_ttl_secs: Option<i64>,
    /// Set by the first transition into `Active`; never changed after.
    /// `None` also for a session that became active before the column
    /// existed or under an older build during a roll.
    pub first_active_at: Option<DateTime<Utc>>,
    /// Set by the first transition into a terminal state; never changed
    /// after. `None` also for a session that ended before the column existed
    /// or under an older build during a roll, so retention must read the
    /// status, not treat `None` as "not ended".
    pub ended_at: Option<DateTime<Utc>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every variant, exhaustiveness-guarded: a new variant makes this
    /// `match` non-exhaustive — a compile error here, not a silent
    /// coverage gap in the walk properties below (the wire-proto
    /// strategy convention, ADR 0099 H4).
    const fn all_states() -> [SessionState; 13] {
        use SessionState::*;
        // The match exists only for the exhaustiveness guarantee.
        match Pending {
            Pending | Queued | Created | Active | Unreachable | Parked | Idle | HostLost
            | Evacuating | Evicting | Failed | Completed | Dead => {}
        }
        [
            Pending,
            Queued,
            Created,
            Active,
            Unreachable,
            Parked,
            Idle,
            HostLost,
            Evacuating,
            Evicting,
            Failed,
            Completed,
            Dead,
        ]
    }

    mod walk_props {
        //! ADR 0099 H3 (folded from H6): SEQUENCE properties over the
        //! legality table — the pairwise table is exhaustively tested
        //! below; these check what random walks along legal edges can
        //! and cannot reach.
        use super::*;
        use proptest::prelude::*;

        fn arb_state() -> impl Strategy<Value = SessionState> {
            proptest::sample::select(all_states().to_vec())
        }

        proptest! {
            #![proptest_config(ProptestConfig {
                cases: 96,
                // In-crate unit test: source-relative persistence works;
                // pin anyway so counterexamples land deterministically.
                failure_persistence: Some(Box::new(
                    proptest::test_runner::FileFailurePersistence::Direct(
                        "proptest-regressions/session_walk.txt",
                    ),
                )),
                ..ProptestConfig::default()
            })]

            /// A random walk along LEGAL edges never escapes a terminal
            /// state: once Failed/Completed/Dead is reached, every
            /// further candidate edge is rejected.
            #[test]
            fn walks_never_escape_terminal_states(
                start in arb_state(),
                steps in proptest::collection::vec(arb_state(), 1..32),
            ) {
                let mut cur = start;
                for next in steps {
                    let terminal = matches!(
                        cur,
                        SessionState::Failed | SessionState::Completed | SessionState::Dead
                    );
                    match cur.try_transition_to(next) {
                        Ok(new) => {
                            prop_assert!(!terminal, "escaped terminal {cur:?} -> {new:?}");
                            prop_assert_eq!(new, next);
                            cur = new;
                        }
                        Err(e) => {
                            prop_assert_eq!(e.from, cur);
                            prop_assert_eq!(e.to, next);
                        }
                    }
                }
            }

            /// `terminal_target` always names a LEGAL edge from every
            /// non-terminal state, and the walk it implies is one step
            /// into a terminal state (no multi-hop teardown).
            #[test]
            fn terminal_target_is_a_legal_single_step(start in arb_state()) {
                match start.terminal_target() {
                    None => prop_assert!(matches!(
                        start,
                        SessionState::Failed | SessionState::Completed | SessionState::Dead
                    )),
                    Some(t) => {
                        prop_assert!(start.can_transition_to(t));
                        prop_assert!(t.terminal_target().is_none(), "target must be terminal");
                    }
                }
            }

            /// try/can agreement on arbitrary pairs (the dynamic twin of
            /// the exhaustive table test).
            #[test]
            fn try_agrees_with_can(from in arb_state(), to in arb_state()) {
                prop_assert_eq!(from.try_transition_to(to).is_ok(), from.can_transition_to(to));
            }
        }
    }

    #[test]
    fn session_state_serializes_lowercase() {
        let payload = serde_json::to_value(SessionState::Active).unwrap();
        assert_eq!(payload, serde_json::json!("active"));
        let parsed: SessionState = serde_json::from_str(r#""idle""#).unwrap();
        assert_eq!(parsed, SessionState::Idle);
    }

    #[test]
    fn session_state_new_variants_round_trip() {
        // Wire shape for the three M2 additions. Anything that
        // hardcodes the variant order or spelling on the client side
        // (UI, integration scripts) must match these strings.
        for (variant, wire) in [
            (SessionState::Created, "created"),
            (SessionState::HostLost, "host_lost"),
        ] {
            assert_eq!(
                serde_json::to_value(variant).unwrap(),
                serde_json::json!(wire)
            );
            let back: SessionState = serde_json::from_str(&format!("\"{wire}\"")).unwrap();
            assert_eq!(back, variant);
            assert_eq!(variant.as_str(), wire);
        }
    }

    #[test]
    fn session_state_unknown_string_rejected() {
        let res: Result<SessionState, _> = serde_json::from_str(r#""running""#);
        assert!(res.is_err(), "unknown variants must fail to deserialize");
    }

    /// The lockstep guard the docs on [`SessionState::reserves_host_memory`]
    /// and [`SessionState::host_memory_reserving_states`] promise: the
    /// typed matcher (every in-memory residency decision) and the
    /// string const (every SQL `status IN (…)` list, via
    /// `reserving_states_sql`) must agree on every variant.
    #[test]
    fn reserving_states_match() {
        for s in all_states() {
            let in_const = SessionState::host_memory_reserving_states().contains(&s.as_str());
            assert_eq!(
                in_const,
                s.reserves_host_memory(),
                "{s:?}: const/matcher disagree on host-memory reservation"
            );
        }
        // And the const carries no stale spellings all_states() can't
        // account for (a renamed/removed variant would linger here
        // silently — containment above only checks one direction).
        assert_eq!(
            SessionState::host_memory_reserving_states().len(),
            all_states()
                .iter()
                .filter(|s| s.reserves_host_memory())
                .count(),
            "the const holds exactly the reserving variants, nothing stale"
        );
    }

    #[test]
    fn terminal_states_match() {
        let terminal: Vec<&str> = all_states()
            .iter()
            .filter(|s| s.is_terminal())
            .map(|s| s.as_str())
            .collect();
        assert_eq!(SessionState::terminal_states(), terminal.as_slice());
    }

    #[test]
    fn session_durability_stored_form_is_strict() {
        for d in [SessionDurability::Durable, SessionDurability::Ephemeral] {
            assert_eq!(SessionDurability::parse(d.as_str()), Some(d));
            assert_eq!(
                serde_json::to_value(d).unwrap(),
                serde_json::Value::String(d.as_str().into())
            );
        }
        assert_eq!(SessionDurability::default(), SessionDurability::Durable);
        for unknown in ["", "Durable", "none", "ephemeral "] {
            assert_eq!(SessionDurability::parse(unknown), None, "{unknown:?}");
        }
        assert_eq!(
            serde_json::from_str::<SessionDurability>(r#""ephemeral""#).unwrap(),
            SessionDurability::Ephemeral
        );
        assert!(serde_json::from_str::<SessionDurability>(r#""none""#).is_err());
    }

    #[test]
    fn session_state_as_str_matches_serde_form() {
        for s in all_states() {
            let via_serde = serde_json::to_string(&s).unwrap();
            let trimmed = via_serde.trim_matches('"');
            assert_eq!(s.as_str(), trimmed, "as_str must match wire format");
            // And the wire spelling parses back to the same variant.
            let back: SessionState = serde_json::from_str(&via_serde).unwrap();
            assert_eq!(back, s, "wire form must round-trip");
        }
    }

    /// The full ADR 0015 M2 legality table. Every (from, to) pair we
    /// allow must round-trip through `try_transition_to`; every pair
    /// we don't allow must fail. The point is to make the table
    /// itself the test contract — if you add an edge, you update this
    /// test and `can_transition_to` together.
    #[test]
    fn legality_table_matches_adr() {
        use SessionState::*;
        let allowed: &[(SessionState, SessionState)] = &[
            (Pending, Created),
            (Pending, Failed),
            (Pending, Queued),
            (Queued, Pending),
            (Queued, Idle),
            (Queued, Failed),
            (Idle, Queued),
            (Created, Active),
            (Created, Failed),
            (Created, HostLost),
            // ADR 0116 B-D3: the resume re-plan edge (confirmed-teardown
            // release back to Idle, RequireUnbound-guarded).
            (Created, Idle),
            (Active, Idle),
            (Active, HostLost),
            (Active, Evacuating),
            (Active, Evicting),
            (Active, Failed),
            (Active, Completed),
            (Active, Dead),
            (Idle, Created),
            (Idle, Dead),
            (Idle, Completed),
            (HostLost, Created),
            (HostLost, Idle),
            (HostLost, Dead),
            (HostLost, Completed),
            (Evacuating, Created),
            // ADR 0123 B8: attach or rollback.
            (Evacuating, Active),
            (Evacuating, Idle),
            (Evacuating, Dead),
            (Evacuating, Completed),
            // ADR 0074 rung 1: the cancel edge — the ONLY new FSM edge
            // in the 2026-07 overhaul (lease-guarded; see
            // try_cancel_nominated_eviction).
            (Evicting, Active),
            // ADR 0077 phase 4: the Revive edge — a resumed session
            // reattaches its harness and flips Idle -> Active directly.
            (Idle, Active),
            (Evicting, Idle),
            (Evicting, HostLost),
            (Evicting, Dead),
            (Evicting, Completed),
            // ADR 0101 C: the parked lifecycle — rung-2 park is a real
            // state, not a park_rung stamp over Evicting.
            (Evicting, Parked),
            (Parked, Active),
            (Parked, Evicting),
            (Parked, HostLost),
            (Parked, Dead),
            (Parked, Completed),
            // ADR 0091: the dead/wedged-guest detour off Active —
            // everything Active reaches, plus back to Active on heal.
            // (These pairs were silently untested until 2026-07-21: the
            // hand-spelled all-states array here omitted Unreachable, so
            // the exhaustive product skipped every edge touching it —
            // status-set audit finding 7. The array is now all_states().)
            (Active, Unreachable),
            (Unreachable, Active),
            (Unreachable, Idle),
            (Unreachable, HostLost),
            (Unreachable, Evicting),
            (Unreachable, Failed),
            (Unreachable, Completed),
            (Unreachable, Dead),
        ];
        for from in all_states() {
            for to in all_states() {
                let want = allowed.contains(&(from, to));
                assert_eq!(
                    from.can_transition_to(to),
                    want,
                    "({from:?} -> {to:?}) expected {want}"
                );
                let got = from.try_transition_to(to);
                if want {
                    assert_eq!(got, Ok(to));
                } else {
                    assert_eq!(got, Err(IllegalTransition { from, to }));
                }
            }
        }
    }

    /// The binding-disposition legality table (#896, ADR 0090 addendum):
    /// exhaustive over (target, arriving_bound, disposition). The
    /// bound-retaining target set is spelled here in full so widening it
    /// is a deliberate, reviewed diff of this test too.
    #[test]
    fn binding_disposition_table_is_exhaustive() {
        use BindingDisposition::*;
        use SessionState::*;
        let retain_ok: &[SessionState] = &[
            Created,
            Active,
            Unreachable,
            Parked,
            Evacuating,
            Evicting,
            HostLost,
            // The #896 evac-exhaustion residue lane.
            Idle,
        ];
        for target in all_states() {
            // An unbound row: every disposition is legal (Detach is an
            // idempotent no-op; RequireUnbound holds).
            for d in [Detach, Retain, RequireUnbound] {
                assert!(
                    target.binding_disposition_legal(false, d),
                    "unbound arrival must always be legal ({target:?}, {d:?})"
                );
            }
            // A bound row: Detach always legal; RequireUnbound never;
            // Retain only into the may-own set.
            assert!(target.binding_disposition_legal(true, Detach));
            assert!(!target.binding_disposition_legal(true, RequireUnbound));
            assert_eq!(
                target.binding_disposition_legal(true, Retain),
                retain_ok.contains(&target),
                "Retain-while-bound into {target:?}"
            );
        }
    }

    #[test]
    fn terminal_states_reject_all_outgoing() {
        use SessionState::*;
        for terminal in [Failed, Completed, Dead] {
            assert!(terminal.is_terminal());
            // ALL targets — a terminal state exits to nothing, other
            // terminals and itself included.
            for target in all_states() {
                assert_eq!(
                    terminal.try_transition_to(target),
                    Err(IllegalTransition {
                        from: terminal,
                        to: target,
                    })
                );
            }
        }
    }

    #[test]
    fn terminal_target_is_legal_and_total() {
        use SessionState::*;
        // Every non-terminal state maps to a terminal via a LEGAL edge.
        for s in all_states().into_iter().filter(|s| !s.is_terminal()) {
            let target = s
                .terminal_target()
                .expect("a non-terminal state must have a terminal_target");
            assert!(target.is_terminal(), "{s:?} -> {target:?} must be terminal");
            assert!(
                s.can_transition_to(target),
                "{s:?} -> {target:?} must be a legal FSM edge",
            );
        }
        // Terminal states have nothing to terminate.
        for &t in &[Failed, Completed, Dead] {
            assert_eq!(t.terminal_target(), None, "{t:?} is already terminal");
        }
        // The semantic split: states that ran complete; never-ran ones fail.
        assert_eq!(Active.terminal_target(), Some(Completed));
        assert_eq!(Idle.terminal_target(), Some(Completed));
        assert_eq!(Created.terminal_target(), Some(Failed));
        assert_eq!(Pending.terminal_target(), Some(Failed));
    }

    #[test]
    fn illegal_transition_displays_both_sides() {
        let err = IllegalTransition {
            from: SessionState::Active,
            to: SessionState::Pending,
        };
        let rendered = format!("{err}");
        assert!(rendered.contains("active"), "rendered: {rendered}");
        assert!(rendered.contains("pending"), "rendered: {rendered}");
    }

    #[test]
    fn split_image_ref_handles_typical_shapes() {
        // GHCR-style: host + multi-segment repo + tag.
        let (rest, tag) = split_image_ref("ghcr.io/cortex/api:warm-2026");
        assert_eq!(rest, "ghcr.io/cortex/api");
        assert_eq!(tag, "warm-2026");

        // Local registry with port — port colon must NOT be treated
        // as the tag separator.
        let (rest, tag) = split_image_ref("localhost:5001/cortex/api:warm-X");
        assert_eq!(rest, "localhost:5001/cortex/api");
        assert_eq!(tag, "warm-X");

        // No tag → returns whole input as `rest`, empty `tag`.
        let (rest, tag) = split_image_ref("ghcr.io/cortex/api");
        assert_eq!(rest, "ghcr.io/cortex/api");
        assert_eq!(tag, "");
    }

    #[test]
    fn session_mode_default_is_agent() {
        // Default is the "drive the baked harness" case so a
        // SessionSpec deserialized from a payload that omits `mode`
        // matches today's expectation: hosts drive the harness when
        // there's one to drive.
        assert_eq!(SessionMode::default(), SessionMode::Agent);
        assert!(!SessionMode::Agent.is_dev_vm());
        assert!(SessionMode::DevVm.is_dev_vm());
    }

    #[test]
    fn session_mode_round_trips_through_json() {
        // Wire shape is the flat snake_case string — `"agent"` /
        // `"dev_vm"` — chosen so the API surface stays human-readable
        // and the dashboard form can use it directly.
        for (mode, expected) in [
            (SessionMode::Agent, "\"agent\""),
            (SessionMode::DevVm, "\"dev_vm\""),
        ] {
            let blob = serde_json::to_string(&mode).unwrap();
            assert_eq!(blob, expected);
            let back: SessionMode = serde_json::from_str(&blob).unwrap();
            assert_eq!(back, mode);
        }
    }

    #[test]
    fn image_ref_round_trips_through_json() {
        // ImageRef is now a flat String URI; serialization is just
        // the string. Pin the wire shape so changes that move it
        // back to a tagged enum fail loudly.
        let img: ImageRef = "ghcr.io/cortex/api:warm-2026".to_string();
        let blob = serde_json::to_string(&img).unwrap();
        assert_eq!(blob, "\"ghcr.io/cortex/api:warm-2026\"");
        let back: ImageRef = serde_json::from_str(&blob).unwrap();
        assert_eq!(back, img);
    }

    #[test]
    fn session_round_trips_through_json() {
        let original = Session {
            id: SessionId::new(),
            status: SessionState::Active,
            host_id: Some(HostId::new()),
            sandbox_id: Some(SandboxId::new()),
            image: "ghcr.io/cortex/api:warm-20260101T000000Z".into(),
            mode: SessionMode::DevVm,
            created_at: Utc::now(),
            last_active_at: Utc::now(),
            last_event_at: Some(Utc::now()),
            park_rung: 0,
            parked_at: None,
            suggested_title: None,
            labels: Default::default(),
            durability: Default::default(),
            max_lifetime_secs: None,
            idle_ttl_secs: None,
            first_active_at: None,
            ended_at: None,
        };
        let blob = serde_json::to_string(&original).unwrap();
        let back: Session = serde_json::from_str(&blob).unwrap();
        assert_eq!(back.id, original.id);
        assert_eq!(back.image, original.image);
        assert_eq!(back.mode, original.mode);
    }
}
