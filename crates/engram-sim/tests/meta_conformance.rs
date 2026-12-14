//! The conformance suite (ADR 0098 D4): every scenario runs against
//! BOTH `SimMetadataStore` and `PostgresStore` (a fresh template-cloned
//! database per test, on the same `ManualClock`), asserting identical
//! observable outcomes — returned values, error variants, resulting
//! visible state. This is the defense against SimMeta fidelity drift.
//!
//! **Process rule:** any PR that adds a `MetadataStore` method or
//! changes `PostgresStore` SQL semantics must extend this suite in the
//! same PR.
//!
//! The `pg_*` half is `#[ignore]`'d (needs `ENGRAM_TEST_DATABASE_URL`)
//! and runs in CI's Postgres-gated step alongside the coordinator's
//! live-PG lane.

use engram_core::types::event::EventCursor;
use engram_core::types::BindingDisposition;
use std::sync::Arc;
use std::time::Duration;

use engram_core::traits::{Clock, GcCandidateBacklog, MetadataStore, GC_CANDIDATE_EXACT_CAP};
use engram_core::types::capture_job::{
    CaptureJobReport, CaptureJobStage, CaptureTerminalReport, NewCaptureJob,
};
use engram_core::types::host::{
    HostCapacity, HostHeartbeat, HostLeaseState, HostRecord, HostStatus,
};
use engram_core::types::image::ImageConfig;
use engram_core::types::session::{SessionMode, SessionSpec, SessionState};
use engram_core::types::session_op::{EnqueueOutcome, OpKind, OpState};
use engram_core::types::snapshot::SnapshotRecord;
use engram_core::{HostId, MetaError, SessionId, SnapshotId};
use engram_sim::{ManualClock, SimEntropy, SimMetadataStore};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

struct Ctx {
    meta: Arc<dyn MetadataStore>,
    clock: Arc<ManualClock>,
    /// Keeps the per-test PG database handle alive for the pg variant.
    _pg: Option<engram_testkit::pg::TestDb>,
    sim: Option<Arc<SimMetadataStore>>,
}

fn sim_ctx() -> Ctx {
    let clock = ManualClock::new();
    let meta = SimMetadataStore::new(clock.clone(), Arc::new(SimEntropy::seeded(0xD4)));
    Ctx {
        sim: Some(meta.clone()),
        meta,
        clock,
        _pg: None,
    }
}

async fn pg_ctx() -> Option<Ctx> {
    let db = engram_testkit::pg::fresh_db().await?;
    let clock = ManualClock::new();
    // Rebuild the store on the conformance clock (and a seeded entropy,
    // so id-minting paths are deterministic here too).
    let store = db
        .store
        .clone()
        .with_clock(clock.clone())
        .with_entropy(Arc::new(SimEntropy::seeded(0xD4)));
    Some(Ctx {
        meta: Arc::new(store),
        clock,
        _pg: Some(db),
        sim: None,
    })
}

/// ADR 0103: durable re-attaches deduplicate lifecycle events by exec_id
/// (offsets legitimately remain `(0, 0)`), and `wall_ms` is measured from
/// the logged start. Every predicate clause is pinned: exec_id match,
/// session scoping, kind filter (other event kinds also carry `exec_id`
/// in their payloads), and MIN over duplicates.
async fn session_exec_event_at(ctx: &Ctx) {
    use engram_core::traits::ExecLifecycleEventKind::{Completed, Started};

    let sid = ctx
        .meta
        .create_session(spec("test.invalid/exec-started:latest"))
        .await
        .unwrap();
    let other_sid = ctx
        .meta
        .create_session(spec("test.invalid/exec-started-other:latest"))
        .await
        .unwrap();
    let exec_event = |kind: &str| {
        serde_json::json!({
            "type": kind,
            "exec_id": "exec:present",
            "command": ["true"],
            "at": ctx.clock.now_utc(),
        })
    };

    assert_eq!(
        ctx.meta
            .session_exec_event_at(sid, "exec:present", Started)
            .await
            .unwrap(),
        None,
        "an absent exec_id must not match"
    );

    // Same exec_id in a DIFFERENT session: the session_id clause is the
    // isolation boundary between sessions' exec dedup.
    ctx.meta
        .append_session_event(other_sid, "exec_started", exec_event("exec_started"))
        .await
        .unwrap();
    // Same exec_id under OTHER kinds in the same session: output and
    // completion events also carry `exec_id`, so only the kind filter
    // keeps them from satisfying a Started query.
    ctx.meta
        .append_session_event(
            sid,
            "stdout",
            serde_json::json!({ "type": "stdout", "exec_id": "exec:present", "chunk": "hi" }),
        )
        .await
        .unwrap();
    ctx.meta
        .append_session_event(sid, "exec_completed", exec_event("exec_completed"))
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .session_exec_event_at(sid, "exec:present", Started)
            .await
            .unwrap(),
        None,
        "another session's exec_started and this session's non-started kinds must not match"
    );

    let first_started_at = ctx.clock.now_utc();
    ctx.meta
        .append_session_event(sid, "exec_started", exec_event("exec_started"))
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_millis(1500));
    // A residual concurrent-attach duplicate must not move the timestamp:
    // the earliest occurrence wins (SQL MIN).
    ctx.meta
        .append_session_event(sid, "exec_started", exec_event("exec_started"))
        .await
        .unwrap();

    assert_eq!(
        ctx.meta
            .session_exec_event_at(sid, "exec:present", Started)
            .await
            .unwrap(),
        Some(first_started_at),
        "the persisted exec_id must match at its FIRST logged timestamp"
    );
    assert_eq!(
        ctx.meta
            .session_exec_event_at(sid, "exec:different", Started)
            .await
            .unwrap(),
        None,
        "a different exec_id must not match"
    );
    assert!(
        ctx.meta
            .session_exec_event_at(sid, "exec:present", Completed)
            .await
            .unwrap()
            .is_some(),
        "the Completed kind resolves independently of Started"
    );

    // The lookup returns the event's OWN `at` stamp, not the row's
    // created_at. A silent command's exec_started row lands only at its
    // first delivered frame (the Exit itself) while its `at` records the
    // attach time — measuring from created_at would collapse wall_ms to ~0.
    let skewed_at = ctx.clock.now_utc() - chrono::Duration::seconds(30);
    ctx.meta
        .append_session_event(
            sid,
            "exec_started",
            serde_json::json!({
                "type": "exec_started",
                "exec_id": "exec:skewed",
                "command": ["true"],
                "at": skewed_at,
            }),
        )
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .session_exec_event_at(sid, "exec:skewed", Started)
            .await
            .unwrap(),
        Some(skewed_at),
        "the lookup must return the event's recorded `at`, not the row's created_at"
    );

    // An ADR-0028 recovery rewind tombstones exec lifecycle rows. The guest
    // journal rewinds with the disk, so a replayed step legitimately re-runs
    // the same ticket — the dedup must see the LIVE timeline only, or the
    // re-run leaves no lifecycle record at all.
    ctx.meta.rewind_session_to_cursor(sid, 0).await.unwrap();
    assert_eq!(
        ctx.meta
            .session_exec_event_at(sid, "exec:present", Started)
            .await
            .unwrap(),
        None,
        "tombstoned (rewound) rows must not satisfy the dedup lookup"
    );
    assert_eq!(
        ctx.meta
            .session_exec_event_at(sid, "exec:present", Completed)
            .await
            .unwrap(),
        None,
        "tombstoned (rewound) completions must not satisfy the dedup lookup"
    );
}

/// A tool result submitted after its call already completed is unackable
/// (the confirming `tool_call_completed` — the ToolResult outbox ack — has
/// already fired) and its delivery wedges the harness in a condemn loop
/// (prod 2026-08-26). `complete_tool_call_core` drops such a result at the
/// door via this lookup. Pinned clauses: tool_call_id match, kind filter
/// (requested/started rows also carry `tool_call_id`), session isolation,
/// and the live-timeline restriction.
async fn tool_call_completed_exists(ctx: &Ctx) {
    let sid = ctx
        .meta
        .create_session(spec("test.invalid/toolcall-completed:latest"))
        .await
        .unwrap();
    let other_sid = ctx
        .meta
        .create_session(spec("test.invalid/toolcall-completed-other:latest"))
        .await
        .unwrap();
    let tool_event = |kind: &str| {
        serde_json::json!({
            "type": kind,
            "tool_call_id": "toolu_present",
            "tool_name": "wait_sessions",
            "at": ctx.clock.now_utc(),
        })
    };

    assert!(
        !ctx.meta
            .tool_call_completed_exists(sid, "toolu_present")
            .await
            .unwrap(),
        "an absent call must not match"
    );

    // The same call id under OTHER kinds in the same session, and completed
    // in a DIFFERENT session: only the kind filter and the session clause
    // keep them from answering.
    ctx.meta
        .append_session_event(
            sid,
            "tool_call_requested",
            tool_event("tool_call_requested"),
        )
        .await
        .unwrap();
    ctx.meta
        .append_session_event(sid, "tool_call_started", tool_event("tool_call_started"))
        .await
        .unwrap();
    ctx.meta
        .append_session_event(
            other_sid,
            "tool_call_completed",
            tool_event("tool_call_completed"),
        )
        .await
        .unwrap();
    assert!(
        !ctx.meta
            .tool_call_completed_exists(sid, "toolu_present")
            .await
            .unwrap(),
        "requested/started rows and another session's completion must not match"
    );

    ctx.meta
        .append_session_event(
            sid,
            "tool_call_completed",
            tool_event("tool_call_completed"),
        )
        .await
        .unwrap();
    assert!(
        ctx.meta
            .tool_call_completed_exists(sid, "toolu_present")
            .await
            .unwrap(),
        "a live completion for the exact call must match"
    );
    assert!(
        !ctx.meta
            .tool_call_completed_exists(sid, "toolu_different")
            .await
            .unwrap(),
        "a different call id must not match"
    );

    // ADR 0028 rewind: a replayed step legitimately re-runs a call; the
    // tombstoned past must not gag its late result.
    ctx.meta.rewind_session_to_cursor(sid, 0).await.unwrap();
    assert!(
        !ctx.meta
            .tool_call_completed_exists(sid, "toolu_present")
            .await
            .unwrap(),
        "tombstoned (rewound) completions must not satisfy the guard"
    );
}

/// ADR 0103: output recording is observation-independent — re-attaches skip
/// persisting at or below the recorded high-water mark. Pins every predicate
/// clause: byte-range stamps (unstamped legacy rows invisible), per-stream
/// separation, per-exec and per-session isolation, and MAX over rows.
async fn session_exec_output_high_water(ctx: &Ctx) {
    use engram_core::traits::metadata::ExecOutputStream::{Stderr, Stdout};

    let sid = ctx
        .meta
        .create_session(spec("test.invalid/exec-highwater:latest"))
        .await
        .unwrap();
    let other_sid = ctx
        .meta
        .create_session(spec("test.invalid/exec-highwater-other:latest"))
        .await
        .unwrap();
    let chunk = |exec_id: &str, start: u64, end: u64| {
        serde_json::json!({
            "type": "stdout",
            "exec_id": exec_id,
            "chunk": "x",
            "bytes_start": start,
            "bytes_end": end,
        })
    };

    assert_eq!(
        ctx.meta
            .session_exec_output_high_water(sid, "exec:hw", Stdout)
            .await
            .unwrap(),
        0,
        "no rows → zero"
    );

    // Legacy row without stamps: invisible to the mark.
    ctx.meta
        .append_session_event(
            sid,
            "stdout",
            serde_json::json!({ "type": "stdout", "exec_id": "exec:hw", "chunk": "legacy" }),
        )
        .await
        .unwrap();
    // Foreign rows that must not count: another exec, another session, and
    // the other stream.
    ctx.meta
        .append_session_event(sid, "stdout", chunk("exec:other", 0, 99_999))
        .await
        .unwrap();
    ctx.meta
        .append_session_event(other_sid, "stdout", chunk("exec:hw", 0, 77_777))
        .await
        .unwrap();
    ctx.meta
        .append_session_event(
            sid,
            "stderr",
            serde_json::json!({
                "type": "stderr",
                "exec_id": "exec:hw",
                "chunk": "e",
                "bytes_start": 0,
                "bytes_end": 999,
            }),
        )
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .session_exec_output_high_water(sid, "exec:hw", Stdout)
            .await
            .unwrap(),
        0,
        "legacy/foreign/other-stream rows must not move the stdout mark"
    );

    ctx.meta
        .append_session_event(sid, "stdout", chunk("exec:hw", 0, 4096))
        .await
        .unwrap();
    ctx.meta
        .append_session_event(sid, "stdout", chunk("exec:hw", 4096, 8192))
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .session_exec_output_high_water(sid, "exec:hw", Stdout)
            .await
            .unwrap(),
        8192,
        "the mark is the MAX stamped end offset"
    );
    assert_eq!(
        ctx.meta
            .session_exec_output_high_water(sid, "exec:hw", Stderr)
            .await
            .unwrap(),
        999,
        "streams carry independent marks"
    );

    // After a recovery rewind the guest re-runs the ticket and its output
    // must be re-recorded — tombstoned rows must not hold the mark up.
    ctx.meta.rewind_session_to_cursor(sid, 0).await.unwrap();
    assert_eq!(
        ctx.meta
            .session_exec_output_high_water(sid, "exec:hw", Stdout)
            .await
            .unwrap(),
        0,
        "tombstoned (rewound) chunk rows must not satisfy the high-water mark"
    );
}

/// One scenario, two tests: `<name>::sim` (always) and `<name>::pg`
/// (`#[ignore]`'d, live Postgres).
macro_rules! conformance {
    ($name:ident, $scenario:path) => {
        mod $name {
            use super::*;

            #[tokio::test]
            async fn sim() {
                let ctx = sim_ctx();
                $scenario(&ctx).await;
            }

            #[tokio::test]
            #[ignore = "requires live Postgres at ENGRAM_TEST_DATABASE_URL"]
            async fn pg() {
                let Some(ctx) = pg_ctx().await else { return };
                $scenario(&ctx).await;
            }
        }
    };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

fn spec(image: &str) -> SessionSpec {
    SessionSpec {
        image: image.to_string(),
        mode: SessionMode::Agent,
    }
}

fn host_record(id: HostId, name: &str, now: chrono::DateTime<chrono::Utc>) -> HostRecord {
    HostRecord {
        id,
        hostname: name.to_string(),
        cloud_metadata: Default::default(),
        capacity: HostCapacity {
            total_gb: 100,
            used_gb: 0,
            total_mib: 32_768,
            used_mib: 0,
            running_sandboxes: 0,
        },
        utilization: Default::default(),
        status: HostStatus::Ready,
        last_heartbeat_at: now,
        host_addr: None,
        ready_images: Vec::new(),
        current_bundles: Vec::new(),
        sandbox_bundles: Vec::new(),
        cordoned: false,
        cordon_owner: None,
        cordon_reason: None,
        retire_requested_at: None,
        retired_at: None,
        total_vcpus: 16,
        wire_version: 1,
        stages_images: false,
        capabilities: Default::default(),
        lease_expires_at: None,
        lease_state: Default::default(),
        lease_epoch: 0,
    }
}

fn heartbeat_fixture() -> HostHeartbeat {
    HostHeartbeat {
        status: HostStatus::Ready,
        capacity: HostCapacity {
            total_gb: 100,
            used_gb: 0,
            total_mib: 32_768,
            used_mib: 0,
            running_sandboxes: 0,
        },
        utilization: Default::default(),
        ready_images: Vec::new(),
        current_bundles: Vec::new(),
        sandbox_bundles: Vec::new(),
        total_vcpus: 16,
        wire_version: 1,
        stages_images: false,
        capabilities: Default::default(),
        lease_renew_until: None,
    }
}

fn snapshot(
    id: SnapshotId,
    session: SessionId,
    at: chrono::DateTime<chrono::Utc>,
    recoverable: bool,
) -> SnapshotRecord {
    SnapshotRecord {
        id,
        session_id: Some(session),
        host_id: None,
        image_version: "conf:v1".to_string(),
        size_bytes: 0,
        created_at: at,
        last_accessed_at: at,
        swap_manifest: None,
        disk_manifest: None,
        memory_manifest: None,
        recoverable,
        aux_bundles: Vec::new(),
        events_cursor: None,
        fc_snapshot_version: None,
    }
}

fn enabled_image(
    uri: &str,
    name: &str,
    at: chrono::DateTime<chrono::Utc>,
) -> engram_core::types::registry::EnabledImage {
    engram_core::types::registry::EnabledImage {
        id: uuid::Uuid::nil(),
        image_uri: uri.to_string(),
        image_config: engram_core::types::image::ImageConfig {
            name: name.to_string(),
            resources: engram_core::types::image::ResourceHints {
                suggested_vcpus: Some(1),
                ..Default::default()
            },
            ..Default::default()
        },
        oci_defaults: Default::default(),
        manifest_digest: "sha256:conf".to_string(),
        disk_manifest: None,
        base_snapshot_id: None,
        base_snapshot_disk_manifest: None,
        base_snapshot_memory_manifest: None,
        last_refreshed_at: at,
        created_at: at,
        updated_at: None,
        soft_deleted_at: None,
    }
}

fn new_capture(enable_job_id: uuid::Uuid) -> NewCaptureJob {
    NewCaptureJob {
        enable_job_id,
        image_uri: format!("conf:capture:{enable_job_id}"),
        manifest_digest: "sha256:conf".into(),
        disk_manifest: format!("{}@v1", uuid::Uuid::nil()),
        image_config: ImageConfig::default(),
        oci_defaults: Default::default(),
        mem_budget_mib: 512,
        cpu_budget_vcpus: 1,
    }
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

async fn enable_job_claim_boundary(ctx: &Ctx) {
    let config = ImageConfig::default();
    let first = ctx
        .meta
        .create_or_get_enable_job("conf:enable:first", Some("sha256:first"), &config)
        .await
        .unwrap();
    let same = ctx
        .meta
        .create_or_get_enable_job("conf:enable:first", Some("sha256:changed"), &config)
        .await
        .unwrap();
    assert_eq!(same.id, first.id, "active create-or-get is idempotent");

    ctx.clock.advance(Duration::from_secs(1));
    let second = ctx
        .meta
        .create_or_get_enable_job("conf:enable:second", None, &config)
        .await
        .unwrap();
    let claimed = ctx.meta.claim_enable_jobs("pod-a", 30, 1).await.unwrap();
    assert_eq!(claimed.len(), 1, "claim_limit is respected");
    assert_eq!(
        claimed[0].id, first.id,
        "oldest active job is claimed first"
    );

    let by_b = ctx.meta.claim_enable_jobs("pod-b", 30, 1).await.unwrap();
    assert_eq!(by_b.len(), 1);
    assert_eq!(by_b[0].id, second.id, "held lease is skipped");
    assert!(ctx
        .meta
        .claim_enable_jobs("pod-b", 30, 10)
        .await
        .unwrap()
        .is_empty());

    ctx.clock.advance(Duration::from_secs(31));
    let reclaimed = ctx.meta.claim_enable_jobs("pod-b", 30, 1).await.unwrap();
    assert_eq!(reclaimed.len(), 1);
    assert_eq!(
        reclaimed[0].id, first.id,
        "expired oldest lease is reclaimable"
    );
}

async fn capture_job_scan_boundary(ctx: &Ctx) {
    let now = ctx.clock.now_utc();
    let host = HostId::from(uuid::Uuid::from_u128(0xc001));
    ctx.meta
        .upsert_host(host_record(host, "capture-host", now))
        .await
        .unwrap();

    // Real enable-job parents: `capture_jobs.enable_job_id` is an FK in
    // PG, so a made-up uuid is rejected there (and prod never inserts a
    // capture job without its enable row).
    let config = ImageConfig::default();
    let waiting_parent = ctx
        .meta
        .create_or_get_enable_job("conf:capture:waiting", None, &config)
        .await
        .unwrap()
        .id;
    let placed_parent = ctx
        .meta
        .create_or_get_enable_job("conf:capture:placed", None, &config)
        .await
        .unwrap()
        .id;
    let terminal_parent = ctx
        .meta
        .create_or_get_enable_job("conf:capture:terminal", None, &config)
        .await
        .unwrap()
        .id;

    let waiting = ctx
        .meta
        .insert_capture_job(new_capture(waiting_parent))
        .await
        .unwrap();
    let placed = ctx
        .meta
        .insert_capture_job(new_capture(placed_parent))
        .await
        .unwrap();
    let placed = ctx
        .meta
        .place_capture_job(placed.id, &[host])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(placed.host_id, Some(host));

    let terminal = ctx
        .meta
        .insert_capture_job(new_capture(terminal_parent))
        .await
        .unwrap();
    let terminal = ctx
        .meta
        .place_capture_job(terminal.id, &[host])
        .await
        .unwrap()
        .unwrap();
    assert!(ctx
        .meta
        .record_capture_job_report(&CaptureJobReport {
            job_id: terminal.id,
            epoch: terminal.epoch,
            stage: CaptureJobStage::Done,
            progress: None,
            fc_snapshot_version: None,
            terminal: Some(CaptureTerminalReport::Done {
                result_bincode: bincode::serialize(&capture_result_fixture()).unwrap(),
            }),
        })
        .await
        .unwrap());

    let waiting_rows = ctx.meta.list_waiting_capture_jobs().await.unwrap();
    assert_eq!(waiting_rows.len(), 1);
    assert_eq!(
        waiting_rows[0].id, waiting.id,
        "only unplaced non-terminal rows wait"
    );

    let budgets = [(CaptureJobStage::Assigned, Duration::from_secs(30))];
    assert!(ctx
        .meta
        .expire_capture_job_stages(&budgets)
        .await
        .unwrap()
        .is_empty());
    ctx.clock.advance(Duration::from_secs(31));
    let expired = ctx.meta.expire_capture_job_stages(&budgets).await.unwrap();
    assert_eq!(expired.len(), 1);
    assert_eq!(
        expired[0].id, placed.id,
        "only placed over-budget rows expire"
    );

    let placed = ctx
        .meta
        .reassign_capture_job(placed.id, placed.epoch, &[host])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(placed.epoch, 2);
    let other_host = HostId::from(uuid::Uuid::from_u128(0xc002));
    ctx.meta
        .upsert_host(host_record(
            other_host,
            "capture-other-host",
            ctx.clock.now_utc(),
        ))
        .await
        .unwrap();
    let other_parent = ctx
        .meta
        .create_or_get_enable_job("conf:capture:other", None, &config)
        .await
        .unwrap()
        .id;
    let other = ctx
        .meta
        .insert_capture_job(new_capture(other_parent))
        .await
        .unwrap();
    let other = ctx
        .meta
        .place_capture_job(other.id, &[other_host])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(other.host_id, Some(other_host));
    for (assigned_host, expected) in [
        (host, vec![(placed.id, 2)]),
        (other_host, vec![(other.id, 1)]),
    ] {
        let assignments = ctx
            .meta
            .capture_assignments_for_host(assigned_host)
            .await
            .unwrap();
        assert_eq!(
            assignments
                .into_iter()
                .map(|assignment| (assignment.job_id, assignment.epoch))
                .collect::<Vec<_>>(),
            expected,
            "only this host's nonterminal jobs are assigned, at their current epoch"
        );
    }
    assert!(ctx
        .meta
        .record_capture_job_report(&CaptureJobReport {
            job_id: placed.id,
            epoch: placed.epoch,
            stage: CaptureJobStage::Failed,
            progress: None,
            fc_snapshot_version: None,
            terminal: Some(CaptureTerminalReport::Failed {
                error: "capture failed".into(),
                error_stage: "assigned".into(),
                retryable: false,
            }),
        })
        .await
        .unwrap());
    assert!(ctx
        .meta
        .capture_assignments_for_host(host)
        .await
        .unwrap()
        .is_empty());
}

/// Labels written at create come back on `get_session` and the active
/// list, and the label selector keeps only sessions that hold every given
/// pair. The selector narrows the active set; it does not widen it (a
/// queued session stays out). The queued, host-lost, evicting and parked
/// lists return the same labels.
async fn session_labels(ctx: &Ctx) {
    use engram_core::types::labels::SessionLabels;
    use std::collections::{BTreeMap, BTreeSet};

    let meta = &ctx.meta;
    let host = HostId::new();
    meta.upsert_host(host_record(host, "conf-labels", ctx.clock.now_utc()))
        .await
        .unwrap();
    let mut hb = heartbeat_fixture();
    hb.utilization =
        serde_json::from_value(serde_json::json!({"allocatable_mib": 8192})).expect("utilization");
    meta.touch_host_heartbeat(host, hb).await.unwrap();

    let labels = |pairs: &[(&str, &str)]| -> SessionLabels {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect::<BTreeMap<_, _>>()
            .try_into()
            .unwrap()
    };
    let ws = |sid: SessionId, labels: SessionLabels| {
        engram_core::traits::metadata::SessionCreateWriteSet {
            managed_boot_selection: None,
            managed_initial_prompt: None,
            managed_creation: None,
            mcp_policy: None,
            session_id: sid,
            spec: spec("conf:labels"),
            mem_budget_mib: 1024,
            cpu_budget_vcpus: 1,
            sealed_secrets: None,
            sealed_credential_values: None,
            capabilities: Vec::new(),
            integration_policy_json: None,
            runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
                Vec::new(),
                None,
                None,
                Vec::new(),
            ),
            oauth_binding: None,
            labels,
        }
    };

    let (a, b, c, queued) = (
        SessionId::new(),
        SessionId::new(),
        SessionId::new(),
        SessionId::new(),
    );
    for (sid, l) in [
        (a, labels(&[("team", "a"), ("job", "j1")])),
        (b, labels(&[("team", "a"), ("job", "j2")])),
        (c, SessionLabels::default()),
    ] {
        let d = meta
            .reserve_and_persist_create(ws(sid, l), &[host], 0)
            .await
            .unwrap();
        assert!(matches!(
            d,
            engram_core::traits::metadata::CreateDisposition::Placed(_)
        ));
    }
    let d = meta
        .reserve_and_persist_create(ws(queued, labels(&[("team", "a")])), &[], 0)
        .await
        .unwrap();
    assert!(matches!(
        d,
        engram_core::traits::metadata::CreateDisposition::Queued
    ));

    assert_eq!(
        meta.get_session(a).await.unwrap().labels,
        labels(&[("team", "a"), ("job", "j1")]).as_map().clone()
    );
    assert!(meta.get_session(c).await.unwrap().labels.is_empty());

    let ids = |selector: SessionLabels| async move {
        meta.list_active_sessions_with_labels(&selector)
            .await
            .unwrap()
            .into_iter()
            .map(|s| s.id)
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(
        ids(SessionLabels::default()).await,
        BTreeSet::from([a, b, c])
    );
    assert_eq!(ids(labels(&[("team", "a")])).await, BTreeSet::from([a, b]));
    assert_eq!(
        ids(labels(&[("team", "a"), ("job", "j1")])).await,
        BTreeSet::from([a])
    );
    assert!(ids(labels(&[("team", "b")])).await.is_empty());
    assert!(ids(labels(&[("team", "a"), ("pr", "1")])).await.is_empty());

    let listed_a = meta
        .list_active_sessions()
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == a)
        .expect("a is active");
    assert_eq!(listed_a.labels.get("job").map(String::as_str), Some("j1"));

    // Every other read that returns a `Session` carries the same labels.
    let labels_of = |sessions: Vec<engram_core::types::Session>, sid: SessionId| {
        sessions
            .into_iter()
            .find(|s| s.id == sid)
            .unwrap_or_else(|| panic!("{sid} listed"))
            .labels
    };
    let queued_row = meta
        .list_queued_sessions_fifo()
        .await
        .unwrap()
        .into_iter()
        .find(|q| q.session.id == queued)
        .expect("queued listed");
    assert_eq!(
        queued_row.session.labels,
        labels(&[("team", "a")]).as_map().clone()
    );

    let (host_lost, evicting, parked) = (SessionId::new(), SessionId::new(), SessionId::new());
    for (sid, path) in [
        (host_lost, &[SessionState::HostLost][..]),
        (evicting, &[SessionState::Evicting][..]),
        (parked, &[SessionState::Evicting, SessionState::Parked][..]),
    ] {
        meta.reserve_and_persist_create(ws(sid, labels(&[("job", "j3")])), &[host], 0)
            .await
            .unwrap();
        for target in [SessionState::Created, SessionState::Active]
            .iter()
            .chain(path)
        {
            meta.transition_session(sid, *target, BindingDisposition::Retain)
                .await
                .unwrap();
        }
    }
    let j3 = labels(&[("job", "j3")]).as_map().clone();
    assert_eq!(
        labels_of(meta.list_host_lost_sessions().await.unwrap(), host_lost),
        j3
    );
    let evicting_sessions = meta
        .list_evicting_sessions()
        .await
        .unwrap()
        .into_iter()
        .map(|(s, _)| s)
        .collect();
    assert_eq!(labels_of(evicting_sessions, evicting), j3);
    assert_eq!(
        labels_of(meta.list_parked_sessions().await.unwrap(), parked),
        j3
    );
}

/// The sealed credential values ride the create transaction, read back
/// byte for byte, are absent for a create that gave none, and survive
/// non-terminal transitions. Every write of a terminal status deletes them
/// in the same transaction, whichever store method makes it (`session_status_written` in
/// PG, `SimDb::status_written` in the sim), and a deleted session row takes
/// them along (PG: ON DELETE CASCADE).
async fn session_credential_values(ctx: &Ctx) {
    use engram_core::types::teleport::*;
    let meta = &ctx.meta;
    let host = HostId::new();
    meta.upsert_host(host_record(host, "conf-egress-values", ctx.clock.now_utc()))
        .await
        .unwrap();
    let mut hb = heartbeat_fixture();
    hb.utilization =
        serde_json::from_value(serde_json::json!({"allocatable_mib": 65536})).expect("utilization");
    meta.touch_host_heartbeat(host, hb).await.unwrap();

    let sealed = |sid: SessionId, byte: u8| engram_core::types::SessionSecrets {
        session_id: sid,
        wrapped_dek: vec![byte; 4],
        nonce: vec![byte; 12],
        ciphertext: vec![byte; 9],
        key_id: format!("kek-{byte}"),
        created_at: ctx.clock.now_utc(),
    };
    let held = |sid: SessionId| async move {
        meta.get_session_credential_values(sid)
            .await
            .unwrap()
            .is_some()
    };
    // A placed create with values, optionally driven to Active.
    let create = |byte: u8, active: bool| async move {
        let sid = SessionId::new();
        let d = meta
            .reserve_and_persist_create(
                credential_values_write_set(sid, Some(sealed(sid, byte))),
                &[host],
                0,
            )
            .await
            .unwrap();
        assert!(matches!(
            d,
            engram_core::traits::metadata::CreateDisposition::Placed(_)
        ));
        if active {
            meta.transition_session_created(sid, engram_core::SandboxId::new())
                .await
                .unwrap();
            meta.transition_session(sid, SessionState::Active, BindingDisposition::Retain)
                .await
                .unwrap();
            assert!(
                held(sid).await,
                "a non-terminal transition keeps the values"
            );
        }
        sid
    };

    let with = create(1, false).await;
    let got = meta
        .get_session_credential_values(with)
        .await
        .unwrap()
        .expect("sealed values persisted");
    let want = sealed(with, 1);
    assert_eq!(got.session_id, with);
    assert_eq!(got.wrapped_dek, want.wrapped_dek);
    assert_eq!(got.nonce, want.nonce);
    assert_eq!(got.ciphertext, want.ciphertext);
    assert_eq!(got.key_id, want.key_id);

    let without = SessionId::new();
    meta.reserve_and_persist_create(credential_values_write_set(without, None), &[host], 0)
        .await
        .unwrap();
    assert!(!held(without).await);

    // `transition_session`: a boot that fails before the session runs.
    meta.transition_session(with, SessionState::Failed, BindingDisposition::Detach)
        .await
        .unwrap();
    assert!(!held(with).await, "failed");
    let failed = meta.get_session(with).await.unwrap();
    assert_eq!(failed.first_active_at, None);
    assert_eq!(failed.terminated_at, Some(ctx.clock.now_utc()));

    // `fenced_transition_session`: host loss ends in dead.
    let dead = create(2, true).await;
    let sandbox = meta.get_session(dead).await.unwrap().sandbox_id.unwrap();
    assert!(meta
        .fenced_transition_session(dead, 1, SessionState::Dead, BindingDisposition::Detach)
        .await
        .unwrap()
        .is_none());
    assert!(!meta
        .sandbox_tombstones_for_host(host)
        .await
        .unwrap()
        .contains(&sandbox));
    let started = ctx.clock.now_utc();
    assert!(!meta
        .sessions_due_for_teardown(started - chrono::Duration::seconds(1))
        .await
        .unwrap()
        .contains(&dead));
    assert!(meta
        .sessions_due_for_teardown(started)
        .await
        .unwrap()
        .contains(&dead));
    ctx.clock.advance(Duration::from_secs(3));
    let ended = ctx.clock.now_utc();
    meta.fenced_transition_session(dead, 0, SessionState::Dead, BindingDisposition::Detach)
        .await
        .unwrap()
        .expect("fence holds");
    assert!(!held(dead).await, "dead");
    assert!(meta
        .sandbox_tombstones_for_host(host)
        .await
        .unwrap()
        .contains(&sandbox));
    ctx.clock.advance(Duration::from_secs(1));
    meta.fenced_assign_sandbox(dead, 0, None, None)
        .await
        .unwrap();
    let after = meta.get_session(dead).await.unwrap();
    assert_eq!(after.first_active_at, Some(started));
    assert_eq!(after.terminated_at, Some(ended));
    assert!(!meta
        .sessions_due_for_teardown(ended)
        .await
        .unwrap()
        .contains(&dead));

    // `fenced_transition_session_with_events`: the destroy op's completed.
    let completed = create(3, true).await;
    meta.fenced_transition_session_with_events(
        completed,
        0,
        SessionState::Completed,
        BindingDisposition::Detach,
        &[],
    )
    .await
    .unwrap()
    .expect("fence holds");
    assert!(!held(completed).await, "completed");

    // `teleport_settle`: a failed teleport that leaves the session dead.
    let req = teleport_admission_fixture_with(ctx, |sid| Some(sealed(sid, 4))).await;
    let row = admit_teleport(ctx, req).await;
    assert!(held(row.session_id).await);
    assert!(meta
        .teleport_settle(
            row.id,
            0,
            TeleportSettle {
                error: "lost".into(),
                session: Some(SessionState::Dead),
                entomb_source: false,
            },
        )
        .await
        .unwrap());
    assert_eq!(
        meta.get_session(row.session_id).await.unwrap().status,
        SessionState::Dead
    );
    assert!(!held(row.session_id).await, "teleport settled dead");

    let cascaded = create(5, false).await;
    meta.delete_pending_session(cascaded).await.unwrap();
    assert!(!held(cascaded).await, "deleted row");
}

fn credential_values_write_set(
    sid: SessionId,
    values: Option<engram_core::types::SessionSecrets>,
) -> engram_core::traits::metadata::SessionCreateWriteSet {
    engram_core::traits::metadata::SessionCreateWriteSet {
        managed_boot_selection: None,
        managed_initial_prompt: None,
        managed_creation: None,
        mcp_policy: None,
        session_id: sid,
        spec: spec("conf:egress-values"),
        mem_budget_mib: 1024,
        cpu_budget_vcpus: 1,
        sealed_secrets: None,
        sealed_credential_values: values,
        capabilities: Vec::new(),
        integration_policy_json: None,
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            Vec::new(),
            None,
            None,
            Vec::new(),
        ),
        oauth_binding: None,
        labels: Default::default(),
    }
}

/// Transition legality: illegal edges are Conflict, transitions return
/// the PREVIOUS state, terminal states have no exits, missing rows are
/// NotFound.
async fn session_lifecycle(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta.create_session(spec("conf:lifecycle")).await.unwrap();
    let s = meta.get_session(id).await.unwrap();
    assert_eq!(s.status, SessionState::Pending);

    // Pending -> Active is illegal.
    let err = meta
        .transition_session(id, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::Conflict(_)), "got {err:?}");

    // Pending -> Failed is legal and returns the previous state.
    let prev = meta
        .transition_session(id, SessionState::Failed, BindingDisposition::Detach)
        .await
        .unwrap();
    assert_eq!(prev, SessionState::Pending);

    // Terminal: no exits.
    let err = meta
        .transition_session(id, SessionState::Queued, BindingDisposition::Detach)
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::Conflict(_)));

    let id = meta.create_session(spec("conf:unreachable")).await.unwrap();
    meta.transition_session_created(id, engram_core::SandboxId::new())
        .await
        .unwrap();
    meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();
    let started = ctx.clock.now_utc();
    let cutoff = started - chrono::Duration::hours(1);
    assert!(!meta
        .sessions_due_for_teardown(cutoff)
        .await
        .unwrap()
        .contains(&id));
    meta.transition_session(id, SessionState::Unreachable, BindingDisposition::Retain)
        .await
        .unwrap();
    assert!(meta
        .sessions_due_for_teardown(cutoff)
        .await
        .unwrap()
        .contains(&id));
    ctx.clock.advance(Duration::from_secs(1));
    meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();
    assert_eq!(
        meta.get_session(id).await.unwrap().first_active_at,
        Some(started)
    );
    assert!(!meta
        .sessions_due_for_teardown(cutoff)
        .await
        .unwrap()
        .contains(&id));

    // Missing row.
    let err = meta
        .transition_session(
            SessionId::new(),
            SessionState::Failed,
            BindingDisposition::Detach,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::NotFound));
}

/// #896 / ADR 0090 addendum: the BindingDisposition contract — checked
/// identically by both stores, under the same lock as state legality.
async fn binding_disposition_contract(ctx: &Ctx) {
    let meta = &ctx.meta;
    // A bound row: create -> Created (transition_session_created binds).
    let id = meta.create_session(spec("conf:disposition")).await.unwrap();
    let sb = engram_core::SandboxId::new();
    meta.transition_session_created(id, sb).await.unwrap();
    meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();

    // (1) Retain into a forbidden target on a bound row => Conflict, and
    // NOTHING committed (state and binding unchanged).
    let err = meta
        .transition_session(id, SessionState::Failed, BindingDisposition::Retain)
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::Conflict(_)), "got {err:?}");
    let s = meta.get_session(id).await.unwrap();
    assert_eq!(s.status, SessionState::Active);
    assert_eq!(s.sandbox_id, Some(sb));

    // (4) RequireUnbound on a bound row => Conflict; on an unbound row it
    // holds (checked further below on the evacuating->idle residue path).
    let err = meta
        .transition_session(
            id,
            SessionState::Evacuating,
            BindingDisposition::RequireUnbound,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::Conflict(_)), "got {err:?}");

    // (3) The residue lane: Evacuating retains; Retain -> Idle keeps the
    // binding (the ONE authorized bound-Idle arrival).
    meta.transition_session(id, SessionState::Evacuating, BindingDisposition::Retain)
        .await
        .unwrap();
    let prev = meta
        .transition_session(id, SessionState::Idle, BindingDisposition::Retain)
        .await
        .unwrap();
    assert_eq!(prev, SessionState::Evacuating);
    let s = meta.get_session(id).await.unwrap();
    assert_eq!(s.status, SessionState::Idle);
    assert_eq!(s.sandbox_id, Some(sb), "the residue retains the binding");

    // (2) Detach into a terminal clears the binding in the SAME write and
    // returns the previous state.
    let prev = meta
        .transition_session(id, SessionState::Dead, BindingDisposition::Detach)
        .await
        .unwrap();
    assert_eq!(prev, SessionState::Idle);
    let s = meta.get_session(id).await.unwrap();
    assert_eq!(s.status, SessionState::Dead);
    assert_eq!(s.sandbox_id, None, "Detach clears atomically with the flip");

    // (5) The fenced variants: same contract under a matching epoch; a
    // fenced-out write leaves state AND binding untouched.
    let id2 = meta
        .create_session(spec("conf:disposition-fenced"))
        .await
        .unwrap();
    let sb2 = engram_core::SandboxId::new();
    meta.transition_session_created(id2, sb2).await.unwrap();
    let epoch = {
        // Claim an op to establish a real epoch (the fenced predicate).
        let out = meta
            .op_enqueue_and_claim(id2, OpKind::Resume, serde_json::json!({}), None, "conf-pod")
            .await
            .unwrap();
        match out {
            EnqueueOutcome::Claimed(op) => op.epoch.unwrap(),
            other => panic!("expected a claim, got {other:?}"),
        }
    };
    let err = meta
        .fenced_transition_session(
            id2,
            epoch,
            SessionState::Completed,
            BindingDisposition::Retain,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::Conflict(_)), "got {err:?}");
    let fenced = meta
        .fenced_transition_session(
            id2,
            epoch + 1,
            SessionState::Active,
            BindingDisposition::Detach,
        )
        .await
        .unwrap();
    assert!(fenced.is_none(), "stale epoch is a silent stop");
    let s = meta.get_session(id2).await.unwrap();
    assert_eq!(
        s.sandbox_id,
        Some(sb2),
        "a fenced-out write leaves the binding"
    );
    let prev = meta
        .fenced_transition_session(id2, epoch, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();
    assert_eq!(prev, Some(SessionState::Created));
    let prev = meta
        .fenced_transition_session_with_events(
            id2,
            epoch,
            SessionState::Completed,
            BindingDisposition::Detach,
            &[("status_changed".to_string(), serde_json::json!({}))],
        )
        .await
        .unwrap();
    assert!(prev.is_some());
    let s = meta.get_session(id2).await.unwrap();
    assert_eq!(s.status, SessionState::Completed);
    assert_eq!(s.sandbox_id, None);
}

/// The dead-host straggler listing returns only HostLost sessions.
async fn list_host_lost_sessions(ctx: &Ctx) {
    let meta = &ctx.meta;
    let stranded = meta
        .create_session(spec("conf:host-lost-straggler"))
        .await
        .unwrap();
    let other = meta
        .create_session(spec("conf:not-host-lost"))
        .await
        .unwrap();

    meta.transition_session(stranded, SessionState::Created, BindingDisposition::Retain)
        .await
        .unwrap();
    meta.transition_session(stranded, SessionState::HostLost, BindingDisposition::Retain)
        .await
        .unwrap();

    let listed = meta.list_host_lost_sessions().await.unwrap();
    assert!(listed.iter().any(|session| session.id == stranded));
    assert!(!listed.iter().any(|session| session.id == other));
}

/// `terminate_session` picks the terminal target for the current state,
/// drives the (row-locked) transition, and is idempotent once terminal;
/// `notify_session_delta` is a best-effort ephemeral fan-out. Both stores
/// must agree (ADR 0098 D4) — Sim overrides the trait defaults rather than
/// silently inheriting them.
async fn terminate_and_delta(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta.create_session(spec("conf:terminate")).await.unwrap();
    meta.transition_session(id, SessionState::Created, BindingDisposition::Retain)
        .await
        .unwrap();
    meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();

    // Best-effort delta fan-out never errors on a live store.
    meta.notify_session_delta(id, &serde_json::json!({"chunk": "hi"}))
        .await
        .unwrap();

    // Active is non-terminal: terminate routes to Completed and reports
    // the honest (prev, target) pair.
    let outcome = meta.terminate_session(id).await.unwrap();
    assert_eq!(
        outcome,
        Some((SessionState::Active, SessionState::Completed))
    );
    assert_eq!(
        meta.get_session(id).await.unwrap().status,
        SessionState::Completed
    );

    // Idempotent once terminal.
    assert_eq!(meta.terminate_session(id).await.unwrap(), None);

    // Missing row surfaces NotFound (not a silent None).
    let err = meta.terminate_session(SessionId::new()).await.unwrap_err();
    assert!(matches!(err, MetaError::NotFound));
}

/// `fc_snapshot_version_for_host` reads `hosts.capabilities.fc_snapshot_version`
/// off the active-host scan: present when the host reported one, `None` for a
/// host with no version and for an unknown host. Both stores must agree
/// (ADR 0098 D4).
async fn host_fc_snapshot_version(ctx: &Ctx) {
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let with_ver = HostId::new();
    let without_ver = HostId::new();

    let mut rec = host_record(with_ver, "conf-fcver", now);
    rec.capabilities.fc_snapshot_version = Some("v10.0.0".to_string());
    meta.upsert_host(rec).await.unwrap();
    meta.upsert_host(host_record(without_ver, "conf-nofcver", now))
        .await
        .unwrap();

    assert_eq!(
        meta.fc_snapshot_version_for_host(with_ver).await.unwrap(),
        Some("v10.0.0".to_string())
    );
    assert_eq!(
        meta.fc_snapshot_version_for_host(without_ver)
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        meta.fc_snapshot_version_for_host(HostId::new())
            .await
            .unwrap(),
        None
    );
}

/// FIFO by queued_at; the queue drains oldest-first. Sessions enter the
/// queue via the REAL enqueue path (`reserve_and_persist_create` with no
/// candidates), which stamps `queue_origin` + `queued_at`.
async fn queue_fifo(ctx: &Ctx) {
    let meta = &ctx.meta;
    let enqueue = |sid: SessionId| engram_core::traits::metadata::SessionCreateWriteSet {
        managed_boot_selection: None,
        managed_initial_prompt: None,
        managed_creation: None,
        mcp_policy: None,
        session_id: sid,
        spec: spec("conf:q"),
        mem_budget_mib: 1024,
        cpu_budget_vcpus: 1,
        sealed_secrets: None,
        sealed_credential_values: None,
        capabilities: Vec::new(),
        integration_policy_json: None,
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            Vec::new(),
            None,
            None,
            Vec::new(),
        ),
        oauth_binding: None,
        labels: Default::default(),
    };
    // No candidate hosts: both dispositions are Queued.
    let a = SessionId::new();
    assert_eq!(meta.get_session_workload(a).await.unwrap(), (None, None));
    let mut write = enqueue(a);
    write.runtime_spec.selected_harness = Some("example".into());
    write.runtime_spec.selected_skills.push("docs".into());
    let expected = write.runtime_spec.clone();
    let d = meta
        .reserve_and_persist_create(write, &[], 0)
        .await
        .unwrap();
    assert!(matches!(
        d,
        engram_core::traits::metadata::CreateDisposition::Queued
    ));
    assert_eq!(
        meta.get_session_workload(a).await.unwrap(),
        (Some(expected), Some("example".into()))
    );
    // Updating a runtime spec does not change the harness pinned at create.
    let updated = enqueue(a).runtime_spec;
    meta.put_session_runtime_spec(a, &updated).await.unwrap();
    assert_eq!(
        meta.get_session_workload(a).await.unwrap(),
        (Some(updated), Some("example".into()))
    );
    ctx.clock.advance(Duration::from_secs(5));
    let b = SessionId::new();
    let d = meta
        .reserve_and_persist_create(enqueue(b), &[], 0)
        .await
        .unwrap();
    assert!(matches!(
        d,
        engram_core::traits::metadata::CreateDisposition::Queued
    ));

    let q = meta.list_queued_sessions_fifo().await.unwrap();
    let ids: Vec<SessionId> = q.iter().map(|r| r.session.id).collect();
    assert_eq!(ids, vec![a, b], "FIFO must be oldest-first");
    assert!(q[0].queued_at < q[1].queued_at);
    assert!(q
        .iter()
        .all(|r| matches!(r.origin, engram_core::types::session::QueueOrigin::Create)));

    // The D4 finding, now guarded: a BARE transition_session(_, Queued)
    // (FSM-legal from Pending) stamps the queue columns, so the fifo
    // list decodes it instead of erroring on NULL queue_origin.
    ctx.clock.advance(Duration::from_secs(5));
    let c = meta.create_session(spec("conf:q")).await.unwrap();
    meta.transition_session(c, SessionState::Queued, BindingDisposition::Detach)
        .await
        .unwrap();
    let q = meta.list_queued_sessions_fifo().await.unwrap();
    let ids: Vec<SessionId> = q.iter().map(|r| r.session.id).collect();
    assert_eq!(ids, vec![a, b, c], "bare-transitioned session joins FIFO");
    assert!(matches!(
        q[2].origin,
        engram_core::types::session::QueueOrigin::Create
    ));
    assert!(
        q[1].queued_at < q[2].queued_at,
        "queued_at stamped at flip time"
    );
}

/// ADR 0116 A-D1..D4: the host binding lease — register replaces + bumps
/// the epoch + ends a handoff; heartbeat renews with GREATEST and never
/// demotes a handoff; handoff keeps the max deadline; the expiry list
/// treats a NULL lease as expired (no lease ⇒ no shield), ignores
/// cordons, and excludes future handoffs; `renew_host_lease` (the
/// durable probe-rescue) GREATEST-extends, promotes `none`→`active`,
/// never demotes a handoff, and refuses dead/unknown rows.
async fn host_binding_lease(ctx: &Ctx) {
    let meta = &ctx.meta;
    let ttl = chrono::Duration::seconds(45);
    let host = HostId::new();

    let fetch = |meta: std::sync::Arc<dyn MetadataStore>, host: HostId| async move {
        meta.list_active_hosts()
            .await
            .unwrap()
            .into_iter()
            .find(|h| h.id == host)
            .expect("host row")
    };

    // Register: deadline replaced, Active, epoch 1.
    let t0 = ctx.clock.now_utc();
    let mut rec = host_record(host, "lease-host", t0);
    rec.lease_expires_at = Some(t0 + ttl);
    meta.upsert_host(rec.clone()).await.unwrap();
    let row = fetch(meta.clone(), host).await;
    assert_eq!(row.lease_expires_at, Some(t0 + ttl));
    assert_eq!(row.lease_state, HostLeaseState::Active);
    assert_eq!(row.lease_epoch, 1);

    // Heartbeat renew extends (GREATEST over a later target).
    ctx.clock.advance(Duration::from_secs(10));
    let t1 = ctx.clock.now_utc();
    let mut hb = heartbeat_fixture();
    hb.lease_renew_until = Some(t1 + ttl);
    meta.touch_host_heartbeat(host, hb.clone()).await.unwrap();
    let row = fetch(meta.clone(), host).await;
    assert_eq!(row.lease_expires_at, Some(t1 + ttl), "renew extends");
    assert_eq!(row.lease_state, HostLeaseState::Active);

    // Handoff: max deadline, state flips; a later racing heartbeat renew
    // must neither shrink the deadline nor demote the state.
    let handoff_until = t1 + chrono::Duration::seconds(600);
    assert!(meta.begin_host_handoff(host, handoff_until).await.unwrap());
    let mut hb2 = heartbeat_fixture();
    hb2.lease_renew_until = Some(t1 + ttl);
    meta.touch_host_heartbeat(host, hb2).await.unwrap();
    let row = fetch(meta.clone(), host).await;
    assert_eq!(
        row.lease_expires_at,
        Some(handoff_until),
        "a predecessor's racing heartbeat never shrinks a handoff deadline"
    );
    assert_eq!(
        row.lease_state,
        HostLeaseState::Handoff,
        "a heartbeat never demotes a declared handoff"
    );
    // Repeated handoff with an EARLIER deadline keeps the max.
    assert!(meta
        .begin_host_handoff(host, t1 + chrono::Duration::seconds(60))
        .await
        .unwrap());
    let row = fetch(meta.clone(), host).await;
    assert_eq!(row.lease_expires_at, Some(handoff_until));

    // Successor register: REPLACES the (longer) handoff deadline —
    // successor presence ends the handoff — Active, epoch 2.
    ctx.clock.advance(Duration::from_secs(20));
    let t2 = ctx.clock.now_utc();
    let mut rec2 = host_record(host, "lease-host", t2);
    rec2.lease_expires_at = Some(t2 + ttl);
    meta.upsert_host(rec2).await.unwrap();
    let row = fetch(meta.clone(), host).await;
    assert_eq!(row.lease_expires_at, Some(t2 + ttl), "register replaces");
    assert_eq!(row.lease_state, HostLeaseState::Active);
    assert_eq!(row.lease_epoch, 2);

    // Expiry list: a NULL-lease ready row is a candidate IMMEDIATELY
    // (no lease ⇒ no shield), cordoned or not; a leased host is
    // shielded until its deadline.
    let unleased = HostId::new();
    meta.upsert_host(host_record(unleased, "unleased-host", t2))
        .await
        .unwrap();
    meta.set_host_cordon(
        unleased,
        Some(engram_core::types::host::CordonOwner::Admin),
        None,
    )
    .await
    .unwrap();
    let expired: Vec<HostId> = meta
        .list_lease_expired_hosts()
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert!(
        expired.contains(&unleased),
        "a NULL lease reads as expired; cordon grants no shield"
    );
    assert!(!expired.contains(&host), "live lease shields");

    // The durable probe-rescue: renew writes the unleased host's FIRST
    // lease (`none` → `active`) and takes it off the candidate list.
    assert!(meta.renew_host_lease(unleased, t2 + ttl).await.unwrap());
    let row = fetch(meta.clone(), unleased).await;
    assert_eq!(row.lease_expires_at, Some(t2 + ttl));
    assert_eq!(row.lease_state, HostLeaseState::Active);
    let expired = meta.list_lease_expired_hosts().await.unwrap();
    assert!(expired.is_empty(), "rescue shields: {expired:?}");

    ctx.clock.advance(Duration::from_secs(46));
    let expired: Vec<HostId> = meta
        .list_lease_expired_hosts()
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert!(
        expired.contains(&host),
        "leased host expires at its deadline"
    );
    assert!(expired.contains(&unleased), "rescue expires at its TTL");

    // A future handoff shields a host from the expiry list, and a
    // racing rescue with an earlier deadline never shrinks it.
    let t3 = ctx.clock.now_utc();
    let handoff_shield = t3 + chrono::Duration::seconds(600);
    assert!(meta.begin_host_handoff(host, handoff_shield).await.unwrap());
    assert!(meta.renew_host_lease(host, t3 + ttl).await.unwrap());
    let row = fetch(meta.clone(), host).await;
    assert_eq!(
        row.lease_expires_at,
        Some(handoff_shield),
        "a rescue never shrinks a handoff deadline"
    );
    assert_eq!(
        row.lease_state,
        HostLeaseState::Handoff,
        "a rescue never demotes a declared handoff"
    );
    let expired: Vec<HostId> = meta
        .list_lease_expired_hosts()
        .await
        .unwrap()
        .into_iter()
        .map(|h| h.id)
        .collect();
    assert!(
        !expired.contains(&host),
        "handoff shields until its deadline"
    );

    // Handoff and rescue on an unknown host: false. On a dead host: false.
    assert!(!meta.begin_host_handoff(HostId::new(), t3).await.unwrap());
    assert!(!meta
        .renew_host_lease(HostId::new(), t3 + ttl)
        .await
        .unwrap());
    meta.set_host_status(unleased, HostStatus::Dead)
        .await
        .unwrap();
    assert!(!meta.begin_host_handoff(unleased, t3).await.unwrap());
    assert!(!meta.renew_host_lease(unleased, t3 + ttl).await.unwrap());
}

/// ADR 0116 A-D5: sandbox tombstones — the bulk orphan writes one per
/// cleared binding in the SAME transaction; `record_sandbox_tombstone`
/// is idempotent; `ack_sandbox_tombstones_by_absence` deletes exactly
/// the rows whose sandbox left the host's reported running set.
async fn sandbox_tombstones(ctx: &Ctx) {
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let host = HostId::new();
    meta.upsert_host(host_record(host, "tomb-host", now))
        .await
        .unwrap();

    // A bound session on the host; the bulk orphan must entomb its
    // sandbox in-tx.
    let sid = meta.create_session(spec("conf:tombstone")).await.unwrap();
    meta.assign_session_host(sid, Some(host)).await.unwrap();
    let sb = engram_core::SandboxId::new();
    meta.transition_session_created(sid, sb).await.unwrap();
    let affected = meta.mark_host_dead_if_lease_expired(host).await.unwrap();
    assert_eq!(affected.len(), 1);
    assert_eq!(
        meta.sandbox_tombstones_for_host(host).await.unwrap(),
        vec![sb],
        "the bulk orphan writes a tombstone per cleared binding"
    );

    // Idempotent re-record + a second, session-less tombstone.
    meta.record_sandbox_tombstone(host, sb, Some(sid))
        .await
        .unwrap();
    let sb2 = engram_core::SandboxId::new();
    meta.record_sandbox_tombstone(host, sb2, None)
        .await
        .unwrap();
    let mut listed = meta.sandbox_tombstones_for_host(host).await.unwrap();
    listed.sort();
    let mut expected = vec![sb, sb2];
    expected.sort();
    assert_eq!(listed, expected);

    // Ack-by-absence: a sandbox STILL in the running set keeps its row;
    // one absent from it is acked (deleted).
    let acked = meta
        .ack_sandbox_tombstones_by_absence(host, &[sb])
        .await
        .unwrap();
    assert_eq!(acked, vec![sb2], "only the absent sandbox is acked");
    assert_eq!(
        meta.sandbox_tombstones_for_host(host).await.unwrap(),
        vec![sb]
    );
    let acked = meta
        .ack_sandbox_tombstones_by_absence(host, &[])
        .await
        .unwrap();
    assert_eq!(acked, vec![sb]);
    assert!(meta
        .sandbox_tombstones_for_host(host)
        .await
        .unwrap()
        .is_empty());

    // Unknown host: nothing outstanding, nothing acked.
    assert!(meta
        .sandbox_tombstones_for_host(HostId::new())
        .await
        .unwrap()
        .is_empty());

    // ADR 0116 A5 rebind-supersede: rebinding a session onto a fresh
    // sandbox entombs the superseded one in the same write.
    let sid2 = meta.create_session(spec("conf:rebind")).await.unwrap();
    meta.assign_session_host(sid2, Some(host)).await.unwrap();
    let old_sb = engram_core::SandboxId::new();
    meta.transition_session_created(sid2, old_sb).await.unwrap();
    let new_sb = engram_core::SandboxId::new();
    meta.rebind_session_guarded(sid2, host, new_sb, Some(Some(old_sb)), &[])
        .await
        .unwrap();
    assert!(
        meta.sandbox_tombstones_for_host(host)
            .await
            .unwrap()
            .contains(&old_sb),
        "a rebind entombs the superseded binding"
    );
    meta.ack_sandbox_tombstones_by_absence(host, &[])
        .await
        .unwrap();

    // ADR 0116 A5 lost-destroy leftover: a running sandbox NO session
    // binds is sighted, spared inside the grace, and entombed once the
    // sighting is stable past it; a BOUND running sandbox never is.
    let ghost = engram_core::SandboxId::new();
    let entombed = meta
        .entomb_stably_unbound(host, &[ghost, new_sb], 30)
        .await
        .unwrap();
    assert!(entombed.is_empty(), "a fresh sighting is inside the grace");
    ctx.clock.advance(Duration::from_secs(31));
    let entombed = meta
        .entomb_stably_unbound(host, &[ghost, new_sb], 30)
        .await
        .unwrap();
    assert_eq!(
        entombed,
        vec![ghost],
        "stably unbound graduates; bound never"
    );
    assert!(meta
        .sandbox_tombstones_for_host(host)
        .await
        .unwrap()
        .contains(&ghost));
    // A sighting whose sandbox becomes bound (or leaves the set) is
    // pruned — it must NOT graduate later from a stale stamp.
    let late_bind = engram_core::SandboxId::new();
    let none = meta
        .entomb_stably_unbound(host, &[late_bind], 30)
        .await
        .unwrap();
    assert!(none.is_empty());
    let sid3 = meta.create_session(spec("conf:latebind")).await.unwrap();
    meta.assign_session_host(sid3, Some(host)).await.unwrap();
    meta.transition_session_created(sid3, late_bind)
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(31));
    let none = meta
        .entomb_stably_unbound(host, &[late_bind], 30)
        .await
        .unwrap();
    assert!(
        none.is_empty(),
        "a now-bound sandbox is pruned, never entombed"
    );

    // A capture VM is intentionally not bound to a session. Its live
    // capture-job assignment protects the host's unbound sandboxes from
    // the lost-destroy sweep until the job becomes terminal.
    let capture_host = HostId::new();
    meta.upsert_host(host_record(
        capture_host,
        "capture-tomb-host",
        ctx.clock.now_utc(),
    ))
    .await
    .unwrap();
    let capture_parent = meta
        .create_or_get_enable_job("conf:tombstone:capture", None, &ImageConfig::default())
        .await
        .unwrap()
        .id;
    let capture = meta
        .insert_capture_job(new_capture(capture_parent))
        .await
        .unwrap();
    let capture = meta
        .place_capture_job(capture.id, &[capture_host])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(capture.host_id, Some(capture_host));
    let capture_sb = engram_core::SandboxId::new();
    assert!(meta
        .entomb_stably_unbound(capture_host, &[capture_sb], 30)
        .await
        .unwrap()
        .is_empty());
    ctx.clock.advance(Duration::from_secs(31));
    assert!(meta
        .entomb_stably_unbound(capture_host, &[capture_sb], 30)
        .await
        .unwrap()
        .is_empty());
    assert!(!meta
        .sandbox_tombstones_for_host(capture_host)
        .await
        .unwrap()
        .contains(&capture_sb));

    assert!(meta
        .record_capture_job_report(&CaptureJobReport {
            job_id: capture.id,
            epoch: capture.epoch,
            stage: CaptureJobStage::Done,
            progress: None,
            fc_snapshot_version: None,
            terminal: Some(CaptureTerminalReport::Done {
                result_bincode: bincode::serialize(&capture_result_fixture()).unwrap(),
            }),
        })
        .await
        .unwrap());
    assert!(meta
        .entomb_stably_unbound(capture_host, &[capture_sb], 30)
        .await
        .unwrap()
        .is_empty());
    ctx.clock.advance(Duration::from_secs(31));
    assert_eq!(
        meta.entomb_stably_unbound(capture_host, &[capture_sb], 30)
            .await
            .unwrap(),
        vec![capture_sb],
        "capture VM cleanup resumes after the job becomes terminal"
    );
}

/// Dead-host lease: acquire, contest, claimant-guarded release, stale
/// takeover.
async fn dead_host_lease(ctx: &Ctx) {
    let meta = &ctx.meta;
    let host = HostId::new();
    let stale = Duration::from_secs(180);

    assert!(meta
        .try_acquire_dead_host_lease(host, "pod-a", stale)
        .await
        .unwrap());
    // Contested while live.
    assert!(!meta
        .try_acquire_dead_host_lease(host, "pod-b", stale)
        .await
        .unwrap());
    // Wrong-claimant release is a guarded no-op.
    meta.release_dead_host_lease(host, "pod-b").await.unwrap();
    assert!(!meta
        .try_acquire_dead_host_lease(host, "pod-b", stale)
        .await
        .unwrap());
    // Stale takeover.
    ctx.clock.advance(Duration::from_secs(181));
    assert!(meta
        .try_acquire_dead_host_lease(host, "pod-b", stale)
        .await
        .unwrap());
    // Right-claimant release frees it.
    meta.release_dead_host_lease(host, "pod-b").await.unwrap();
    assert!(meta
        .try_acquire_dead_host_lease(host, "pod-c", stale)
        .await
        .unwrap());
}

/// A fixed-cadence wait requeues like a backoff and gives back the
/// attempt the claim counted; a stale epoch writes nothing.
async fn op_requeue_wait_refunds_the_attempt(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:ops-wait")).await.unwrap();
    let EnqueueOutcome::Claimed(op) = meta
        .op_enqueue_and_claim(sid, OpKind::Teleport, serde_json::json!({}), None, "pod-a")
        .await
        .unwrap()
    else {
        panic!("first op must be Claimed")
    };
    assert_eq!(op.attempts, 1);
    let epoch = op.epoch.unwrap();
    assert!(!meta
        .op_requeue_wait(op.id, epoch + 99, Duration::from_secs(1), "wait")
        .await
        .unwrap());
    for _ in 0..3 {
        let claimed = meta.op_get(op.id).await.unwrap().expect("op row");
        assert_eq!(claimed.state, OpState::Running);
        assert!(meta
            .op_requeue_wait(
                op.id,
                claimed.epoch.unwrap(),
                Duration::from_secs(1),
                "wait"
            )
            .await
            .unwrap());
        let queued = meta.op_get(op.id).await.unwrap().expect("op row");
        assert_eq!(queued.state, OpState::Queued);
        assert_eq!(queued.attempts, 0, "the wait spends no attempt");
        assert!(meta.op_claim_head(sid, "pod-a").await.unwrap().is_none());
        ctx.clock.advance(Duration::from_secs(2));
        let again = meta
            .op_claim_head(sid, "pod-a")
            .await
            .unwrap()
            .expect("due after the wait");
        assert_eq!(again.attempts, 1);
    }
    let claimed = meta.op_get(op.id).await.unwrap().expect("op row");
    assert!(meta
        .op_requeue_with_backoff(op.id, claimed.epoch.unwrap(), Duration::ZERO, "transient")
        .await
        .unwrap());
    let again = meta
        .op_claim_head(sid, "pod-a")
        .await
        .unwrap()
        .expect("due");
    assert_eq!(again.attempts, 2, "a failure keeps its attempt");
}

/// The op pipeline: claim epochs fence writes; requeue backoff gates
/// due-ness on the clock; reclaim bumps the epoch and fences out the
/// stalled claimant.
async fn ops_pipeline(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:ops")).await.unwrap();

    // Enqueue+claim: first is Claimed, second is Queued behind it.
    let first = meta
        .op_enqueue_and_claim(
            sid,
            OpKind::CreateBoot,
            serde_json::json!({}),
            None,
            "pod-a",
        )
        .await
        .unwrap();
    let EnqueueOutcome::Claimed(op1) = first else {
        panic!("first op must be Claimed, got {first:?}")
    };
    let second = meta
        .op_enqueue_and_claim(sid, OpKind::Resume, serde_json::json!({}), None, "pod-a")
        .await
        .unwrap();
    assert!(matches!(second, EnqueueOutcome::Queued(_)));

    // One-running: claim_head is a no-op while op1 runs.
    assert!(meta.op_claim_head(sid, "pod-b").await.unwrap().is_none());

    // Fencing: a wrong-epoch finish silently fails.
    let epoch1 = op1.epoch.unwrap();
    assert!(!meta
        .op_finish(op1.id, epoch1 + 99, OpState::Done, None)
        .await
        .unwrap());
    assert!(meta
        .op_finish(op1.id, epoch1, OpState::Done, None)
        .await
        .unwrap());

    // Head-claim the queued op; epoch strictly increases.
    let op2 = meta
        .op_claim_head(sid, "pod-b")
        .await
        .unwrap()
        .expect("due head");
    let epoch2 = op2.epoch.unwrap();
    assert!(epoch2 > epoch1, "claim must bump the fencing epoch");

    // Requeue with backoff: not due until the clock passes not_before.
    assert!(meta
        .op_requeue_with_backoff(op2.id, epoch2, Duration::from_secs(30), "transient")
        .await
        .unwrap());
    assert!(meta.op_claim_head(sid, "pod-b").await.unwrap().is_none());
    assert!(meta.op_due_sessions().await.unwrap().is_empty());
    ctx.clock.advance(Duration::from_secs(31));
    assert_eq!(meta.op_due_sessions().await.unwrap(), vec![sid]);
    let op2b = meta
        .op_claim_head(sid, "pod-b")
        .await
        .unwrap()
        .expect("due after backoff");
    assert_eq!(op2b.id, op2.id);
    assert_eq!(op2b.attempts, 2, "attempts survive the requeue");
    assert_eq!(op2b.state, OpState::Running);

    // Reclaim: stale heartbeat hands the op to a new claimant at a new
    // epoch; the old claimant's fenced writes now miss.
    let epoch2b = op2b.epoch.unwrap();
    ctx.clock.advance(Duration::from_secs(120));
    let reclaimed = meta
        .op_reclaim_stale(Duration::from_secs(60), "pod-c")
        .await
        .unwrap();
    assert_eq!(reclaimed.len(), 1);
    let op2c = &reclaimed[0];
    assert_eq!(op2c.id, op2.id);
    assert!(op2c.epoch.unwrap() > epoch2b);
    assert_eq!(
        op2c.state,
        OpState::Running,
        "reclaim re-stamps, never re-queues"
    );
    assert!(
        !meta.op_heartbeat(op2.id, epoch2b).await.unwrap(),
        "stale claimant fenced out"
    );
    assert!(meta
        .op_heartbeat(op2.id, op2c.epoch.unwrap())
        .await
        .unwrap());
}

/// The terminal op writes report whether they ended a row:
/// `op_cancel_queued` ends every queued op of the kind and no running
/// one; `op_cancel_by_id` ends only a queued row; `op_finish` ends only
/// a running row at its epoch.
async fn op_terminal_writes(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:op-terminal")).await.unwrap();
    let EnqueueOutcome::Claimed(running) = meta
        .op_enqueue_and_claim(sid, OpKind::Evict, serde_json::json!({}), None, "pod-a")
        .await
        .unwrap()
    else {
        panic!("first op must be Claimed")
    };
    let mut queued = Vec::new();
    for kind in [OpKind::Evict, OpKind::Evict, OpKind::Resume] {
        match meta
            .op_enqueue_and_claim(sid, kind, serde_json::json!({}), None, "pod-a")
            .await
            .unwrap()
        {
            EnqueueOutcome::Queued(op) => queued.push(op),
            other => panic!("ops behind a running op must queue, got {other:?}"),
        }
    }

    assert!(meta.op_cancel_queued(sid, OpKind::Evict).await.unwrap());
    assert!(
        !meta.op_cancel_queued(sid, OpKind::Evict).await.unwrap(),
        "nothing queued of the kind is left to cancel",
    );
    for op in &queued[..2] {
        let row = meta.op_get(op.id).await.unwrap().unwrap();
        assert_eq!(row.state, OpState::Cancelled);
    }
    let row = meta.op_get(running.id).await.unwrap().unwrap();
    assert_eq!(row.state, OpState::Running, "a running op is not cancelled");

    assert!(!meta.op_cancel_by_id(running.id).await.unwrap());
    assert!(meta.op_cancel_by_id(queued[2].id).await.unwrap());
    assert!(!meta.op_cancel_by_id(queued[2].id).await.unwrap());

    let epoch = running.epoch.unwrap();
    assert!(meta
        .op_finish(running.id, epoch, OpState::Failed, Some("conf"))
        .await
        .unwrap());
    assert!(
        !meta
            .op_finish(running.id, epoch, OpState::Done, None)
            .await
            .unwrap(),
        "a finished op is not finished again",
    );
    let row = meta.op_get(running.id).await.unwrap().unwrap();
    assert_eq!(row.state, OpState::Failed);
    assert_eq!(row.error.as_deref(), Some("conf"));
}

/// Issue #1314: `op_resume_failure_streak` counts terminally-failed
/// resume ops that recorded a side-effectful step (`restore`/`bind`/
/// `finish`), newer than the latest successful resume. Every clause is
/// pinned: the step filter (a routing arm's `dispatch`-step terminal
/// must not count), the `done` reset, the kind filter, and session
/// scoping.
async fn op_resume_failure_streak(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:streak")).await.unwrap();
    let other = meta
        .create_session(spec("conf:streak-other"))
        .await
        .unwrap();

    // Claim one resume op, record `step`, finish it at `state`.
    let run_resume = |step: &'static str, state: OpState| async move {
        let out = meta
            .op_enqueue_and_claim(sid, OpKind::Resume, serde_json::json!({}), None, "pod-a")
            .await
            .unwrap();
        let EnqueueOutcome::Claimed(op) = out else {
            panic!("nothing else runs; the claim must land, got {out:?}")
        };
        let epoch = op.epoch.unwrap();
        assert!(meta.op_record_step(op.id, epoch, step).await.unwrap());
        assert!(meta
            .op_finish(op.id, epoch, state, Some("conf"))
            .await
            .unwrap());
    };

    assert_eq!(meta.op_resume_failure_streak(sid).await.unwrap(), 0);

    // Two real restore-attempt failures count...
    run_resume("restore", OpState::Failed).await;
    assert_eq!(meta.op_resume_failure_streak(sid).await.unwrap(), 1);
    run_resume("bind", OpState::Failed).await;
    assert_eq!(meta.op_resume_failure_streak(sid).await.unwrap(), 2);

    // ...a dispatch-step terminal (a routing arm, no side effect) does
    // not...
    run_resume("dispatch", OpState::Failed).await;
    assert_eq!(meta.op_resume_failure_streak(sid).await.unwrap(), 2);

    // ...another kind's failure does not...
    {
        let out = meta
            .op_enqueue_and_claim(sid, OpKind::Deliver, serde_json::json!({}), None, "pod-a")
            .await
            .unwrap();
        let EnqueueOutcome::Claimed(op) = out else {
            panic!("deliver claim must land, got {out:?}")
        };
        let epoch = op.epoch.unwrap();
        assert!(meta.op_record_step(op.id, epoch, "drain").await.unwrap());
        assert!(meta
            .op_finish(op.id, epoch, OpState::Failed, Some("conf"))
            .await
            .unwrap());
        assert_eq!(meta.op_resume_failure_streak(sid).await.unwrap(), 2);
    }

    // ...and a successful resume RESETS the streak (the budget is
    // consecutive failure, not lifetime failure).
    run_resume("finish", OpState::Done).await;
    assert_eq!(meta.op_resume_failure_streak(sid).await.unwrap(), 0);

    // A fresh failure after the reset starts a new streak.
    run_resume("finish", OpState::Failed).await;
    assert_eq!(meta.op_resume_failure_streak(sid).await.unwrap(), 1);

    // Session scoping: the other session's streak is untouched.
    assert_eq!(meta.op_resume_failure_streak(other).await.unwrap(), 0);
}

/// `op_wake_queued_kind` makes every queued op of the kind due now and
/// reports the count (the NOTIFY rides a nonzero count in both stores).
/// The already-due case is the create-lane stranding regression: the
/// deliver op defers on the 1 s known-wait cadence while the boot runs
/// longer, so it is usually ALREADY due when the active-flip /
/// harness_idle wake fires — the pre-fix `not_before > now` guard
/// matched zero rows there, skipped the NOTIFY, and stranded the
/// create-time prompt on the executor's 5 s rescan.
async fn op_wake_queued_kind_counts_due_ops(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:wake")).await.unwrap();

    // Nothing queued → nothing to wake.
    assert_eq!(
        meta.op_wake_queued_kind(sid, OpKind::Deliver)
            .await
            .unwrap(),
        0
    );

    let claimed = match meta
        .op_enqueue_and_claim(sid, OpKind::Deliver, serde_json::json!({}), None, "pod-a")
        .await
        .unwrap()
    {
        EnqueueOutcome::Claimed(op) => op,
        other => panic!("expected Claimed, got {other:?}"),
    };
    // A running op is never woken.
    assert_eq!(
        meta.op_wake_queued_kind(sid, OpKind::Deliver)
            .await
            .unwrap(),
        0
    );

    // Backed off into the future → the wake pulls it due now.
    meta.op_requeue_with_backoff(
        claimed.id,
        claimed.epoch.unwrap(),
        Duration::from_secs(60),
        "wait",
    )
    .await
    .unwrap();
    assert!(meta.op_claim_head(sid, "pod-b").await.unwrap().is_none());
    assert_eq!(
        meta.op_wake_queued_kind(sid, OpKind::Deliver)
            .await
            .unwrap(),
        1
    );
    let rewoken = meta
        .op_claim_head(sid, "pod-b")
        .await
        .unwrap()
        .expect("woken op is immediately claimable");

    // ALREADY due (backoff elapsed, unclaimed) → still counted, never
    // moved later.
    meta.op_requeue_with_backoff(
        rewoken.id,
        rewoken.epoch.unwrap(),
        Duration::from_secs(1),
        "boot in progress",
    )
    .await
    .unwrap();
    ctx.clock.advance(Duration::from_secs(2));
    assert_eq!(
        meta.op_wake_queued_kind(sid, OpKind::Deliver)
            .await
            .unwrap(),
        1,
        "an already-due queued op is counted (the NOTIFY must fire)"
    );
    let head = meta
        .op_claim_head(sid, "pod-b")
        .await
        .unwrap()
        .expect("already-due op stays claimable");
    assert_eq!(head.id, claimed.id, "the deliver is still the due head");
}

/// Idempotency keys dedupe ACTIVE ops only — a terminal keyed row does
/// not burn the key.
/// ADR 0101 C (engrams review, #836 rounds 2+3): `op_latest_for_kind` —
/// the newest mint of a kind for the session, ANY state, ANY key. Two
/// properties are the point: TERMINAL rows stay visible (the dedup
/// index forgets them by design; the eviction scanner must see "a
/// capture already landed" without re-minting), and the read is
/// KEY-AGNOSTIC (the three post-capture paths mint under three
/// different keys — one of them under none at all).
async fn op_latest_for_kind_reads_terminal_mints(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:oplatest")).await.unwrap();
    assert!(
        meta.op_latest_for_kind(sid, OpKind::Evict)
            .await
            .unwrap()
            .is_none(),
        "no mints → None"
    );
    // A KEYLESS mint (the admin/evict_local shape) — must be visible.
    let EnqueueOutcome::Claimed(op) = meta
        .op_enqueue_and_claim(sid, OpKind::Evict, serde_json::json!({}), None, "pod-a")
        .await
        .unwrap()
    else {
        panic!("claimed")
    };
    assert!(meta
        .op_finish(op.id, op.epoch.unwrap(), OpState::Done, None)
        .await
        .unwrap());
    let latest = meta
        .op_latest_for_kind(sid, OpKind::Evict)
        .await
        .unwrap()
        .expect("a terminal, keyless mint is visible — that is the method's point");
    assert_eq!(latest.id, op.id);
    assert_eq!(latest.state, OpState::Done);
    assert!(
        latest.finished_at.is_some(),
        "finished_at stamps on finish (the scanner's grace check reads it)"
    );
    // A newer mint under a KEY (the descent shape) becomes the newest.
    let EnqueueOutcome::Claimed(op2) = meta
        .op_enqueue_and_claim(
            sid,
            OpKind::Evict,
            serde_json::json!({}),
            Some("evict-descend:42"),
            "pod-a",
        )
        .await
        .unwrap()
    else {
        panic!("descent mint claimed")
    };
    let latest = meta
        .op_latest_for_kind(sid, OpKind::Evict)
        .await
        .unwrap()
        .expect("still visible");
    assert_eq!(latest.id, op2.id, "newest mint wins, key or no key");
    // Kind + session isolation.
    assert!(meta
        .op_latest_for_kind(sid, OpKind::Resume)
        .await
        .unwrap()
        .is_none());
    let other = meta.create_session(spec("conf:oplatest-b")).await.unwrap();
    assert!(meta
        .op_latest_for_kind(other, OpKind::Evict)
        .await
        .unwrap()
        .is_none());
}

async fn ops_idempotency(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:idem")).await.unwrap();
    let first = meta
        .op_enqueue_and_claim(
            sid,
            OpKind::Evict,
            serde_json::json!({}),
            Some("k1"),
            "pod-a",
        )
        .await
        .unwrap();
    let EnqueueOutcome::Claimed(op) = first else {
        panic!("claimed")
    };
    let dup = meta
        .op_enqueue_and_claim(
            sid,
            OpKind::Evict,
            serde_json::json!({}),
            Some("k1"),
            "pod-a",
        )
        .await
        .unwrap();
    assert!(matches!(dup, EnqueueOutcome::Duplicate));
    assert!(meta
        .op_finish(op.id, op.epoch.unwrap(), OpState::Done, None)
        .await
        .unwrap());
    let again = meta
        .op_enqueue_and_claim(
            sid,
            OpKind::Evict,
            serde_json::json!({}),
            Some("k1"),
            "pod-a",
        )
        .await
        .unwrap();
    assert!(
        matches!(again, EnqueueOutcome::Claimed(_)),
        "terminal keyed row must not burn the key: {again:?}"
    );
}

/// Fenced transition: epoch-mismatch is a SILENT None (never Conflict);
/// legality violations are Conflict (a caller bug, not a race).
async fn fenced_transition(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:fence")).await.unwrap();
    // Claim an op to establish a nonzero epoch.
    let EnqueueOutcome::Claimed(op) = meta
        .op_enqueue_and_claim(
            sid,
            OpKind::CreateBoot,
            serde_json::json!({}),
            None,
            "pod-a",
        )
        .await
        .unwrap()
    else {
        panic!("claimed")
    };
    let epoch = op.epoch.unwrap();

    assert!(meta
        .fenced_transition_session(
            sid,
            epoch + 1,
            SessionState::Failed,
            BindingDisposition::Detach
        )
        .await
        .unwrap()
        .is_none());
    let err = meta
        .fenced_transition_session(sid, epoch, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::Conflict(_)));
    let prev = meta
        .fenced_transition_session(sid, epoch, SessionState::Failed, BindingDisposition::Detach)
        .await
        .unwrap();
    assert_eq!(prev, Some(SessionState::Pending));
}

/// Atomic fenced transition + lifecycle events (the eviction event-loss
/// fix): a stale epoch or an illegal transition commits NOTHING — no
/// state flip, no events, no index burn; success lands the flip and the
/// events in order with contiguous indices. Both stores must agree.
async fn fenced_transition_with_events(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:fence-ev")).await.unwrap();
    let EnqueueOutcome::Claimed(op) = meta
        .op_enqueue_and_claim(sid, OpKind::Evict, serde_json::json!({}), None, "pod-a")
        .await
        .unwrap()
    else {
        panic!("claimed")
    };
    let epoch = op.epoch.unwrap();

    // Anchor the index sequence with a plain append, and bind a sandbox
    // so the success arm can prove the atomic detach.
    let baseline = meta
        .append_session_event(sid, "status_changed", serde_json::json!({"probe": true}))
        .await
        .unwrap();
    let sb = engram_core::SandboxId::new();
    // 0108: bind via the production fused path, never on a Pending row.
    meta.transition_session_created(sid, sb).await.unwrap();
    let events = vec![
        ("evicted".to_string(), serde_json::json!({"at": "t0"})),
        (
            "status_changed".to_string(),
            serde_json::json!({"to": "failed"}),
        ),
    ];

    // Stale epoch: silent None, nothing lands.
    assert!(meta
        .fenced_transition_session_with_events(
            sid,
            epoch + 1,
            SessionState::Failed,
            BindingDisposition::Detach,
            &events
        )
        .await
        .unwrap()
        .is_none());
    // Illegal transition (Created → Queued; Created → Idle became the
    // legal ADR 0116 B-D3 re-plan edge): Conflict, nothing lands.
    let err = meta
        .fenced_transition_session_with_events(
            sid,
            epoch,
            SessionState::Queued,
            BindingDisposition::Detach,
            &events,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::Conflict(_)));
    assert_eq!(
        meta.get_session(sid).await.unwrap().status,
        SessionState::Created,
        "rejected calls must not flip state",
    );
    let leaked = meta
        .list_session_events_since(sid, baseline, 100)
        .await
        .unwrap();
    assert!(
        leaked.is_empty(),
        "rejected calls must append nothing: {leaked:?}",
    );
    assert_eq!(
        meta.get_session(sid).await.unwrap().sandbox_id,
        Some(sb),
        "rejected calls must not detach",
    );

    // Matching epoch: the flip and both events land together, indices
    // contiguous with the baseline append.
    let (prev, idxs) = meta
        .fenced_transition_session_with_events(
            sid,
            epoch,
            SessionState::Failed,
            BindingDisposition::Detach,
            &events,
        )
        .await
        .unwrap()
        .expect("matching epoch must land");
    assert_eq!(prev, SessionState::Created);
    assert_eq!(idxs, vec![baseline + 1, baseline + 2]);
    let settled = meta.get_session(sid).await.unwrap();
    assert_eq!(settled.status, SessionState::Failed);
    assert_eq!(
        settled.sandbox_id, None,
        "detach_sandbox rides the same transaction as the flip",
    );
    let landed = meta
        .list_session_events_since(sid, baseline, 100)
        .await
        .unwrap();
    assert_eq!(landed.len(), 2, "exactly the two events: {landed:?}");
    assert_eq!(
        (landed[0].idx, landed[0].kind.as_str()),
        (baseline + 1, "evicted")
    );
    assert_eq!(
        (landed[1].idx, landed[1].kind.as_str()),
        (baseline + 2, "status_changed"),
    );
    assert_eq!(landed[1].payload, serde_json::json!({"to": "failed"}));
}

async fn evacuating_edges(ctx: &Ctx) {
    let sid = ctx
        .meta
        .create_session(spec("conf:evac-edge"))
        .await
        .unwrap();
    for state in [
        SessionState::Created,
        SessionState::Active,
        SessionState::Evacuating,
    ] {
        ctx.meta
            .transition_session(sid, state, BindingDisposition::Retain)
            .await
            .unwrap();
    }
    assert!(ctx
        .meta
        .transition_session(sid, SessionState::Queued, BindingDisposition::Retain)
        .await
        .is_err());
    ctx.meta
        .transition_session(sid, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();
}

/// Outbox: due-ness rides not_before on the shared clock; ack is
/// once-only; delivered rows can't be deleted as undelivered;
/// make_due (ADR 0108 A8) recalls exactly the waiting un-acked rows,
/// idempotently and without an attempts bump.
async fn outbox_flow(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:outbox")).await.unwrap();
    let now = ctx.clock.now_utc();
    let row = engram_core::types::outbox::OutboxRow {
        prompt_id: "p-1".into(),
        session_id: sid,
        kind: engram_core::types::outbox::OutboxKind::Prompt,
        payload: serde_json::json!({"text": "hi"}),
        created_at: now,
        attempts: 0,
        not_before: now,
        delivered_at: None,
        acked_at: None,
    };
    meta.outbox_enqueue(&row).await.unwrap();
    // Idempotent re-enqueue.
    meta.outbox_enqueue(&row).await.unwrap();
    assert_eq!(meta.outbox_due_sessions().await.unwrap(), vec![sid]);
    let due = meta.outbox_next_due(sid).await.unwrap().expect("due row");
    assert_eq!(due.prompt_id, "p-1");

    meta.outbox_mark_delivered("p-1", Duration::from_secs(20))
        .await
        .unwrap();
    assert!(
        meta.outbox_next_due(sid).await.unwrap().is_none(),
        "ack window gates redelivery"
    );
    // `outbox_get` fetches by id regardless of due-ness — the boot's
    // ADR 0108 A6 spawn-env peek and the edit/dequeue cores'
    // delivered-ness read both consume rows `outbox_next_due` cannot
    // see (deferred, delivered-unacked, any state). Unknown id → None.
    let peeked = meta
        .outbox_get("p-1")
        .await
        .unwrap()
        .expect("outbox_get sees the not-due row");
    assert_eq!(peeked.prompt_id, "p-1");
    assert!(peeked.delivered_at.is_some());
    assert!(peeked.acked_at.is_none());
    assert!(meta.outbox_get("p-nope").await.unwrap().is_none());
    ctx.clock.advance(Duration::from_secs(21));
    let redue = meta
        .outbox_next_due(sid)
        .await
        .unwrap()
        .expect("redelivery due");
    assert_eq!(redue.attempts, 1);

    // ADR 0052 (2026-08-20 correction): edit/dequeue match any UNACKED
    // row — a queued prompt's row stays delivered-but-unacked through a
    // running turn and is the durable copy a redelivery reads.
    assert!(
        meta.outbox_update_prompt_text("p-1", "edited-post-delivery")
            .await
            .unwrap(),
        "delivered-but-unacked row is editable"
    );
    assert_eq!(
        meta.outbox_next_due(sid).await.unwrap().unwrap().payload["text"],
        "edited-post-delivery",
        "a redelivery carries the post-delivery edit"
    );
    assert!(meta.outbox_ack("p-1").await.unwrap());
    assert!(!meta.outbox_ack("p-1").await.unwrap(), "ack is once-only");
    assert!(meta.outbox_next_due(sid).await.unwrap().is_none());
    assert!(
        !meta
            .outbox_update_prompt_text("p-1", "too late")
            .await
            .unwrap(),
        "acked row is immutable"
    );
    assert!(
        !meta.outbox_delete_unacked("p-1").await.unwrap(),
        "acked row not deletable"
    );

    // Dequeue of a delivered-but-unacked row deletes it — a withdrawn
    // prompt can never redeliver (the pre-correction arm refused here
    // and relied on the harness's memory-only queue, the silent-loss
    // window).
    let now = ctx.clock.now_utc();
    meta.outbox_enqueue(&engram_core::types::outbox::OutboxRow {
        prompt_id: "p-dq".into(),
        session_id: sid,
        kind: engram_core::types::outbox::OutboxKind::Prompt,
        payload: serde_json::json!({"text": "withdraw me"}),
        created_at: now,
        attempts: 0,
        not_before: now,
        delivered_at: None,
        acked_at: None,
    })
    .await
    .unwrap();
    meta.outbox_mark_delivered("p-dq", Duration::from_secs(20))
        .await
        .unwrap();
    assert!(
        meta.outbox_delete_unacked("p-dq").await.unwrap(),
        "delivered-but-unacked row is dequeueable"
    );
    ctx.clock.advance(Duration::from_secs(21));
    assert!(
        meta.outbox_next_due(sid).await.unwrap().is_none(),
        "a withdrawn prompt never redelivers"
    );

    // ADR 0108: `outbox_make_due` — the inverse of defer. Stage a
    // deferred row (p-2), a delivered-but-unacked row (p-3), and an
    // already-due row (p-4); p-1 above is acked. make_due must pull
    // exactly the two waiting rows, bump no `attempts`, and be a
    // no-op on a repeat call.
    let now = ctx.clock.now_utc();
    for (i, pid) in ["p-2", "p-3", "p-4"].iter().enumerate() {
        meta.outbox_enqueue(&engram_core::types::outbox::OutboxRow {
            prompt_id: (*pid).into(),
            session_id: sid,
            kind: engram_core::types::outbox::OutboxKind::Prompt,
            payload: serde_json::json!({"text": "hi"}),
            // Staggered so per-row assertions below can walk
            // next_due order deterministically on both stores.
            created_at: now + chrono::Duration::milliseconds(i as i64),
            attempts: 0,
            not_before: now,
            delivered_at: None,
            acked_at: None,
        })
        .await
        .unwrap();
    }
    meta.outbox_defer("p-2", Duration::from_secs(60))
        .await
        .unwrap(); // attempts -> 1
    meta.outbox_mark_delivered("p-3", Duration::from_secs(30))
        .await
        .unwrap(); // attempts -> 1
    assert_eq!(
        meta.outbox_make_due(sid).await.unwrap(),
        2,
        "make_due moves the deferred + the delivered-unacked row; not the due row, not the acked row"
    );
    assert_eq!(
        meta.outbox_make_due(sid).await.unwrap(),
        0,
        "idempotent: nothing left with a future not_before"
    );
    // Walk next_due (oldest created_at first): every row is due NOW
    // and make_due changed no `attempts`.
    for (pid, attempts) in [("p-2", 1), ("p-3", 1), ("p-4", 0)] {
        let due = meta.outbox_next_due(sid).await.unwrap().expect("due row");
        assert_eq!(due.prompt_id, pid);
        assert_eq!(due.attempts, attempts, "make_due must not bump attempts");
        assert!(meta.outbox_ack(pid).await.unwrap());
    }
    assert!(meta.outbox_next_due(sid).await.unwrap().is_none());
}

/// Snapshot durable head: monotonic by created_at over recoverable
/// rows; demoting the head re-points to the newest recoverable sibling.
async fn snapshot_durable_head(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:snap")).await.unwrap();
    let t0 = ctx.clock.now_utc();
    let s1 = SnapshotId::new();
    assert!(meta
        .record_snapshot(snapshot(s1, sid, t0, true))
        .await
        .unwrap());
    assert_eq!(meta.durable_head_snapshot(sid).await.unwrap(), Some(s1));

    ctx.clock.advance(Duration::from_secs(10));
    let t1 = ctx.clock.now_utc();
    let s2 = SnapshotId::new();
    assert!(meta
        .record_snapshot(snapshot(s2, sid, t1, true))
        .await
        .unwrap());
    assert_eq!(meta.durable_head_snapshot(sid).await.unwrap(), Some(s2));

    // An OLDER recoverable row must not regress the head.
    let s0 = SnapshotId::new();
    assert!(meta
        .record_snapshot(snapshot(s0, sid, t0 - chrono::Duration::seconds(5), true))
        .await
        .unwrap());
    assert_eq!(meta.durable_head_snapshot(sid).await.unwrap(), Some(s2));

    // Demote the head: re-points to the newest recoverable sibling.
    assert!(!meta
        .record_snapshot(snapshot(s2, sid, t1, false))
        .await
        .unwrap());
    assert_eq!(meta.durable_head_snapshot(sid).await.unwrap(), Some(s1));
}

/// Issue #777 honest-Dead: `latest_snapshot_for_session` returns the
/// newest snapshot row AND its `recoverable` flag faithfully — the
/// foundation the unified HostLost stage-2 predicate
/// (`dead_host::recovery_target`) keys on. Pin it across BOTH stores so
/// the "un-recoverable-only ⇒ Dead, recoverable ⇒ Idle" decision rests
/// on identical store semantics: a session whose ONLY (or latest)
/// snapshot is `recoverable=false` must NOT masquerade as recoverable.
async fn latest_snapshot_reports_recoverable_flag(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta
        .create_session(spec("conf:latest-snap-recoverable"))
        .await
        .unwrap();

    // No snapshot yet → None (a genuinely never-checkpointed session;
    // the predicate routes this to Dead only when there's also no
    // manifest, and never lies it into Idle).
    assert!(meta
        .latest_snapshot_for_session(sid)
        .await
        .unwrap()
        .is_none());

    // The only snapshot is un-recoverable (a torn/HEAD-failed capture):
    // the row exists, but `recoverable` is false. The honest predicate
    // must see false here, not "a snapshot exists".
    let t0 = ctx.clock.now_utc();
    let bad = SnapshotId::new();
    assert!(meta
        .record_snapshot(snapshot(bad, sid, t0, false))
        .await
        .unwrap());
    let latest = meta
        .latest_snapshot_for_session(sid)
        .await
        .unwrap()
        .expect("a snapshot row exists");
    assert_eq!(latest.id, bad);
    assert!(
        !latest.recoverable,
        "an un-recoverable snapshot must report recoverable=false — honest-Dead (#777) keys on it",
    );

    // A newer recoverable snapshot becomes the latest and reports true —
    // now the same session IS recoverable (routes to Idle).
    ctx.clock.advance(Duration::from_secs(10));
    let t1 = ctx.clock.now_utc();
    let good = SnapshotId::new();
    assert!(meta
        .record_snapshot(snapshot(good, sid, t1, true))
        .await
        .unwrap());
    let latest = meta
        .latest_snapshot_for_session(sid)
        .await
        .unwrap()
        .expect("a snapshot row exists");
    assert_eq!(
        latest.id, good,
        "the newest row (by created_at) is the latest"
    );
    assert!(
        latest.recoverable,
        "a recoverable snapshot must report recoverable=true — the Idle arm keys on it",
    );
}

/// Shard-scoped expiry: the `content_hash` range selects exactly its
/// shard, the grace cutoff still applies inside it, and the limit caps
/// the page. This is what lets the promote pass hold only one shard
/// group's pin set instead of the whole thing.
async fn gc_candidates_shard_range(ctx: &Ctx) {
    let meta = &ctx.meta;
    let mut h00 = [0u8; 32];
    h00[0] = 0x00;
    h00[31] = 1;
    let mut h00b = [0u8; 32];
    h00b[0] = 0x00;
    h00b[31] = 2;
    let mut h7f = [0u8; 32];
    h7f[0] = 0x7f;
    let mut hff = [0u8; 32];
    hff[0] = 0xff;

    meta.upsert_chunk_gc_candidates(&[h00, h00b, h7f, hff])
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(100));
    let cutoff = ctx.clock.now_utc();

    let bounds = |shard: u8| -> (Vec<u8>, Vec<u8>) {
        let mut lo = vec![0u8; 32];
        lo[0] = shard;
        if shard == u8::MAX {
            (lo, vec![0xffu8; 33])
        } else {
            let mut hi = vec![0u8; 32];
            hi[0] = shard + 1;
            (lo, hi)
        }
    };

    // Shard 0x00 holds exactly its two hashes.
    let (lo, hi) = bounds(0x00);
    let mut got = meta
        .list_expired_gc_candidates_in_range(cutoff, &lo, &hi, 10)
        .await
        .unwrap();
    got.sort();
    assert_eq!(got, vec![h00, h00b], "the range selects only shard 0x00");

    // The LAST shard must not be truncated by an unrepresentable upper
    // bound — 0xff.. is where an off-by-one silently drops a whole shard.
    let (lo, hi) = bounds(0xff);
    let got = meta
        .list_expired_gc_candidates_in_range(cutoff, &lo, &hi, 10)
        .await
        .unwrap();
    assert_eq!(got, vec![hff], "shard 0xff is reachable, not clipped");

    // An empty shard yields nothing.
    let (lo, hi) = bounds(0x42);
    assert!(meta
        .list_expired_gc_candidates_in_range(cutoff, &lo, &hi, 10)
        .await
        .unwrap()
        .is_empty());

    // The grace cutoff still applies inside the range.
    let early = cutoff - chrono::Duration::seconds(150);
    let (lo, hi) = bounds(0x00);
    assert!(
        meta.list_expired_gc_candidates_in_range(early, &lo, &hi, 10)
            .await
            .unwrap()
            .is_empty(),
        "a cutoff before first_seen_at excludes the shard's rows"
    );

    // The limit caps the page, and pages come in key order: the next
    // page starts at the smallest key above the last hash returned.
    let (mut lo, hi) = bounds(0x00);
    let mut paged = Vec::new();
    loop {
        let page = meta
            .list_expired_gc_candidates_in_range(cutoff, &lo, &hi, 1)
            .await
            .unwrap();
        assert!(page.len() <= 1, "the limit caps the page");
        let Some(last) = page.last() else { break };
        lo = [last.as_slice(), &[0]].concat();
        paged.extend(page);
    }
    let mut sorted = vec![h00, h00b];
    sorted.sort();
    assert_eq!(paged, sorted, "key-ordered pages cover the shard once");
}

/// Past `exact_cap` the backlog stops being an exact count: a 22.7M-row
/// candidate table made the Storage surface's `count(*)` a 30s scan.
/// Below the cap the count is exact and says so; at or past it the store
/// returns an estimate no lower than the rows it counted, and says it is
/// not exact.
async fn gc_candidates_backlog_cap(ctx: &Ctx) {
    let meta = &ctx.meta;
    meta.upsert_chunk_gc_candidates(&[[1u8; 32], [2u8; 32], [3u8; 32]])
        .await
        .unwrap();
    assert_eq!(
        meta.count_gc_candidates(10).await.unwrap(),
        GcCandidateBacklog {
            count: 3,
            exact: true
        }
    );
    let capped = meta.count_gc_candidates(2).await.unwrap();
    assert!(!capped.exact, "at the cap the count is an estimate");
    assert!(
        capped.count >= 2,
        "an estimate never reads below the rows already counted: {capped:?}"
    );
}

/// Batched candidate upsert: same sticky-`first_seen_at` semantics as
/// the singular form, and mixing the two must not double-count.
async fn gc_candidates_batched(ctx: &Ctx) {
    let meta = &ctx.meta;
    let a = [1u8; 32];
    let b = [2u8; 32];
    let c = [3u8; 32];

    // Empty input is a no-op, not an error (and skips the round trip).
    meta.upsert_chunk_gc_candidates(&[]).await.unwrap();
    assert_eq!(
        meta.count_gc_candidates(GC_CANDIDATE_EXACT_CAP)
            .await
            .unwrap()
            .count,
        0
    );

    meta.upsert_chunk_gc_candidates(&[a, b]).await.unwrap();
    assert_eq!(
        meta.count_gc_candidates(GC_CANDIDATE_EXACT_CAP)
            .await
            .unwrap()
            .count,
        2
    );

    ctx.clock.advance(Duration::from_secs(100));
    // Re-upsert `a` in a batch alongside a new `c`: `a` keeps its
    // original first_seen_at, `c` gets the later one.
    meta.upsert_chunk_gc_candidates(&[a, c]).await.unwrap();
    assert_eq!(
        meta.count_gc_candidates(GC_CANDIDATE_EXACT_CAP)
            .await
            .unwrap()
            .count,
        3,
        "re-upsert in a batch does not double-count"
    );

    let now = ctx.clock.now_utc();
    // Cutoff between the two writes: a and b expired, c not yet.
    let mut expired = meta
        .list_expired_gc_candidates(now - chrono::Duration::seconds(50), 10)
        .await
        .unwrap();
    expired.sort();
    assert_eq!(
        expired,
        vec![a, b],
        "batched re-upsert must not reset first_seen_at"
    );

    // The singular and batched forms share one table.
    meta.upsert_chunk_gc_candidate(c).await.unwrap();
    assert_eq!(
        meta.count_gc_candidates(GC_CANDIDATE_EXACT_CAP)
            .await
            .unwrap()
            .count,
        3
    );
}

/// The chunk-sweep lease: exclusive while live, stale takeover, guarded
/// release, and the shard cursor round-tripping through it.
async fn chunk_gc_sweep_lease(ctx: &Ctx) {
    let meta = &ctx.meta;
    let stale = Duration::from_secs(1800);

    // Free row: claimed, cursor starts at shard 0.
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-a", stale).await.unwrap(),
        Some(0)
    );
    // Contested while live — the second replica must skip its tick, or
    // both would advance one cursor and silently skip shards.
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-b", stale).await.unwrap(),
        None
    );

    // Wrong-claimant release is a guarded no-op: it must neither free
    // the lease nor clobber the cursor.
    meta.release_chunk_gc_sweep("pod-b", 99).await.unwrap();
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-b", stale).await.unwrap(),
        None
    );

    // Right-claimant release frees it and persists the cursor.
    meta.release_chunk_gc_sweep("pod-a", 16).await.unwrap();
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-b", stale).await.unwrap(),
        Some(16),
        "the cursor survives the release and resumes the walk"
    );

    // Stale takeover: a pod that died mid-sweep must not wedge GC. The
    // cursor is whatever the dead pod last persisted.
    ctx.clock.advance(Duration::from_secs(1801));
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-c", stale).await.unwrap(),
        Some(16)
    );
    meta.release_chunk_gc_sweep("pod-c", 255).await.unwrap();
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-a", stale).await.unwrap(),
        Some(255)
    );
}

/// The mid-sweep checkpoint: it persists the cursor, keeps the lease,
/// and renews it, so a holder that dies after its mark pass still
/// advances the walk. A wrong claimant or a displaced holder changes
/// nothing, and a cursor outside 0..=255 is refused.
async fn chunk_gc_sweep_checkpoint(ctx: &Ctx) {
    let meta = &ctx.meta;
    let stale = Duration::from_secs(1800);

    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-a", stale).await.unwrap(),
        Some(0)
    );

    // The holder checkpoints late in its window. The lease stays held.
    ctx.clock.advance(Duration::from_secs(1700));
    meta.checkpoint_chunk_gc_sweep("pod-a", 32).await.unwrap();
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-b", stale).await.unwrap(),
        None,
        "a checkpoint keeps the lease"
    );

    // A wrong claimant moves nothing: the takeover below must read 32.
    meta.checkpoint_chunk_gc_sweep("pod-b", 99).await.unwrap();

    // A cursor outside the shard space is refused, and moves nothing.
    assert!(meta.checkpoint_chunk_gc_sweep("pod-a", 256).await.is_err());

    // Past the ORIGINAL claim's window but inside the renewed one.
    ctx.clock.advance(Duration::from_secs(200));
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-b", stale).await.unwrap(),
        None,
        "a checkpoint renews the lease"
    );

    // The holder dies. Takeover resumes at the checkpointed cursor, not
    // the one it claimed at.
    ctx.clock.advance(Duration::from_secs(1801));
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-b", stale).await.unwrap(),
        Some(32)
    );

    // The displaced holder wakes up and checkpoints: it must not move the
    // new holder's cursor.
    meta.checkpoint_chunk_gc_sweep("pod-a", 77).await.unwrap();
    meta.release_chunk_gc_sweep("pod-b", 48).await.unwrap();
    assert_eq!(
        meta.claim_chunk_gc_sweep("pod-a", stale).await.unwrap(),
        Some(48),
        "only the holder's writes reach the cursor"
    );
}

/// GC candidates: first_seen_at is sticky across re-upserts; the
/// expiry cutoff keys on it; delete removes.
async fn gc_candidates(ctx: &Ctx) {
    let meta = &ctx.meta;
    let h = [7u8; 32];
    assert_eq!(
        meta.count_gc_candidates(GC_CANDIDATE_EXACT_CAP)
            .await
            .unwrap()
            .count,
        0
    );
    meta.upsert_chunk_gc_candidate(h).await.unwrap();
    ctx.clock.advance(Duration::from_secs(100));
    meta.upsert_chunk_gc_candidate(h).await.unwrap(); // sticky first_seen
    assert_eq!(
        meta.count_gc_candidates(GC_CANDIDATE_EXACT_CAP)
            .await
            .unwrap()
            .count,
        1,
        "re-upsert of the same hash does not double-count"
    );

    let now = ctx.clock.now_utc();
    // Cutoff after first_seen: expired (proves last_seen didn't reset it).
    let expired = meta
        .list_expired_gc_candidates(now - chrono::Duration::seconds(50), 10)
        .await
        .unwrap();
    assert_eq!(expired, vec![h]);
    // Cutoff before first_seen: not expired.
    let not_yet = meta
        .list_expired_gc_candidates(now - chrono::Duration::seconds(150), 10)
        .await
        .unwrap();
    assert!(not_yet.is_empty());
    meta.delete_gc_candidates(&[h]).await.unwrap();
    assert!(meta
        .list_expired_gc_candidates(now, 10)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        meta.count_gc_candidates(GC_CANDIDATE_EXACT_CAP)
            .await
            .unwrap()
            .count,
        0,
        "delete drops the candidate from the count"
    );
}

/// ADR 0116 A-D4 host death: the mark is lease-checked (a live lease
/// aborts with Conflict; expiry-or-NULL proceeds), orphans with honest
/// prevs, is idempotent, and dead is sticky against heartbeats.
async fn host_lifecycle(ctx: &Ctx) {
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let h1 = HostId::new();
    let h2 = HostId::new();
    // h1 registers with NO lease (NULL = expired = markable); h2 with a
    // live one.
    meta.upsert_host(host_record(h1, "conf-h1", now))
        .await
        .unwrap();
    let mut rec2 = host_record(h2, "conf-h2", now);
    rec2.lease_expires_at = Some(now + chrono::Duration::seconds(45));
    meta.upsert_host(rec2).await.unwrap();

    // A live lease aborts the mark with Conflict and changes NOTHING.
    let sid2 = meta.create_session(spec("conf:shielded")).await.unwrap();
    meta.assign_session_host(sid2, Some(h2)).await.unwrap();
    let err = meta.mark_host_dead_if_lease_expired(h2).await.unwrap_err();
    assert!(
        matches!(err, MetaError::Conflict(_)),
        "live lease must abort the mark with Conflict, got {err:?}"
    );
    assert_eq!(meta.host_status(h2).await.unwrap(), Some(HostStatus::Ready));
    assert_eq!(
        meta.get_session(sid2).await.unwrap().status,
        SessionState::Pending,
        "an aborted mark must not touch the host's sessions"
    );

    // Orphaning on an expired (NULL) lease: honest prev states, idempotent.
    let sid = meta.create_session(spec("conf:orphan")).await.unwrap();
    meta.assign_session_host(sid, Some(h1)).await.unwrap();
    let affected = meta.mark_host_dead_if_lease_expired(h1).await.unwrap();
    assert_eq!(affected, vec![(sid, SessionState::Pending)]);
    assert_eq!(
        meta.get_session(sid).await.unwrap().status,
        SessionState::HostLost
    );
    assert!(meta
        .mark_host_dead_if_lease_expired(h1)
        .await
        .unwrap()
        .is_empty());
    // Unknown host: empty, not an error (idempotent with a raced delete).
    assert!(meta
        .mark_host_dead_if_lease_expired(HostId::new())
        .await
        .unwrap()
        .is_empty());

    // Once h2's lease expires, the mark proceeds.
    ctx.clock.advance(Duration::from_secs(46));
    let affected = meta.mark_host_dead_if_lease_expired(h2).await.unwrap();
    assert_eq!(affected, vec![(sid2, SessionState::Pending)]);

    // Dead is sticky against a Ready-claiming heartbeat.
    let hb = HostHeartbeat {
        status: HostStatus::Ready,
        capacity: host_record(h1, "conf-h1", now).capacity,
        utilization: Default::default(),
        ready_images: Vec::new(),
        current_bundles: Vec::new(),
        sandbox_bundles: Vec::new(),
        total_vcpus: 16,
        wire_version: 1,
        stages_images: false,
        capabilities: Default::default(),
        lease_renew_until: None,
    };
    meta.touch_host_heartbeat(h1, hb).await.unwrap();
    assert_eq!(meta.host_status(h1).await.unwrap(), Some(HostStatus::Dead));

    // Disk use, including swap dirty files, round-trips through both stores.
    // A fresh host: h1 and h2 are both dead by this point.
    let h3 = HostId::new();
    let t = ctx.clock.now_utc();
    meta.upsert_host(host_record(h3, "conf-h3", t))
        .await
        .unwrap();
    let util = engram_core::types::host::HostUtilization {
        disk_total_mib: 400_000,
        disk_used_mib: 100_000,
        ..Default::default()
    };
    let renew_until = t + chrono::Duration::seconds(30);
    let bundles = vec![engram_core::types::sandbox::SandboxAuxBundles {
        sandbox_id: engram_core::SandboxId::new(),
        bundles: vec![engram_core::types::sandbox::AuxBundleRef {
            drive_id: "tools".into(),
            sha256: "abc123".into(),
        }],
    }];
    let hb2 = HostHeartbeat {
        status: HostStatus::Ready,
        capacity: host_record(h3, "conf-h3", t).capacity,
        utilization: util,
        ready_images: Vec::new(),
        current_bundles: Vec::new(),
        sandbox_bundles: bundles.clone(),
        total_vcpus: 16,
        wire_version: 1,
        stages_images: false,
        capabilities: Default::default(),
        lease_renew_until: Some(renew_until),
    };
    meta.touch_host_heartbeat(h3, hb2).await.unwrap();
    let h3_row = meta
        .list_active_hosts()
        .await
        .unwrap()
        .into_iter()
        .find(|h| h.id == h3)
        .expect("h3 active");
    assert_eq!(h3_row.utilization.disk_total_mib, 400_000);
    assert_eq!(h3_row.utilization.disk_used_mib, 100_000);
    // These binds follow disk utilization after removal of the swap counter.
    assert_eq!(h3_row.sandbox_bundles, bundles);
    assert_eq!(h3_row.lease_expires_at, Some(renew_until));
}

/// ADR 0035 amendment D2 (D4 conformance for `bundle_pin_set` + the
/// `hosts.sandbox_bundles` column): the pin union covers snapshot rows
/// ∪ live hosts' per-sandbox attachments ∪ live hosts' bake stamps,
/// dedupes across legs, sorts by `(drive_id, sha256)`, and drops the
/// host legs when the host dies. The sandbox-attachment leg is the
/// 2026-08-10 chain_poisoned fix: a running-but-unsnapshotted
/// sandbox's generations must pin against sweep + GC.
async fn bundle_pin_set_union(ctx: &Ctx) {
    use engram_core::types::sandbox::{AuxBundleRef, SandboxAuxBundles};
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    assert!(meta.bundle_pin_set().await.unwrap().is_empty());

    let aux = |drive: &str, sha: &str| AuxBundleRef {
        drive_id: drive.to_string(),
        sha256: sha.to_string(),
    };
    let snap_pin = aux("skills", "aaa1");
    let stamp_pin = aux("dyn_0", "bbb2");
    let attach_pin = aux("browser", "ccc3");

    // Snapshot leg.
    let sid = meta.create_session(spec("conf:pins")).await.unwrap();
    let s1 = SnapshotId::new();
    let mut snap = snapshot(s1, sid, now, true);
    snap.aux_bundles = vec![snap_pin.clone()];
    assert!(meta.record_snapshot(snap).await.unwrap());

    // Host legs: a live host's stamp + a RUNNING sandbox's attachments
    // (which duplicate the snapshot pin to prove cross-leg dedup).
    let h1 = HostId::new();
    meta.upsert_host(host_record(h1, "conf-pins-h1", now))
        .await
        .unwrap();
    let mut hb = heartbeat_fixture();
    hb.current_bundles = vec![stamp_pin.clone()];
    hb.sandbox_bundles = vec![SandboxAuxBundles {
        sandbox_id: engram_core::SandboxId::new(),
        bundles: vec![attach_pin.clone(), snap_pin.clone()],
    }];
    meta.touch_host_heartbeat(h1, hb).await.unwrap();

    let pins = meta.bundle_pin_set().await.unwrap();
    assert_eq!(
        pins,
        vec![attach_pin.clone(), stamp_pin.clone(), snap_pin.clone()],
        "union of all three legs, deduped, sorted by (drive_id, sha256)"
    );

    // A dead host's legs drop out; the snapshot pin outlives it.
    meta.set_host_status(h1, HostStatus::Dead).await.unwrap();
    assert_eq!(meta.bundle_pin_set().await.unwrap(), vec![snap_pin]);
}

/// placement_no_fit_details: per-host fit verdicts with the shared
/// reason labels, matching the pick's own eligibility + reservation
/// arithmetic on both stores.
async fn placement_no_fit(ctx: &Ctx) {
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let ready = HostId::new();
    let cordoned = HostId::new();
    let unknown = HostId::new();
    // Registration alone leaves a host UNMEASURED (utilization and
    // vcpus are heartbeat-only columns — upsert_host never writes
    // them); the heartbeat is what makes it placeable. This split is
    // itself conformance-tested: SimMeta originally clobbered the
    // heartbeat columns from the record and this scenario caught it.
    meta.upsert_host(host_record(ready, "conf-fit-ready", now))
        .await
        .unwrap();
    let unmeasured = meta
        .placement_no_fit_details(&[ready], 4096, 2)
        .await
        .unwrap();
    assert_eq!(unmeasured[0].reason, "unmeasured");
    let mut hb = heartbeat_fixture();
    hb.utilization =
        serde_json::from_value(serde_json::json!({"allocatable_mib": 8192})).expect("utilization");
    hb.total_vcpus = 4;
    meta.touch_host_heartbeat(ready, hb).await.unwrap();
    meta.upsert_host(host_record(cordoned, "conf-fit-cord", now))
        .await
        .unwrap();
    meta.set_host_cordon(
        cordoned,
        Some(engram_core::types::host::CordonOwner::Admin),
        None,
    )
    .await
    .unwrap();

    let details = meta
        .placement_no_fit_details(&[ready, cordoned, unknown], 4096, 2)
        .await
        .unwrap();
    assert_eq!(details.len(), 3);
    let by_host: std::collections::BTreeMap<_, _> =
        details.iter().map(|d| (d.host_id, d)).collect();
    assert_eq!(by_host[&ready].reason, "fits_now");
    assert_eq!(by_host[&ready].free_mib, 8192);
    assert_eq!(by_host[&cordoned].reason, "not_lockable");
    assert_eq!(by_host[&unknown].reason, "not_lockable");

    // Over-budget asks classify against the binding dimension.
    let details = meta
        .placement_no_fit_details(&[ready], 16_384, 2)
        .await
        .unwrap();
    assert_eq!(details[0].reason, "ram_full");
    // CPU budgets are overcommitted (host_cpu_budget = vcpus x factor,
    // default 4): 4 vcpus => budget 16, so an ask of 17 is cpu_full but
    // 8 still fits. Both stores must share the overcommit arithmetic
    // (the conformance suite caught SimMeta using raw vcpus).
    let details = meta
        .placement_no_fit_details(&[ready], 4096, 8)
        .await
        .unwrap();
    assert_eq!(details[0].reason, "fits_now");
    let details = meta
        .placement_no_fit_details(&[ready], 4096, 17)
        .await
        .unwrap();
    assert_eq!(details[0].reason, "cpu_full");
}

/// Missing resource measurements soften only their own placement dimension.
async fn a_host_without_reported_cores_has_no_cpu_gate(ctx: &Ctx) {
    use engram_core::traits::{CreateDisposition, SessionCreateWriteSet};
    let meta = &ctx.meta;
    let host = HostId::new();
    meta.upsert_host(host_record(
        host,
        "conf-soft-measurements",
        ctx.clock.now_utc(),
    ))
    .await
    .unwrap();
    let mut hb = heartbeat_fixture();
    hb.utilization.allocatable_mib = 8192;
    hb.total_vcpus = 0;
    meta.touch_host_heartbeat(host, hb.clone()).await.unwrap();
    let mut ws = SessionCreateWriteSet {
        labels: Default::default(),
        sealed_credential_values: None,
        managed_boot_selection: None,
        managed_initial_prompt: None,
        managed_creation: None,
        mcp_policy: None,
        session_id: SessionId::new(),
        spec: spec("conf:soft-measurements"),
        mem_budget_mib: 4096,
        cpu_budget_vcpus: 2,
        sealed_secrets: None,
        capabilities: Vec::new(),
        integration_policy_json: None,
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            Vec::new(),
            None,
            None,
            Vec::new(),
        ),
        oauth_binding: None,
    };
    let details = meta
        .placement_no_fit_details(&[host], 4096, 2)
        .await
        .unwrap();
    assert_eq!(details[0].reason, "fits_now");
    assert_eq!(
        meta.reserve_and_persist_create(ws.clone(), &[host], 0)
            .await
            .unwrap(),
        CreateDisposition::Placed(host)
    );

    ws.session_id = SessionId::new();
    ws.mem_budget_mib = 8192;
    let details = meta
        .placement_no_fit_details(&[host], 8192, 2)
        .await
        .unwrap();
    let placed = meta
        .reserve_and_persist_create(ws.clone(), &[host], 0)
        .await
        .unwrap();
    assert_eq!(
        (details[0].reason, placed),
        ("ram_full", CreateDisposition::Queued)
    );

    hb.utilization.allocatable_mib = 0;
    hb.total_vcpus = 1;
    meta.touch_host_heartbeat(host, hb.clone()).await.unwrap();
    ws.session_id = SessionId::new();
    ws.cpu_budget_vcpus = 3;
    let details = meta
        .placement_no_fit_details(&[host], 8192, 3)
        .await
        .unwrap();
    let placed = meta
        .reserve_and_persist_create(ws.clone(), &[host], 0)
        .await
        .unwrap();
    assert_eq!(
        (details[0].reason, placed),
        ("cpu_full", CreateDisposition::Queued)
    );

    ws.session_id = SessionId::new();
    ws.cpu_budget_vcpus = 2;
    let details = meta
        .placement_no_fit_details(&[host], 8192, 2)
        .await
        .unwrap();
    assert_eq!(details[0].reason, "unmeasured");
    assert_eq!(
        meta.reserve_and_persist_create(ws.clone(), &[host], 0)
            .await
            .unwrap(),
        CreateDisposition::Placed(host)
    );
    assert_eq!(meta.per_host_reserved().await.unwrap()[&host].vcpus, 4);

    hb.total_vcpus = 0;
    meta.touch_host_heartbeat(host, hb).await.unwrap();
    ws.session_id = SessionId::new();
    ws.cpu_budget_vcpus = 8;
    assert_eq!(
        meta.reserve_and_persist_create(ws, &[host], 0)
            .await
            .unwrap(),
        CreateDisposition::Placed(host)
    );
}

/// `session_budget` is the reservation the session was created with. A
/// session with no recorded budget, and an unknown session, have none.
async fn session_budget_is_the_create_time_reservation(ctx: &Ctx) {
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let host = HostId::new();
    meta.upsert_host(host_record(host, "conf-budget", now))
        .await
        .unwrap();
    let budgeted = SessionId::new();
    let placed = meta
        .reserve_and_persist_create(
            engram_core::traits::metadata::SessionCreateWriteSet {
                managed_boot_selection: None,
                managed_initial_prompt: None,
                managed_creation: None,
                mcp_policy: None,
                session_id: budgeted,
                spec: spec("conf:budget"),
                mem_budget_mib: 4096,
                cpu_budget_vcpus: 2,
                sealed_secrets: None,
                sealed_credential_values: None,
                capabilities: Vec::new(),
                integration_policy_json: None,
                runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
                    Vec::new(),
                    None,
                    None,
                    Vec::new(),
                ),
                oauth_binding: None,
                labels: Default::default(),
            },
            &[host],
            0,
        )
        .await
        .unwrap();
    assert!(matches!(
        placed,
        engram_core::traits::metadata::CreateDisposition::Placed(_)
    ));
    assert_eq!(
        meta.session_budget(budgeted).await.unwrap(),
        Some((4096, 2))
    );

    let unbudgeted = meta.create_session(spec("conf:no-budget")).await.unwrap();
    assert_eq!(meta.session_budget(unbudgeted).await.unwrap(), None);
    assert_eq!(meta.session_budget(SessionId::new()).await.unwrap(), None);
}

/// The register-time rehydrate list and the reconcile assignment list are
/// one listing: every VM-resident state with a bound sandbox on the host.
/// A rung-parked `Evicting` survivor and a `Created` survivor are as
/// resident as an `Active` one; an `Idle` row and a row on another host
/// are not.
async fn resident_sandbox_assignments_state_matrix(ctx: &Ctx) {
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let host = HostId::new();
    let other_host = HostId::new();
    meta.upsert_host(host_record(host, "conf-resident-h1", now))
        .await
        .unwrap();
    meta.upsert_host(host_record(other_host, "conf-resident-h2", now))
        .await
        .unwrap();
    let bind = |sid, h| async move {
        meta.assign_session_host(sid, Some(h)).await.unwrap();
        let sb = engram_core::SandboxId::new();
        meta.transition_session_created(sid, sb).await.unwrap();
        sb
    };
    let activate = |sid| async move {
        meta.transition_session(sid, SessionState::Active, BindingDisposition::Retain)
            .await
            .unwrap();
    };

    let s_active = meta
        .create_session(spec("conf:resident-active"))
        .await
        .unwrap();
    let sb_active = bind(s_active, host).await;
    activate(s_active).await;

    let s_evicting = meta
        .create_session(spec("conf:resident-evicting"))
        .await
        .unwrap();
    let sb_evicting = bind(s_evicting, host).await;
    activate(s_evicting).await;
    meta.transition_session(
        s_evicting,
        SessionState::Evicting,
        BindingDisposition::Retain,
    )
    .await
    .unwrap();

    let s_parked = meta
        .create_session(spec("conf:resident-parked"))
        .await
        .unwrap();
    let sb_parked = bind(s_parked, host).await;
    activate(s_parked).await;
    meta.transition_session(s_parked, SessionState::Evicting, BindingDisposition::Retain)
        .await
        .unwrap();
    meta.transition_session(s_parked, SessionState::Parked, BindingDisposition::Retain)
        .await
        .unwrap();

    let s_created = meta
        .create_session(spec("conf:resident-created"))
        .await
        .unwrap();
    let sb_created = bind(s_created, host).await;

    let s_idle = meta
        .create_session(spec("conf:resident-idle"))
        .await
        .unwrap();
    bind(s_idle, host).await;
    activate(s_idle).await;
    meta.transition_session(s_idle, SessionState::Idle, BindingDisposition::Detach)
        .await
        .unwrap();
    meta.fenced_assign_sandbox(s_idle, 0, None, Some(host))
        .await
        .unwrap();

    let s_elsewhere = meta
        .create_session(spec("conf:resident-elsewhere"))
        .await
        .unwrap();
    bind(s_elsewhere, other_host).await;
    activate(s_elsewhere).await;

    let mut rows = meta
        .list_resident_sandbox_assignments_on_host(host)
        .await
        .unwrap();
    rows.sort_by_key(|(sid, _, _)| *sid);
    let mut expected = vec![
        (s_active, sb_active, SessionState::Active),
        (s_evicting, sb_evicting, SessionState::Evicting),
        (s_parked, sb_parked, SessionState::Parked),
        (s_created, sb_created, SessionState::Created),
    ];
    expected.sort_by_key(|(sid, _, _)| *sid);
    assert_eq!(rows, expected);
}

/// ADR 0101 C: the parked lifecycle + the durability-floor settle.
/// `parked` is a real state (`list_parked_sessions` finds it, the
/// eviction sweep does not), and `settle_evicted_session_idle` is a
/// single guarded settle: it flips `evicting → idle` + detaches ONLY
/// when the exact recoverable snapshot row exists and the exact sandbox
/// is still bound — every other combination is a clean `false` no-op.
async fn parked_lifecycle_and_eviction_settle(ctx: &Ctx) {
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let host = HostId::new();
    meta.upsert_host(host_record(host, "conf-parked-h1", now))
        .await
        .unwrap();

    let sid = meta.create_session(spec("conf:parked")).await.unwrap();
    meta.assign_session_host(sid, Some(host)).await.unwrap();
    let sb = engram_core::SandboxId::new();
    // 0108: the production fused Pending→Created bind.
    meta.transition_session_created(sid, sb).await.unwrap();
    meta.transition_session(sid, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();
    meta.transition_session(sid, SessionState::Evicting, BindingDisposition::Retain)
        .await
        .unwrap();
    meta.transition_session(sid, SessionState::Parked, BindingDisposition::Retain)
        .await
        .unwrap();

    // Parked is its own sweep — visible to the reaper's list, invisible
    // to the eviction scanner's.
    let parked = meta.list_parked_sessions().await.unwrap();
    assert_eq!(parked.len(), 1, "parked session is listed");
    assert_eq!(parked[0].id, sid);
    assert!(
        meta.list_evicting_sessions().await.unwrap().is_empty(),
        "a parked session is NOT an evicting row (the livelock class)"
    );

    // A parked VM is RESIDENT: paused in place, sandbox bound, memory
    // held. Every residency-derived surface must see it. A status list that
    // misses `parked` hides the VM from the register-time rehydrate list,
    // and a host-agent roll then destroys the paused VM.
    assert!(
        meta.list_active_sessions()
            .await
            .unwrap()
            .iter()
            .any(|s| s.id == sid),
        "a parked session is in the non-terminal (active) set"
    );
    assert!(
        meta.per_host_reserved().await.unwrap().contains_key(&host),
        "a parked session still counts toward its host's reservation aggregate"
    );
    // The reconcile pass's assignment listing (audit finding 3): a
    // vanished parked VM must be strike-eligible, so the parked triple
    // must be listed, status included.
    assert_eq!(
        meta.list_resident_sandbox_assignments_on_host(host)
            .await
            .unwrap(),
        vec![(sid, sb, SessionState::Parked)],
        "a parked survivor is in the reconcile assignment list"
    );
    // The admin-drain listing (audit finding 4): a host holding only a
    // parked VM must not report an empty drain work-list.
    let drain_rows = meta
        .list_resident_assignments_with_budgets_on_host(host)
        .await
        .unwrap();
    assert_eq!(drain_rows.len(), 1, "parked survivor is drain-visible");
    assert_eq!(drain_rows[0].session_id, sid);
    assert_eq!(drain_rows[0].status, SessionState::Parked);
    assert!(
        matches!(
            meta.delete_host(host).await.unwrap(),
            engram_core::types::host::DeleteHostOutcome::NotRetired(HostStatus::Ready)
        ),
        "a parked session blocks host deletion"
    );

    // Descend: Parked → Evicting (the explicit nomination edge).
    meta.transition_session(sid, SessionState::Evicting, BindingDisposition::Retain)
        .await
        .unwrap();
    assert!(meta.list_parked_sessions().await.unwrap().is_empty());

    let snap_id = SnapshotId::new();
    // The atomic settle facts (see the trait doc: caller-side emits
    // after a CAS-once settle had a crash window of permanent loss).
    let settle_events = vec![
        ("evicted".to_string(), serde_json::json!({"at": "t"})),
        (
            "status_changed".to_string(),
            serde_json::json!({"to": "idle"}),
        ),
    ];
    let ev_floor = meta
        .append_session_event(sid, "status_changed", serde_json::json!({"probe": true}))
        .await
        .unwrap();
    // 1. No row yet → no settle.
    assert!(
        meta.settle_evicted_session_idle(sid, sb, snap_id, &settle_events)
            .await
            .unwrap()
            .is_none(),
        "no settle before the snapshot row exists"
    );
    // 2. A NON-recoverable row → no settle.
    assert!(meta
        .record_snapshot(snapshot(snap_id, sid, now, false))
        .await
        .unwrap());
    assert!(
        meta.settle_evicted_session_idle(sid, sb, snap_id, &settle_events)
            .await
            .unwrap()
            .is_none(),
        "a non-recoverable row must not settle Idle"
    );
    // 3. A recoverable row for a DIFFERENT session → no settle.
    let other = meta
        .create_session(spec("conf:parked-other"))
        .await
        .unwrap();
    let other_snap = SnapshotId::new();
    assert!(meta
        .record_snapshot(snapshot(other_snap, other, now, true))
        .await
        .unwrap());
    assert!(
        meta.settle_evicted_session_idle(sid, sb, other_snap, &settle_events)
            .await
            .unwrap()
            .is_none(),
        "another session's row must not settle this one"
    );
    // 4. The right row, but the WRONG sandbox (a rebound successor) → no
    //    settle.
    ctx.clock.advance(Duration::from_secs(1));
    let later = ctx.clock.now_utc();
    let good_snap = SnapshotId::new();
    assert!(meta
        .record_snapshot(snapshot(good_snap, sid, later, true))
        .await
        .unwrap());
    assert!(
        meta.settle_evicted_session_idle(
            sid,
            engram_core::SandboxId::new(),
            good_snap,
            &settle_events
        )
        .await
        .unwrap()
        .is_none(),
        "a stale advert against a rebound sandbox must not settle"
    );
    // 5. The exact triple → settle: idle + detached (host kept for
    //    resume affinity).
    let idxs = meta
        .settle_evicted_session_idle(sid, sb, good_snap, &settle_events)
        .await
        .unwrap()
        .expect("the exact triple settles");
    assert_eq!(
        idxs,
        vec![ev_floor + 1, ev_floor + 2],
        "settle facts land atomically with contiguous indices",
    );
    let s = meta.get_session(sid).await.unwrap();
    assert_eq!(s.status, SessionState::Idle);
    assert_eq!(s.sandbox_id, None, "the settle detaches the sandbox");
    assert_eq!(s.host_id, Some(host), "host affinity preserved");
    // ADR 0116 A6: the settle entombs the released binding in the SAME
    // transaction — normally the next heartbeat acks it by absence
    // instantly; after a host crash it destroys the survivor from an
    // explicit fact.
    assert!(
        meta.sandbox_tombstones_for_host(host)
            .await
            .unwrap()
            .contains(&sb),
        "the settle writes the released binding'''s tombstone in-tx"
    );
    // 6. Idempotent: a re-advert's second settle is a clean no-op.
    assert!(
        meta.settle_evicted_session_idle(sid, sb, good_snap, &settle_events)
            .await
            .unwrap()
            .is_none(),
        "an already-settled session no-ops"
    );
    // Every no-op arm above (and the idempotent re-settle) appended
    // NOTHING; only the one successful settle's two facts landed.
    let landed = meta
        .list_session_events_since(sid, ev_floor, 100)
        .await
        .unwrap();
    assert_eq!(
        landed.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(),
        vec!["evicted", "status_changed"],
        "exactly the settle's facts, exactly once: {landed:?}",
    );

    // Parked → HostLost is the host-death edge (never Idle: the parked
    // RAM died with the host).
    let sid2 = meta.create_session(spec("conf:parked-lost")).await.unwrap();
    meta.assign_session_host(sid2, Some(host)).await.unwrap();
    // 0108: the production fused Pending→Created bind.
    meta.transition_session_created(sid2, engram_core::SandboxId::new())
        .await
        .unwrap();
    meta.transition_session(sid2, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();
    meta.transition_session(sid2, SessionState::Evicting, BindingDisposition::Retain)
        .await
        .unwrap();
    meta.transition_session(sid2, SessionState::Parked, BindingDisposition::Retain)
        .await
        .unwrap();
    meta.transition_session(sid2, SessionState::HostLost, BindingDisposition::Retain)
        .await
        .unwrap();
    assert_eq!(
        meta.get_session(sid2).await.unwrap().status,
        SessionState::HostLost
    );
}

/// ADR 0106: OAuth rows have identical subject isolation, version/CAS,
/// revocation, owner fencing, and deterministic cleanup in PG and SimMeta.
async fn oauth_credential_and_flow(ctx: &Ctx) {
    use engram_core::types::oauth::{
        NewSealedOAuthCredential, OAuthAccountMetadata, OAuthCredentialKey, OAuthFlow,
        OAuthFlowStatus, OAuthSubjectKind,
    };

    let key = OAuthCredentialKey {
        subject_kind: OAuthSubjectKind::User,
        subject_id: "user-a".into(),
        provider: "openai-codex".into(),
    };
    let candidate = |account: &str, byte: u8| NewSealedOAuthCredential {
        key: key.clone(),
        wrapped_dek: vec![byte; 32],
        nonce: vec![byte; 12],
        ciphertext: vec![byte; 8],
        key_id: "test-kek".into(),
        metadata: OAuthAccountMetadata {
            account_id: account.into(),
            display_name: Some("Test User".into()),
            plan_type: Some("personal".into()),
            workspace_id: None,
            workspace_name: None,
        },
        expires_at: None,
    };

    let first = ctx
        .meta
        .put_oauth_credential(candidate("acct-a", 1), None)
        .await
        .unwrap();
    assert_eq!(first.version, 1);
    assert!(first.revoked_at.is_none());
    assert!(matches!(
        ctx.meta
            .put_oauth_credential(candidate("acct-a", 2), None)
            .await,
        Err(MetaError::Conflict(_))
    ));
    let second = ctx
        .meta
        .put_oauth_credential(candidate("acct-a", 2), Some(1))
        .await
        .unwrap();
    assert_eq!(second.version, 2);
    assert!(matches!(
        ctx.meta
            .put_oauth_credential(candidate("acct-a", 3), Some(1))
            .await,
        Err(MetaError::Conflict(_))
    ));

    let other_subject = ctx
        .meta
        .list_oauth_credentials(OAuthSubjectKind::User, Some("user-b"))
        .await
        .unwrap();
    assert!(
        other_subject.is_empty(),
        "subjects cannot enumerate one another"
    );
    let listed = ctx
        .meta
        .list_oauth_credentials(OAuthSubjectKind::User, Some("user-a"))
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].key, key);

    let revoked = ctx
        .meta
        .revoke_oauth_credential(&key, second.version)
        .await
        .unwrap();
    assert_eq!(revoked.version, 3);
    assert!(revoked.revoked_at.is_some());
    assert!(matches!(
        ctx.meta.revoke_oauth_credential(&key, second.version).await,
        Err(MetaError::Conflict(_))
    ));
    let reconnected = ctx
        .meta
        .put_oauth_credential(candidate("acct-a", 4), Some(revoked.version))
        .await
        .unwrap();
    assert_eq!(reconnected.version, 4);
    assert!(reconnected.revoked_at.is_none());

    let now = ctx.clock.now_utc();
    let flow_id = uuid::Uuid::parse_str("10600000-0000-4000-8000-000000000001").unwrap();
    let flow = OAuthFlow {
        id: flow_id,
        key: key.clone(),
        owner_replica: "replica-a".into(),
        lease_expires_at: now + chrono::Duration::seconds(5),
        expires_at: now + chrono::Duration::seconds(30),
        status: OAuthFlowStatus::Pending,
        error_code: None,
        created_at: now,
        updated_at: now,
    };
    ctx.meta.create_oauth_flow(flow.clone()).await.unwrap();
    assert!(matches!(
        ctx.meta.create_oauth_flow(flow).await,
        Err(MetaError::Conflict(_))
    ));
    assert!(matches!(
        ctx.meta
            .finish_oauth_flow(flow_id, "replica-b", OAuthFlowStatus::Cancelled, None)
            .await,
        Err(MetaError::Conflict(_))
    ));
    assert!(matches!(
        ctx.meta
            .renew_oauth_flow_lease(flow_id, "replica-b", now + chrono::Duration::seconds(10),)
            .await,
        Err(MetaError::Conflict(_))
    ));
    ctx.meta
        .renew_oauth_flow_lease(flow_id, "replica-a", now + chrono::Duration::seconds(10))
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(6));
    assert_eq!(
        ctx.meta
            .cleanup_oauth_flows(
                ctx.clock.now_utc(),
                ctx.clock.now_utc() - chrono::Duration::hours(1),
            )
            .await
            .unwrap(),
        0,
        "a renewed owner lease stays pending"
    );
    ctx.clock.advance(Duration::from_secs(5));
    let cleanup_now = ctx.clock.now_utc();
    assert_eq!(
        ctx.meta
            .cleanup_oauth_flows(cleanup_now, cleanup_now - chrono::Duration::hours(1))
            .await
            .unwrap(),
        1
    );
    let lost = ctx.meta.get_oauth_flow(flow_id).await.unwrap().unwrap();
    assert_eq!(lost.status, OAuthFlowStatus::OwnerLost);
    assert_eq!(lost.error_code.as_deref(), Some("owner_lost"));

    let expires_id = uuid::Uuid::parse_str("10600000-0000-4000-8000-000000000002").unwrap();
    let expires_now = ctx.clock.now_utc();
    ctx.meta
        .create_oauth_flow(OAuthFlow {
            id: expires_id,
            key: key.clone(),
            owner_replica: "replica-a".into(),
            lease_expires_at: expires_now + chrono::Duration::seconds(30),
            expires_at: expires_now + chrono::Duration::seconds(5),
            status: OAuthFlowStatus::Pending,
            error_code: None,
            created_at: expires_now,
            updated_at: expires_now,
        })
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(6));
    let expires_cleanup = ctx.clock.now_utc();
    assert_eq!(
        ctx.meta
            .cleanup_oauth_flows(
                expires_cleanup,
                expires_cleanup - chrono::Duration::hours(1),
            )
            .await
            .unwrap(),
        1
    );
    let expired = ctx.meta.get_oauth_flow(expires_id).await.unwrap().unwrap();
    assert_eq!(expired.status, OAuthFlowStatus::Expired);
    assert_eq!(expired.error_code.as_deref(), Some("flow_expired"));

    ctx.clock.advance(Duration::from_secs(3601));
    let delete_now = ctx.clock.now_utc();
    assert_eq!(
        ctx.meta
            .cleanup_oauth_flows(delete_now, delete_now - chrono::Duration::hours(1))
            .await
            .unwrap(),
        2
    );
    assert!(ctx.meta.get_oauth_flow(flow_id).await.unwrap().is_none());
    assert!(ctx.meta.get_oauth_flow(expires_id).await.unwrap().is_none());
}

/// ADR 0115: the `user_connector` subject kind round-trips through put /
/// list / revoke / flow creation identically in PG and SimMeta. Against PG
/// this also exercises the widened subject-kind CHECK constraints
/// (migration 0114) — without them every write here fails.
async fn user_connector_subject_kind(ctx: &Ctx) {
    use engram_core::types::oauth::{
        NewSealedOAuthCredential, OAuthAccountMetadata, OAuthCredentialKey, OAuthFlow,
        OAuthFlowStatus, OAuthSubjectKind,
    };

    let key = OAuthCredentialKey {
        subject_kind: OAuthSubjectKind::UserConnector,
        subject_id: "user-a".into(),
        provider: "linear".into(),
    };
    let row = ctx
        .meta
        .put_oauth_credential(
            NewSealedOAuthCredential {
                key: key.clone(),
                wrapped_dek: vec![7; 32],
                nonce: vec![7; 12],
                ciphertext: vec![7; 8],
                key_id: "test-kek".into(),
                // A static token seals with no provider-verified identity.
                metadata: OAuthAccountMetadata::default(),
                expires_at: None,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(row.version, 1);

    // Kind isolation: the same subject id under `user` is a different row.
    assert!(ctx
        .meta
        .list_oauth_credentials(OAuthSubjectKind::User, Some("user-a"))
        .await
        .unwrap()
        .is_empty());
    let listed = ctx
        .meta
        .list_oauth_credentials(OAuthSubjectKind::UserConnector, Some("user-a"))
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].key, key);

    // A no-expiry row never enters the refresh due set.
    let now = ctx.clock.now_utc();
    assert!(ctx
        .meta
        .list_oauth_credentials_due_for_refresh(
            OAuthSubjectKind::UserConnector,
            now,
            now + chrono::Duration::hours(6),
            32,
        )
        .await
        .unwrap()
        .is_empty());

    // Flow rows accept the kind (the oauth_flows CHECK).
    let flow_id = uuid::Uuid::parse_str("11500000-0000-4000-8000-000000000001").unwrap();
    ctx.meta
        .create_oauth_flow(OAuthFlow {
            id: flow_id,
            key: key.clone(),
            owner_replica: "replica-a".into(),
            lease_expires_at: now + chrono::Duration::seconds(30),
            expires_at: now + chrono::Duration::seconds(30),
            status: OAuthFlowStatus::Pending,
            error_code: None,
            created_at: now,
            updated_at: now,
        })
        .await
        .unwrap();
    assert_eq!(
        ctx.meta.get_oauth_flow(flow_id).await.unwrap().unwrap().key,
        key
    );

    let revoked = ctx
        .meta
        .revoke_oauth_credential(&key, row.version)
        .await
        .unwrap();
    assert!(revoked.revoked_at.is_some());
}

/// ADR 0106 addendum (connector OAuth): refresh scheduling, advisory claims,
/// the version-fenced broken mark, publish-clears-repair, and the unowned
/// redirect-flow finish behave identically in PG and SimMeta.
async fn oauth_refresh_scheduling(ctx: &Ctx) {
    use engram_core::types::oauth::{
        NewSealedOAuthCredential, OAuthAccountMetadata, OAuthCredentialKey, OAuthCredentialStatus,
        OAuthFlow, OAuthFlowStatus, OAuthSubjectKind,
    };

    let key_for = |provider: &str| OAuthCredentialKey {
        subject_kind: OAuthSubjectKind::Connector,
        subject_id: "conn-default".into(),
        provider: provider.into(),
    };
    let candidate = |key: &OAuthCredentialKey,
                     expires_at: Option<chrono::DateTime<chrono::Utc>>| {
        NewSealedOAuthCredential {
            key: key.clone(),
            wrapped_dek: vec![7; 32],
            nonce: vec![7; 12],
            ciphertext: vec![7; 8],
            key_id: "test-kek".into(),
            metadata: OAuthAccountMetadata {
                account_id: "workspace-1".into(),
                display_name: Some("Workspace".into()),
                plan_type: None,
                workspace_id: Some("workspace-1".into()),
                workspace_name: Some("Acme".into()),
            },
            expires_at,
        }
    };

    let now = ctx.clock.now_utc();
    let linear = key_for("linear");
    let slack = key_for("slack");
    let later = key_for("later");
    let user_key = OAuthCredentialKey {
        subject_kind: OAuthSubjectKind::User,
        subject_id: "user-a".into(),
        provider: "openai-codex".into(),
    };

    // An expiring row, a non-expiring row, a row expiring later, and a row of
    // a DIFFERENT subject kind that must never surface in a connector sweep.
    let row = ctx
        .meta
        .put_oauth_credential(
            candidate(&linear, Some(now + chrono::Duration::hours(1))),
            None,
        )
        .await
        .unwrap();
    assert_eq!(row.expires_at, Some(now + chrono::Duration::hours(1)));
    assert_eq!(row.status(now), OAuthCredentialStatus::Connected);
    ctx.meta
        .put_oauth_credential(candidate(&slack, None), None)
        .await
        .unwrap();
    ctx.meta
        .put_oauth_credential(
            candidate(&later, Some(now + chrono::Duration::hours(2))),
            None,
        )
        .await
        .unwrap();
    ctx.meta
        .put_oauth_credential(
            candidate(&user_key, Some(now + chrono::Duration::hours(1))),
            None,
        )
        .await
        .unwrap();

    let horizon = now + chrono::Duration::hours(6);
    let due = ctx
        .meta
        .list_oauth_credentials_due_for_refresh(OAuthSubjectKind::Connector, now, horizon, 10)
        .await
        .unwrap();
    assert_eq!(
        due.iter()
            .map(|r| r.key.provider.as_str())
            .collect::<Vec<_>>(),
        vec!["linear", "later"],
        "expiring connector rows only, ordered by expiry; non-expiring and \
         other-kind rows never surface"
    );
    let limited = ctx
        .meta
        .list_oauth_credentials_due_for_refresh(OAuthSubjectKind::Connector, now, horizon, 1)
        .await
        .unwrap();
    assert_eq!(limited.len(), 1);
    assert_eq!(limited[0].key.provider, "linear");

    // Kind-wide listing (subject_id = None): every connector credential in one
    // call — the status surface's read — and never another kind's rows.
    let all_connector = ctx
        .meta
        .list_oauth_credentials(OAuthSubjectKind::Connector, None)
        .await
        .unwrap();
    assert_eq!(
        all_connector
            .iter()
            .map(|r| r.key.provider.as_str())
            .collect::<Vec<_>>(),
        vec!["later", "linear", "slack"],
        "ordered by subject then provider; the user-kind row never surfaces"
    );

    // Same-second expiries: the (expires_at, subject_id, provider) tie-break
    // must pick the SAME subset under LIMIT on both stores. "aaa-first" ties
    // with "linear" on expiry but sorts ahead by subject id.
    let tied = OAuthCredentialKey {
        subject_kind: OAuthSubjectKind::Connector,
        subject_id: "aaa-first".into(),
        provider: "zzz".into(),
    };
    ctx.meta
        .put_oauth_credential(
            candidate(&tied, Some(now + chrono::Duration::hours(1))),
            None,
        )
        .await
        .unwrap();
    let tie_limited = ctx
        .meta
        .list_oauth_credentials_due_for_refresh(OAuthSubjectKind::Connector, now, horizon, 2)
        .await
        .unwrap();
    assert_eq!(
        tie_limited
            .iter()
            .map(|r| (r.key.subject_id.as_str(), r.key.provider.as_str()))
            .collect::<Vec<_>>(),
        vec![("aaa-first", "zzz"), ("conn-default", "linear")],
    );
    ctx.meta
        .revoke_oauth_credential(&tied, tie_limited[0].version)
        .await
        .unwrap();

    // Advisory claim: first caller wins, second loses, a lapsed claim is
    // retaken, and a claimed row leaves the due list until the claim lapses.
    let until = now + chrono::Duration::minutes(5);
    assert!(ctx
        .meta
        .claim_oauth_refresh(&linear, now, until)
        .await
        .unwrap());
    assert!(!ctx
        .meta
        .claim_oauth_refresh(&linear, now, until)
        .await
        .unwrap());
    let due = ctx
        .meta
        .list_oauth_credentials_due_for_refresh(OAuthSubjectKind::Connector, now, horizon, 10)
        .await
        .unwrap();
    assert_eq!(
        due.iter()
            .map(|r| r.key.provider.as_str())
            .collect::<Vec<_>>(),
        vec!["later"]
    );
    ctx.clock.advance(Duration::from_secs(6 * 60));
    let after_lapse = ctx.clock.now_utc();
    assert!(ctx
        .meta
        .claim_oauth_refresh(
            &linear,
            after_lapse,
            after_lapse + chrono::Duration::minutes(5)
        )
        .await
        .unwrap());
    assert!(matches!(
        ctx.meta
            .claim_oauth_refresh(&key_for("absent"), after_lapse, until)
            .await,
        Ok(false)
    ));

    // Version-fenced broken mark: a moved version means a concurrent refresh
    // won — Conflict, reload the winner, never declare the row dead.
    let winner = ctx
        .meta
        .put_oauth_credential(
            candidate(&linear, Some(after_lapse + chrono::Duration::hours(24))),
            Some(row.version),
        )
        .await
        .unwrap();
    assert_eq!(winner.version, row.version + 1);
    assert!(matches!(
        ctx.meta
            .mark_oauth_credential_broken(&linear, row.version, "invalid_grant")
            .await,
        Err(MetaError::Conflict(_))
    ));
    assert!(matches!(
        ctx.meta
            .mark_oauth_credential_broken(&key_for("absent"), 1, "invalid_grant")
            .await,
        Err(MetaError::NotFound)
    ));
    let broken = ctx
        .meta
        .mark_oauth_credential_broken(&linear, winner.version, "invalid_grant")
        .await
        .unwrap();
    assert_eq!(
        broken.version, winner.version,
        "the mark is not a bundle write"
    );
    assert!(broken.broken_at.is_some());
    assert_eq!(broken.broken_reason.as_deref(), Some("invalid_grant"));
    assert_eq!(
        broken.status(ctx.clock.now_utc()),
        OAuthCredentialStatus::Broken
    );
    assert!(matches!(
        ctx.meta
            .mark_oauth_credential_broken(&linear, winner.version, "invalid_grant")
            .await,
        Err(MetaError::Conflict(_))
    ));

    // Broken rows leave the due list AND refuse claims; a successful publish
    // (reconnect) clears the mark and the claim in the same write.
    let broken_now = ctx.clock.now_utc();
    let due = ctx
        .meta
        .list_oauth_credentials_due_for_refresh(
            OAuthSubjectKind::Connector,
            broken_now,
            broken_now + chrono::Duration::hours(48),
            10,
        )
        .await
        .unwrap();
    assert!(!due.iter().any(|r| r.key.provider == "linear"));
    assert!(!ctx
        .meta
        .claim_oauth_refresh(
            &linear,
            broken_now,
            broken_now + chrono::Duration::minutes(5)
        )
        .await
        .unwrap());
    let repaired = ctx
        .meta
        .put_oauth_credential(
            candidate(&linear, Some(broken_now + chrono::Duration::hours(24))),
            Some(broken.version),
        )
        .await
        .unwrap();
    assert!(repaired.broken_at.is_none());
    assert!(repaired.broken_reason.is_none());
    assert_eq!(
        repaired.status(broken_now),
        OAuthCredentialStatus::Connected
    );
    assert!(ctx
        .meta
        .claim_oauth_refresh(
            &linear,
            broken_now,
            broken_now + chrono::Duration::minutes(5)
        )
        .await
        .unwrap());

    // Unowned finish: any replica may complete a pending, unexpired redirect
    // flow; the pending→terminal transition is the fence.
    let flow_now = ctx.clock.now_utc();
    let flow_id = uuid::Uuid::parse_str("10600000-0000-4000-8000-000000000011").unwrap();
    ctx.meta
        .create_oauth_flow(OAuthFlow {
            id: flow_id,
            key: linear.clone(),
            owner_replica: "replica-a".into(),
            lease_expires_at: flow_now + chrono::Duration::minutes(10),
            expires_at: flow_now + chrono::Duration::minutes(10),
            status: OAuthFlowStatus::Pending,
            error_code: None,
            created_at: flow_now,
            updated_at: flow_now,
        })
        .await
        .unwrap();
    assert!(matches!(
        ctx.meta
            .finish_oauth_flow_unowned(flow_id, OAuthFlowStatus::Pending, None)
            .await,
        Err(MetaError::Conflict(_))
    ));
    // The pending flow is findable by key (redirect begin cancels stale
    // attempts through this) and other keys see nothing.
    let pending = ctx.meta.get_pending_oauth_flow(&linear).await.unwrap();
    assert_eq!(pending.map(|f| f.id), Some(flow_id));
    assert!(ctx
        .meta
        .get_pending_oauth_flow(&key_for("absent"))
        .await
        .unwrap()
        .is_none());
    ctx.meta
        .finish_oauth_flow_unowned(flow_id, OAuthFlowStatus::Succeeded, None)
        .await
        .unwrap();
    assert!(
        ctx.meta
            .get_pending_oauth_flow(&linear)
            .await
            .unwrap()
            .is_none(),
        "a finished flow is no longer pending"
    );
    assert!(matches!(
        ctx.meta
            .finish_oauth_flow_unowned(flow_id, OAuthFlowStatus::Cancelled, None)
            .await,
        Err(MetaError::Conflict(_)),
    ));
    assert!(matches!(
        ctx.meta
            .finish_oauth_flow_unowned(
                uuid::Uuid::parse_str("10600000-0000-4000-8000-000000000012").unwrap(),
                OAuthFlowStatus::Succeeded,
                None,
            )
            .await,
        Err(MetaError::NotFound)
    ));

    let expired_id = uuid::Uuid::parse_str("10600000-0000-4000-8000-000000000013").unwrap();
    let expired_now = ctx.clock.now_utc();
    ctx.meta
        .create_oauth_flow(OAuthFlow {
            id: expired_id,
            key: key_for("slack"),
            owner_replica: "replica-a".into(),
            lease_expires_at: expired_now + chrono::Duration::minutes(10),
            expires_at: expired_now + chrono::Duration::seconds(5),
            status: OAuthFlowStatus::Pending,
            error_code: None,
            created_at: expired_now,
            updated_at: expired_now,
        })
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(6));
    assert!(matches!(
        ctx.meta
            .finish_oauth_flow_unowned(expired_id, OAuthFlowStatus::Succeeded, None)
            .await,
        Err(MetaError::Conflict(_)),
    ));
}

conformance!(
    t_registry_credential_aws_ecr,
    super::registry_credential_aws_ecr
);
conformance!(
    t_oauth_credential_and_flow,
    super::oauth_credential_and_flow
);

/// ADR 0122: the `aws_ecr` registry-credential kind round-trips
/// identically on both stores — upsert (the PG half exercises the
/// migration-0118 `auth_kind` CHECK), for-host lookup preserving the
/// variant payload, the upsert-replace path, and the list surface.
async fn registry_credential_aws_ecr(ctx: &Ctx) {
    use engram_core::types::registry::{
        RegistryAuthSpec, RegistryCredential, RegistryCredentialSummary,
    };

    let host = "123456789012.dkr.ecr.us-west-2.amazonaws.com";
    let cred = RegistryCredential {
        id: uuid::Uuid::from_u128(0xEC41),
        registry_host: host.into(),
        auth: RegistryAuthSpec::AwsEcr {
            assume_role_arn: Some("arn:aws:iam::123456789012:role/pull".into()),
        },
        created_at: ctx.clock.now_utc(),
        updated_at: None,
    };
    ctx.meta
        .upsert_registry_credential(cred.clone())
        .await
        .unwrap();

    let row = ctx
        .meta
        .registry_credential_for_host(host)
        .await
        .unwrap()
        .expect("row must round-trip");
    match &row.auth {
        RegistryAuthSpec::AwsEcr { assume_role_arn } => assert_eq!(
            assume_role_arn.as_deref(),
            Some("arn:aws:iam::123456789012:role/pull")
        ),
        other => panic!("expected AwsEcr, got kind `{}`", other.kind()),
    }
    let summary = RegistryCredentialSummary::from(row);
    assert_eq!(summary.auth_kind, "aws_ecr");
    assert_eq!(
        summary.auth_principal.as_deref(),
        Some("arn:aws:iam::123456789012:role/pull")
    );

    // Upsert-replace on the same host: flip to the ambient (None)
    // shape. Same CHECK value, exercises the ON CONFLICT path.
    ctx.meta
        .upsert_registry_credential(RegistryCredential {
            auth: RegistryAuthSpec::AwsEcr {
                assume_role_arn: None,
            },
            ..cred
        })
        .await
        .unwrap();
    let row = ctx
        .meta
        .registry_credential_for_host(host)
        .await
        .unwrap()
        .expect("row survives replace");
    assert!(matches!(
        row.auth,
        RegistryAuthSpec::AwsEcr {
            assume_role_arn: None
        }
    ));

    // Exactly one row for the host in the list surface.
    let all = ctx.meta.list_registry_credentials().await.unwrap();
    assert_eq!(
        all.iter().filter(|c| c.registry_host == host).count(),
        1,
        "replace must not duplicate the host row"
    );
}
conformance!(t_oauth_refresh_scheduling, super::oauth_refresh_scheduling);
conformance!(
    t_user_connector_subject_kind,
    super::user_connector_subject_kind
);
conformance!(
    t_parked_lifecycle_and_eviction_settle,
    super::parked_lifecycle_and_eviction_settle
);
conformance!(
    t_resident_sandbox_assignments_state_matrix,
    super::resident_sandbox_assignments_state_matrix
);
conformance!(t_session_labels, super::session_labels);
conformance!(
    t_session_credential_values,
    super::session_credential_values
);
conformance!(t_session_lifecycle, super::session_lifecycle);
conformance!(
    t_binding_disposition_contract,
    super::binding_disposition_contract
);
conformance!(t_session_exec_event_at, super::session_exec_event_at);
conformance!(
    t_tool_call_completed_exists,
    super::tool_call_completed_exists
);
conformance!(
    t_session_exec_output_high_water,
    super::session_exec_output_high_water
);
conformance!(t_list_host_lost_sessions, super::list_host_lost_sessions);
conformance!(
    t_latest_snapshot_reports_recoverable_flag,
    super::latest_snapshot_reports_recoverable_flag
);
conformance!(t_terminate_and_delta, super::terminate_and_delta);
conformance!(t_host_fc_snapshot_version, super::host_fc_snapshot_version);
conformance!(
    t_enable_job_claim_boundary,
    super::enable_job_claim_boundary
);
conformance!(
    t_capture_job_scan_boundary,
    super::capture_job_scan_boundary
);
conformance!(t_queue_fifo, super::queue_fifo);
conformance!(t_dead_host_lease, super::dead_host_lease);
conformance!(t_host_binding_lease, super::host_binding_lease);
conformance!(t_sandbox_tombstones, super::sandbox_tombstones);
conformance!(t_ops_pipeline, super::ops_pipeline);
conformance!(
    t_op_requeue_wait_refunds_the_attempt,
    super::op_requeue_wait_refunds_the_attempt
);
conformance!(t_op_terminal_writes, super::op_terminal_writes);
conformance!(t_op_resume_failure_streak, super::op_resume_failure_streak);
conformance!(
    t_op_wake_queued_kind_counts_due_ops,
    super::op_wake_queued_kind_counts_due_ops
);
conformance!(t_ops_idempotency, super::ops_idempotency);
conformance!(
    t_op_latest_for_kind_reads_terminal_mints,
    super::op_latest_for_kind_reads_terminal_mints
);
conformance!(t_fenced_transition, super::fenced_transition);
conformance!(
    t_fenced_transition_with_events,
    super::fenced_transition_with_events
);
conformance!(t_evacuating_edges, super::evacuating_edges);
conformance!(t_outbox_flow, super::outbox_flow);
conformance!(t_snapshot_durable_head, super::snapshot_durable_head);
conformance!(t_gc_candidates, super::gc_candidates);
conformance!(t_gc_candidates_batched, super::gc_candidates_batched);
conformance!(
    t_gc_candidates_backlog_cap,
    super::gc_candidates_backlog_cap
);
conformance!(
    t_gc_candidates_shard_range,
    super::gc_candidates_shard_range
);
conformance!(t_chunk_gc_sweep_lease, super::chunk_gc_sweep_lease);
conformance!(
    t_chunk_gc_sweep_checkpoint,
    super::chunk_gc_sweep_checkpoint
);
conformance!(t_host_lifecycle, super::host_lifecycle);
conformance!(t_bundle_pin_set_union, super::bundle_pin_set_union);

/// Issue #722 (R3): the reservation predicate is UNCONDITIONAL — a
/// `pending` pinned to a host holds its budget (visible through
/// placement_no_fit_details' free_mib) for as long as it is `pending`,
/// whether fresh, aged, live-op, or op-less. There is no crash-orphan
/// wall-age exclusion: an aged op-less orphan STILL reserves until the
/// ADR 0079 backstop reclaims it by a real `pending → failed` transition.
/// (Both stores must agree — the D4 conformance contract.)
async fn stale_pending_reservation(ctx: &Ctx) {
    use engram_core::types::session_op::{EnqueueOutcome, OpKind};
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let host = HostId::new();
    meta.upsert_host(host_record(host, "conf-722", now))
        .await
        .unwrap();
    let mut hb = heartbeat_fixture();
    hb.utilization =
        serde_json::from_value(serde_json::json!({"allocatable_mib": 8192})).expect("utilization");
    meta.touch_host_heartbeat(host, hb).await.unwrap();

    // A placed pending with a queued create_boot op.
    let with_op = SessionId::new();
    let ws = |sid: SessionId| engram_core::traits::metadata::SessionCreateWriteSet {
        managed_boot_selection: None,
        managed_initial_prompt: None,
        managed_creation: None,
        mcp_policy: None,
        session_id: sid,
        spec: spec("conf:722"),
        mem_budget_mib: 2048,
        cpu_budget_vcpus: 1,
        sealed_secrets: None,
        sealed_credential_values: None,
        capabilities: Vec::new(),
        integration_policy_json: None,
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            Vec::new(),
            None,
            None,
            Vec::new(),
        ),
        oauth_binding: None,
        labels: Default::default(),
    };
    let d = meta
        .reserve_and_persist_create(ws(with_op), &[host], 0)
        .await
        .unwrap();
    assert!(matches!(
        d,
        engram_core::traits::metadata::CreateDisposition::Placed(_)
    ));
    let outcome = meta
        .op_enqueue_and_claim(
            with_op,
            OpKind::CreateBoot,
            serde_json::json!({}),
            None,
            "pod",
        )
        .await
        .unwrap();
    let EnqueueOutcome::Claimed(op) = outcome else {
        panic!("claimed")
    };
    // Requeue it (a retrying boot) so the op is live-but-queued.
    assert!(meta
        .op_requeue_with_backoff(op.id, op.epoch.unwrap(), Duration::from_secs(600), "slow")
        .await
        .unwrap());

    // A placed pending with NO op (the orphan).
    let orphan = SessionId::new();
    let d = meta
        .reserve_and_persist_create(ws(orphan), &[host], 0)
        .await
        .unwrap();
    assert!(matches!(
        d,
        engram_core::traits::metadata::CreateDisposition::Placed(_)
    ));

    // Both reserve — 8192 - 2*2048 = 4096 free.
    let details = meta.placement_no_fit_details(&[host], 1, 1).await.unwrap();
    assert_eq!(details[0].free_mib, 4096);

    // R3 (#722): cross the old 10-minute horizon. BOTH pendings STILL
    // reserve — a `pending` holds its slot UNCONDITIONALLY (no wall-age /
    // op-liveness exclusion) until it LEAVES the reserving state. The old
    // predicate wrote off the op-less orphan here (6144 free), which let
    // placement re-sell a slot the ADR 0079 backstop could still revive
    // onto → Σ reserved > allocatable. The backstop reclaims a true orphan
    // by a real `pending → failed` transition (the sole reclaimer), never
    // a placement-side write-off.
    ctx.clock.advance(Duration::from_secs(11 * 60));
    let details = meta.placement_no_fit_details(&[host], 1, 1).await.unwrap();
    assert_eq!(
        details[0].free_mib, 4096,
        "R3 #722: a pending reserves unconditionally — neither the live-op \
         pending nor the aged op-less orphan may be written off while pending"
    );
}

/// ADR 0080 cheap-edit path (`update_enabled_image_config`): an in-place
/// config replace on a LIVE row is visible via `get_enabled_image`;
/// `updated_at` is stamped; an unknown uri and a soft-deleted row both
/// surface `NotFound` (the `soft_deleted_at IS NULL` guard — editing a
/// disabled image is a re-enable's job).
async fn enabled_image_config_update(ctx: &Ctx) {
    let meta = &ctx.meta;
    let uri = "conf.local/img:warm";
    let at = ctx.clock.now_utc();
    // `enabled_images.base_snapshot_id` is NOT NULL + FK to `snapshots`
    // in PG (migration 0038): stage the session-less template base
    // snapshot first (migration 0028), exactly as the enable pipeline
    // does before it upserts the row.
    let base_id = SnapshotId::new();
    let mut base_snap = snapshot(base_id, SessionId::new(), at, true);
    base_snap.session_id = None;
    meta.record_snapshot(base_snap).await.unwrap();
    let mut img = enabled_image(uri, "before", at);
    img.base_snapshot_id = Some(base_id);
    // Denormalized manifest pair: NOT NULL since migration 0043.
    img.base_snapshot_disk_manifest = Some(engram_core::types::manifest::ManifestRef::new());
    img.base_snapshot_memory_manifest = Some(engram_core::types::manifest::ManifestRef::new());
    meta.upsert_enabled_image(img).await.unwrap();

    // Unknown uri → NotFound.
    let edited = enabled_image(uri, "after", at).image_config;
    let err = meta
        .update_enabled_image_config("conf.local/nope:warm", &edited)
        .await
        .unwrap_err();
    assert!(matches!(err, MetaError::NotFound), "got {err:?}");

    // Live row → in-place replace, visible through the live-only read.
    ctx.clock.advance(Duration::from_secs(10));
    meta.update_enabled_image_config(uri, &edited)
        .await
        .unwrap();
    let row = meta
        .get_enabled_image(uri)
        .await
        .unwrap()
        .expect("row still enabled");
    assert_eq!(row.image_config.name, "after", "config replaced in place");
    assert!(row.updated_at.is_some(), "updated_at stamped on cheap edit");

    // Soft-deleted row → NotFound (the UPDATE's soft_deleted_at guard
    // matches 0 rows).
    meta.soft_delete_enabled_image(uri).await.unwrap();
    let err = meta
        .update_enabled_image_config(uri, &edited)
        .await
        .unwrap_err();
    assert!(
        matches!(err, MetaError::NotFound),
        "editing a disabled image must be NotFound: {err:?}"
    );
}

/// `capturing_disk_manifests` is the distinct disk manifests of the
/// in-flight capture jobs; a finished job leaves the set, and a row that
/// does not parse fails the read.
async fn capturing_disk_manifests_in_flight(ctx: &Ctx) {
    let meta = &ctx.meta;
    let now = ctx.clock.now_utc();
    let host = HostId::from(uuid::Uuid::from_u128(0xca9));
    meta.upsert_host(host_record(host, "capturing-host", now))
        .await
        .unwrap();
    let config = ImageConfig::default();
    let disk = |n: u128, v: u64| engram_core::types::manifest::ManifestRef {
        manifest_id: uuid::Uuid::from_u128(n),
        version: v,
    };
    let mut jobs = Vec::new();
    for (name, manifest) in [
        ("a", disk(2, 1)),
        ("b", disk(1, 3)),
        ("c", disk(2, 1)),
        ("done", disk(9, 9)),
    ] {
        let parent = meta
            .create_or_get_enable_job(&format!("conf:capturing:{name}"), None, &config)
            .await
            .unwrap()
            .id;
        let mut row = new_capture(parent);
        row.disk_manifest = manifest.to_string();
        jobs.push(meta.insert_capture_job(row).await.unwrap());
    }
    let done = meta
        .place_capture_job(jobs[3].id, &[host])
        .await
        .unwrap()
        .unwrap();
    assert!(meta
        .record_capture_job_report(&CaptureJobReport {
            job_id: done.id,
            epoch: done.epoch,
            stage: CaptureJobStage::Done,
            progress: None,
            fc_snapshot_version: None,
            terminal: Some(CaptureTerminalReport::Done {
                result_bincode: bincode::serialize(&capture_result_fixture()).unwrap(),
            }),
        })
        .await
        .unwrap());

    let mut capturing = meta.capturing_disk_manifests().await.unwrap();
    capturing.sort_by_key(|r| (r.manifest_id, r.version));
    assert_eq!(capturing, vec![disk(1, 3), disk(2, 1)]);

    let parent = meta
        .create_or_get_enable_job("conf:capturing:bad", None, &config)
        .await
        .unwrap()
        .id;
    let mut bad = new_capture(parent);
    bad.disk_manifest = "not-a-manifest".into();
    meta.insert_capture_job(bad).await.unwrap();
    assert!(matches!(
        meta.capturing_disk_manifests().await,
        Err(MetaError::Serialization(_))
    ));
}

/// The enable/capture read surface over a store with no such jobs:
/// `live_enable_work_by_host` is the empty map, while
/// `list_prestaging_refs`, `capturing_disk_manifests` and
/// `capture_assignments_for_host` are empty — and registering or
/// heartbeating a host fabricates none of them.
async fn live_enable_work_empty(ctx: &Ctx) {
    let meta = &ctx.meta;
    assert!(meta
        .live_enable_work_by_host(Duration::from_secs(45))
        .await
        .unwrap()
        .is_empty());
    assert!(meta.list_prestaging_refs().await.unwrap().is_empty());
    assert!(meta.capturing_disk_manifests().await.unwrap().is_empty());
    let host = HostId::new();
    let now = ctx.clock.now_utc();
    assert!(meta
        .capture_assignments_for_host(host)
        .await
        .unwrap()
        .is_empty());
    meta.upsert_host(host_record(host, "conf-lew", now))
        .await
        .unwrap();
    meta.touch_host_heartbeat(host, heartbeat_fixture())
        .await
        .unwrap();
    assert!(
        meta.live_enable_work_by_host(Duration::from_secs(45))
            .await
            .unwrap()
            .is_empty(),
        "a registered+heartbeating host with no jobs still has no live work"
    );
    assert!(
        meta.list_prestaging_refs().await.unwrap().is_empty(),
        "no enable jobs → nothing to prestage"
    );
    assert!(
        meta.capture_assignments_for_host(host)
            .await
            .unwrap()
            .is_empty(),
        "no capture jobs → nothing assigned to the host"
    );
}

/// `snapshot_totals`: fleet-wide count + Σ size_bytes over all snapshot
/// rows. Empty store → zeros; recording rows advances both aggregates.
async fn snapshot_totals_aggregate(ctx: &Ctx) {
    let meta = &ctx.meta;
    assert_eq!(
        meta.snapshot_totals().await.unwrap(),
        engram_core::traits::SnapshotTotals::default(),
        "empty store has zero snapshots"
    );
    let sid = meta.create_session(spec("conf:totals")).await.unwrap();
    let now = ctx.clock.now_utc();
    let mut s1 = snapshot(SnapshotId::new(), sid, now, true);
    s1.size_bytes = 1000;
    let mut s2 = snapshot(SnapshotId::new(), sid, now, true);
    s2.size_bytes = 2500;
    meta.record_snapshot(s1).await.unwrap();
    meta.record_snapshot(s2).await.unwrap();
    let totals = meta.snapshot_totals().await.unwrap();
    assert_eq!(totals.count, 2);
    assert_eq!(totals.total_bytes, 3500);
}

/// ADR 0028 rung-1 rewind: `rewind_session_to_cursor` tombstones the
/// guest-derived tail past the checkpoint cursor, EXCLUDES the
/// coordinator-fact kinds (incl. `resume_started`, added with the
/// resume-progress event, and `durability_rollback`, ADR 0090), detects
/// surviving outside-world side-effects,
/// and bumps the recovery epoch only when something actually rolled back.
/// Pins the D4 conformance obligation for the exclusion-list SQL change.
/// ADR 0105: the event stream WALKS the log in pages, feeding each read's
/// last idx back as the next `since`. That walk is only gap-free and
/// dup-free if `list_session_events_since` treats the page boundary
/// identically in both stores — a divergence between the sim's
/// `.take(limit)` and SQL `LIMIT`/`ORDER BY` would silently break the walk
/// in exactly one of them, which is the failure a single-store test cannot
/// see.
///
/// The store method itself is unchanged by that ADR, so D4 does not compel
/// this scenario; the new paging DEPENDS on the boundary agreeing, so it
/// earns one anyway.
async fn list_session_events_pages_without_gap_or_dup(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta.create_session(spec("conf:paging")).await.unwrap();

    // Deliberately not a multiple of the page size, so the walk ends on a
    // SHORT page (the ordinary case) rather than an exactly-full one.
    const TOTAL: i64 = 25;
    const PAGE: i64 = 10;
    for n in 0..TOTAL {
        meta.append_session_event(id, "agent_message", serde_json::json!({ "n": n }))
            .await
            .unwrap();
    }

    // Walk exactly the way the stream does: read above the cursor, then
    // advance the cursor to the last idx returned.
    let mut cursor = -1i64;
    let mut walked = Vec::new();
    let mut reads = 0;
    loop {
        let page = meta
            .list_session_events_since(id, cursor, PAGE)
            .await
            .unwrap();
        reads += 1;
        assert!(
            page.len() as i64 <= PAGE,
            "a page must never exceed the requested limit"
        );
        // Ascending order is what makes the cursor monotonic; assert it
        // rather than trusting it.
        assert!(
            page.windows(2).all(|w| w[0].idx < w[1].idx),
            "page must be in strictly ascending idx order"
        );
        let full = page.len() as i64 == PAGE;
        for ev in &page {
            assert!(
                ev.idx > cursor,
                "page must contain only events above `since`"
            );
            walked.push(ev.idx);
        }
        if let Some(last) = page.last() {
            cursor = last.idx;
        }
        if !full {
            break;
        }
        assert!(reads < 10, "walk failed to terminate");
    }

    let expected: Vec<i64> = (0..TOTAL).collect();
    assert_eq!(
        walked, expected,
        "the walk reconstructs the whole log exactly once"
    );
    // We do NOT assert an exact read count. The number of reads is an
    // implementation detail of the page size. The behavior that matters is
    // above: no gap, no duplicate, and the walk terminates.

    // At the tail, a further read returns nothing and must NOT rewind the
    // cursor — the stream relies on this to stop walking.
    let past_tail = meta
        .list_session_events_since(id, cursor, PAGE)
        .await
        .unwrap();
    assert!(past_tail.is_empty(), "no events past the tail");

    // An exactly-full final page must also terminate: walking from a
    // cursor that leaves precisely PAGE events behind takes one full read
    // plus one empty one.
    let boundary_cursor = TOTAL - 1 - PAGE;
    let full_page = meta
        .list_session_events_since(id, boundary_cursor, PAGE)
        .await
        .unwrap();
    assert_eq!(
        full_page.len() as i64,
        PAGE,
        "boundary page is exactly full"
    );
    let after_full = meta
        .list_session_events_since(id, full_page.last().unwrap().idx, PAGE)
        .await
        .unwrap();
    assert!(
        after_full.is_empty(),
        "an exactly-full final page is followed by an empty read, not a repeat"
    );
}

// ---------------------------------------------------------------------------
// Windowed transcript reads (`list_session_events_window`)
//
// D4 obligation for the new store method. The web transcript opens on the
// LAST page and backfills upward, so a backward page that overlaps or skips
// at the boundary duplicates or loses transcript lines — a defect only a
// two-store test can catch, because sim `.rev().take()` and SQL
// `ORDER BY idx DESC LIMIT` are different code with the same contract.
// ---------------------------------------------------------------------------

/// Read the whole window with the direction/filters spelled out, so each
/// scenario below reads as the property it asserts.
async fn window(
    ctx: &Ctx,
    id: SessionId,
    cursor: EventCursor,
    limit: i64,
    kinds: &[&str],
    tool_names: &[&str],
) -> Vec<engram_core::types::PersistedEvent> {
    let kinds: Vec<String> = kinds.iter().map(|s| s.to_string()).collect();
    let tools: Vec<String> = tool_names.iter().map(|s| s.to_string()).collect();
    ctx.meta
        .list_session_events_window(id, cursor, limit, &kinds, &tools)
        .await
        .unwrap()
}

fn idxs(events: &[engram_core::types::PersistedEvent]) -> Vec<i64> {
    events.iter().map(|e| e.idx).collect()
}

/// Every page, both directions, arrives in ascending idx order — the
/// property that lets one renderer draw a forward and a backward page.
fn assert_ascending(page: &[engram_core::types::PersistedEvent]) {
    assert!(
        page.windows(2).all(|w| w[0].idx < w[1].idx),
        "a page must be in strictly ascending idx order, got {:?}",
        idxs(page)
    );
}

/// (a) The backward walk is the forward walk. Paging backward from the tail
/// and concatenating the pages yields the SAME sequence as paging forward
/// from -1, and the two directions meet exactly at a shared boundary:
/// `Before(k)` ++ `After(k - 1)` is the whole log, no gap, no duplicate.
async fn events_backward_walk_equals_forward_walk(ctx: &Ctx) {
    let id = ctx
        .meta
        .create_session(spec("conf:window-back"))
        .await
        .unwrap();

    // Not a multiple of the page size, so both walks end on a SHORT page.
    const TOTAL: i64 = 25;
    const PAGE: i64 = 10;
    for n in 0..TOTAL {
        ctx.meta
            .append_session_event(id, "agent_message", serde_json::json!({ "n": n }))
            .await
            .unwrap();
    }

    let mut forward = Vec::new();
    let mut cursor = -1i64;
    loop {
        let page = window(ctx, id, EventCursor::After(cursor), PAGE, &[], &[]).await;
        if page.is_empty() {
            break;
        }
        assert!(page.len() as i64 <= PAGE, "page must respect the limit");
        assert_ascending(&page);
        cursor = page.last().unwrap().idx;
        forward.extend(idxs(&page));
    }
    assert_eq!(forward, (0..TOTAL).collect::<Vec<_>>());

    // Backward: anchor at "below every idx", then re-anchor on the FIRST
    // idx of the page just read (the transcript's backfill loop).
    let mut backward: Vec<i64> = Vec::new();
    let mut anchor = i64::MAX;
    let mut reads = 0;
    loop {
        let page = window(ctx, id, EventCursor::Before(anchor), PAGE, &[], &[]).await;
        reads += 1;
        assert!(reads < 10, "backward walk failed to terminate");
        if page.is_empty() {
            break;
        }
        assert!(page.len() as i64 <= PAGE, "page must respect the limit");
        assert_ascending(&page);
        assert!(
            page.iter().all(|e| e.idx < anchor),
            "a backward page must stay strictly below its anchor"
        );
        anchor = page.first().unwrap().idx;
        let mut head = idxs(&page);
        head.extend(std::mem::take(&mut backward));
        backward = head;
    }
    assert_eq!(
        backward, forward,
        "the backward walk reconstructs the same log as the forward walk"
    );

    // The boundary itself: one backward page and one forward page taken at
    // the same idx tile the log exactly once.
    let boundary = TOTAL / 2;
    let below = window(ctx, id, EventCursor::Before(boundary), TOTAL, &[], &[]).await;
    let above = window(ctx, id, EventCursor::After(boundary - 1), TOTAL, &[], &[]).await;
    let mut joined = idxs(&below);
    joined.extend(idxs(&above));
    assert_eq!(
        joined,
        (0..TOTAL).collect::<Vec<_>>(),
        "Before(k) ++ After(k-1) is contiguous: no gap, no duplicate"
    );
}

/// Append the mixed transcript the filter scenarios read: three tools, all
/// four tool kinds, a non-tool kind, and one malformed tool event with no
/// name field at all.
async fn seed_mixed_transcript(ctx: &Ctx, id: SessionId) {
    let ev: &[(&str, serde_json::Value)] = &[
        ("agent_message", serde_json::json!({"text": "planning"})),
        (
            "tool_call_requested",
            serde_json::json!({"name": "Edit", "tool_call_id": "t1"}),
        ),
        (
            "tool_call_started",
            serde_json::json!({"tool_name": "Edit", "tool_call_id": "t1"}),
        ),
        (
            "tool_call_completed",
            serde_json::json!({"tool_name": "Edit", "tool_call_id": "t1"}),
        ),
        (
            "tool_result_submitted",
            serde_json::json!({"tool_call_id": "t1"}),
        ),
        ("status_changed", serde_json::json!({"to": "running"})),
        (
            "tool_call_requested",
            serde_json::json!({"name": "Bash", "tool_call_id": "t2"}),
        ),
        (
            "tool_call_started",
            serde_json::json!({"tool_name": "Bash", "tool_call_id": "t2"}),
        ),
        (
            "tool_call_completed",
            serde_json::json!({"tool_name": "Bash", "tool_call_id": "t2"}),
        ),
        (
            "tool_result_submitted",
            serde_json::json!({"tool_call_id": "t2"}),
        ),
        ("agent_message", serde_json::json!({"text": "done"})),
        // Malformed on purpose: a tool kind whose payload carries NO name.
        // The contract says "no name, no filter", so it must pass through.
        (
            "tool_call_started",
            serde_json::json!({"tool_call_id": "t3"}),
        ),
    ];
    for (kind, payload) in ev {
        ctx.meta
            .append_session_event(id, kind, payload.clone())
            .await
            .unwrap();
    }
}

/// (b) A filtered read is the unfiltered read, filtered. The store may run
/// the predicate in SQL, but it must not change WHICH events a caller sees —
/// only how many bytes cross the wire to get them.
async fn events_kind_filter_equals_in_memory_filter(ctx: &Ctx) {
    let id = ctx
        .meta
        .create_session(spec("conf:window-kinds"))
        .await
        .unwrap();
    seed_mixed_transcript(ctx, id).await;

    let all = window(ctx, id, EventCursor::After(-1), 1000, &[], &[]).await;
    for selection in [
        vec!["agent_message"],
        vec!["tool_call_requested"],
        vec!["agent_message", "status_changed"],
        // A kind nobody appended: an empty page, NOT "every kind".
        vec!["no_such_kind"],
    ] {
        let filtered = window(ctx, id, EventCursor::After(-1), 1000, &selection, &[]).await;
        let expected: Vec<i64> = all
            .iter()
            .filter(|e| selection.contains(&e.kind.as_str()))
            .map(|e| e.idx)
            .collect();
        assert_eq!(
            idxs(&filtered),
            expected,
            "kinds={selection:?} must select exactly the in-memory filter"
        );
        assert_ascending(&filtered);

        // The same must hold backward — the filter runs INSIDE the
        // newest-first subquery, so a broken one silently returns the
        // newest N events of the WRONG kind.
        let back = window(
            ctx,
            id,
            EventCursor::Before(i64::MAX),
            1000,
            &selection,
            &[],
        )
        .await;
        assert_eq!(idxs(&back), expected, "backward kinds={selection:?}");
    }

    // The empty list is "every kind", never "no kind".
    assert_eq!(
        idxs(&window(ctx, id, EventCursor::After(-1), 1000, &[], &[]).await),
        idxs(&all),
        "an empty kinds list keeps every kind"
    );
}

/// (c) `tool_names` filters the kinds that CARRY a name
/// (`tool_call_requested` reads `name`, started/completed read `tool_name`)
/// and passes through every kind that does not — `tool_result_submitted`,
/// which holds only a `tool_call_id`, plus every non-tool kind the caller
/// selected. This is the documented rule; it is asserted here because a
/// store that "helpfully" drops the un-named kinds loses tool results the
/// caller explicitly asked for.
async fn events_tool_name_filter_spares_nameless_kinds(ctx: &Ctx) {
    let id = ctx
        .meta
        .create_session(spec("conf:window-tools"))
        .await
        .unwrap();
    seed_mixed_transcript(ctx, id).await;

    let all = window(ctx, id, EventCursor::After(-1), 1000, &[], &[]).await;
    let expect_for = |tools: &[&str]| -> Vec<i64> {
        all.iter()
            .filter(|e| match e.tool_name() {
                Some(name) => tools.contains(&name),
                // No name field (or a malformed payload): never filtered.
                None => true,
            })
            .map(|e| e.idx)
            .collect()
    };

    for tools in [
        vec!["Edit"],
        vec!["Bash"],
        vec!["Edit", "Bash"],
        vec!["Grep"],
    ] {
        let got = window(ctx, id, EventCursor::After(-1), 1000, &[], &tools).await;
        assert_eq!(
            idxs(&got),
            expect_for(&tools),
            "tool_names={tools:?} keeps that tool plus every nameless kind"
        );
        assert_ascending(&got);
        let back = window(ctx, id, EventCursor::Before(i64::MAX), 1000, &[], &tools).await;
        assert_eq!(
            idxs(&back),
            expect_for(&tools),
            "backward tool_names={tools:?}"
        );
    }

    // Named checks on the four tool kinds + a non-tool kind, so a change to
    // the kind→field map fails here with a legible message.
    let edit_only = window(ctx, id, EventCursor::After(-1), 1000, &[], &["Edit"]).await;
    let kept: Vec<(&str, Option<&str>)> = edit_only
        .iter()
        .map(|e| (e.kind.as_str(), e.tool_name()))
        .collect();
    assert!(
        kept.contains(&("tool_call_requested", Some("Edit"))),
        "requested reads `name`: {kept:?}"
    );
    assert!(
        kept.contains(&("tool_call_started", Some("Edit")))
            && kept.contains(&("tool_call_completed", Some("Edit"))),
        "started/completed read `tool_name`: {kept:?}"
    );
    assert_eq!(
        kept.iter()
            .filter(|(k, _)| *k == "tool_result_submitted")
            .count(),
        2,
        "both results pass through: they carry no tool name"
    );
    assert_eq!(
        kept.iter()
            .filter(|(k, _)| *k == "tool_call_started")
            .count(),
        2,
        "the malformed nameless `tool_call_started` passes through too: {kept:?}"
    );
    assert!(
        kept.iter().any(|(k, _)| *k == "agent_message")
            && kept.iter().any(|(k, _)| *k == "status_changed"),
        "non-tool kinds are unaffected by tool_names: {kept:?}"
    );
    assert!(
        !kept.contains(&("tool_call_started", Some("Bash"))),
        "the other tool's named events are gone: {kept:?}"
    );

    // Both filters intersect: the kind narrows the rows, the tool name
    // narrows the NAMED ones inside that kind. The nameless
    // `tool_call_started` survives here too — the "no name, no filter" rule
    // is a property of the ROW, not of how the caller reached it.
    let started_edit = window(
        ctx,
        id,
        EventCursor::After(-1),
        1000,
        &["tool_call_started"],
        &["Edit"],
    )
    .await;
    assert!(
        started_edit.iter().all(|e| e.kind == "tool_call_started"),
        "the kind filter still applies with a tool filter"
    );
    assert_eq!(
        started_edit
            .iter()
            .map(|e| e.tool_name())
            .collect::<Vec<_>>(),
        vec![Some("Edit"), None],
        "the Edit start, plus the nameless start that no tool filter removes"
    );
}

/// (d) The backward anchor at the two extremes: `Before(0)` is below the
/// first idx, so the page is EMPTY (never "the whole log"), and an anchor
/// past the tail returns the last page, the same one `Before(i64::MAX)`
/// gives. These are the two anchors a transcript hits first — one at the
/// top of the scrollback, one on the very first open.
async fn events_before_bounds_are_empty_and_tail(ctx: &Ctx) {
    let id = ctx
        .meta
        .create_session(spec("conf:window-bounds"))
        .await
        .unwrap();
    const TOTAL: i64 = 12;
    for n in 0..TOTAL {
        ctx.meta
            .append_session_event(id, "agent_message", serde_json::json!({ "n": n }))
            .await
            .unwrap();
    }

    assert!(
        window(ctx, id, EventCursor::Before(0), 100, &[], &[])
            .await
            .is_empty(),
        "Before(0) is strictly below the first event: an empty page"
    );
    // Negative anchors are equally empty, not an error.
    assert!(
        window(ctx, id, EventCursor::Before(-5), 100, &[], &[])
            .await
            .is_empty(),
        "a negative anchor is empty, not a wrap-around"
    );

    let past_tail = window(ctx, id, EventCursor::Before(TOTAL + 100), 5, &[], &[]).await;
    let newest = window(ctx, id, EventCursor::Before(i64::MAX), 5, &[], &[]).await;
    assert_eq!(
        idxs(&past_tail),
        (TOTAL - 5..TOTAL).collect::<Vec<_>>(),
        "an anchor past the tail yields the newest page, re-ascended"
    );
    assert_eq!(idxs(&newest), idxs(&past_tail), "past-the-tail == i64::MAX");

    // And it agrees with the tail wrapper, which is the same window.
    let tail = ctx.meta.list_session_events_tail(id, 5).await.unwrap();
    assert_eq!(
        idxs(&tail),
        idxs(&newest),
        "the tail wrapper is this window"
    );

    // A session with no events at all is empty in both directions.
    let empty = ctx
        .meta
        .create_session(spec("conf:window-empty"))
        .await
        .unwrap();
    assert!(
        window(ctx, empty, EventCursor::Before(i64::MAX), 10, &[], &[])
            .await
            .is_empty()
    );
    assert!(window(ctx, empty, EventCursor::After(-1), 10, &[], &[])
        .await
        .is_empty());
}

/// (e) The limit means the same thing in both directions: a positive limit
/// takes from the anchor's end, and a non-positive one is an EMPTY page,
/// never "unlimited". The second half matters most — a caller that clamps
/// badly must get nothing, not a whole-session read.
async fn events_limit_clamps_identically_both_directions(ctx: &Ctx) {
    let id = ctx
        .meta
        .create_session(spec("conf:window-limit"))
        .await
        .unwrap();
    const TOTAL: i64 = 8;
    for n in 0..TOTAL {
        ctx.meta
            .append_session_event(id, "agent_message", serde_json::json!({ "n": n }))
            .await
            .unwrap();
    }

    for limit in [0i64, -1, -1000] {
        assert!(
            window(ctx, id, EventCursor::After(-1), limit, &[], &[])
                .await
                .is_empty(),
            "forward limit {limit} is an empty page"
        );
        assert!(
            window(ctx, id, EventCursor::Before(i64::MAX), limit, &[], &[])
                .await
                .is_empty(),
            "backward limit {limit} is an empty page"
        );
    }

    // A limit takes from the anchor's end: the OLDEST n forward, the
    // NEWEST n backward.
    for limit in [1i64, 3, TOTAL - 1] {
        let fwd = window(ctx, id, EventCursor::After(-1), limit, &[], &[]).await;
        assert_eq!(idxs(&fwd), (0..limit).collect::<Vec<_>>());
        let back = window(ctx, id, EventCursor::Before(i64::MAX), limit, &[], &[]).await;
        assert_eq!(idxs(&back), (TOTAL - limit..TOTAL).collect::<Vec<_>>());
    }

    // A limit larger than the log returns the whole log, both ways.
    let fwd = window(ctx, id, EventCursor::After(-1), TOTAL * 10, &[], &[]).await;
    let back = window(ctx, id, EventCursor::Before(i64::MAX), TOTAL * 10, &[], &[]).await;
    assert_eq!(idxs(&fwd), (0..TOTAL).collect::<Vec<_>>());
    assert_eq!(idxs(&back), (0..TOTAL).collect::<Vec<_>>());
}

async fn rewind_excludes_coordinator_facts(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta.create_session(spec("conf:rewind")).await.unwrap();

    // Anchor event AT the checkpoint cursor — never rolled back (idx <= cursor).
    let cursor = meta
        .append_session_event(id, "status_changed", serde_json::json!({"to": "idle"}))
        .await
        .unwrap();

    // The post-checkpoint tail: a mix of excluded coordinator facts and
    // rewindable guest-derived events, plus two surviving side-effects.
    meta.append_session_event(
        id,
        "prompt_received",
        serde_json::json!({"prompt_id": "p1"}),
    )
    .await
    .unwrap();
    meta.append_session_event(id, "resume_started", serde_json::json!({}))
        .await
        .unwrap();
    meta.append_session_event(
        id,
        "agent_message",
        serde_json::json!({"role": "assistant", "text": "hi"}),
    )
    .await
    .unwrap();
    meta.append_session_event(
        id,
        "integration_asset",
        serde_json::json!({
            "provider": "forge",
            "asset_kind": "pull_request",
            "surface": "asset",
            "data": {"title": "PR #5"}
        }),
    )
    .await
    .unwrap();
    meta.append_session_event(id, "tool_call_started", serde_json::json!({"tool": "bash"}))
        .await
        .unwrap();
    meta.append_session_event(
        id,
        "file_shared",
        serde_json::json!({"caption": "my notes", "artifact_id": "art1"}),
    )
    .await
    .unwrap();
    meta.append_session_event(id, "harness_idle", serde_json::json!({}))
        .await
        .unwrap();
    // ADR 0107: a mode directive is user intent — it survives a rewind.
    meta.append_session_event(
        id,
        "harness_mode_changed",
        serde_json::json!({"mode": "plan"}),
    )
    .await
    .unwrap();
    // ADR 0090: the durability-rollback marker is a coordinator fact that
    // survives the very rewind it warns about — it must NOT tombstone.
    meta.append_session_event(
        id,
        "durability_rollback",
        serde_json::json!({
            "sandbox_id": "sb-1",
            "rewind_disk_manifest": {"manifest_id": "00000000-0000-0000-0000-000000000000", "version": 3},
            "reason": "quarantined-survivor evict budget exhausted; VM destroyed"
        }),
    )
    .await
    .unwrap();

    // Rewind everything after the anchor.
    let summary = meta.rewind_session_to_cursor(id, cursor).await.unwrap();

    // Only the guest-history events roll back (the assistant
    // agent_message, integration_asset, tool_call_started = 3). The
    // coordinator facts (prompt_received, resume_started, harness_idle,
    // harness_mode_changed, durability_rollback), the anchor
    // status_changed, AND user input (file_shared) survive — the
    // positive-provenance predicate defaults to keep.
    assert_eq!(summary.rolled_back, 3, "rolled_back count");
    assert_eq!(summary.through_idx, cursor, "through_idx is the cursor");
    assert_eq!(summary.recovery_epoch, 1, "epoch bumped once");
    assert_eq!(
        summary.surviving_side_effects,
        vec!["A forge pull_request was produced and still exists: PR #5".to_string()],
        "surviving side-effects: only the tombstoned integration asset — \
         file_shared survives the rewind, so its event stays visible and \
         needs no note",
    );

    // Per-event tombstone state must agree across stores: only
    // guest-history kinds are tombstoned; everything else stays live.
    let events = meta
        .list_session_events_since(id, cursor, 1000)
        .await
        .unwrap();
    for e in &events {
        let guest_history = matches!(
            e.kind.as_str(),
            "agent_message" | "integration_asset" | "tool_call_started"
        );
        assert_eq!(
            e.rewound_at.is_some(),
            guest_history,
            "kind {} rewound_at (guest_history={guest_history})",
            e.kind
        );
    }

    // A newly appended event carries the bumped epoch.
    meta.append_session_event(id, "agent_message", serde_json::json!({"text": "post"}))
        .await
        .unwrap();
    let tail = meta
        .list_session_events_since(id, cursor, 1000)
        .await
        .unwrap();
    let post = tail.last().unwrap();
    assert_eq!(post.recovery_epoch, 1, "post-rewind event carries epoch 1");

    // A second rewind with the head already at/after the cursor rolls back
    // nothing and does NOT bump the epoch again (zero-rows early return).
    let head = post.idx;
    let again = meta.rewind_session_to_cursor(id, head).await.unwrap();
    assert_eq!(again.rolled_back, 0, "nothing left to roll back");
    assert_eq!(again.recovery_epoch, 0, "default summary on a no-op rewind");
    assert_eq!(again.surviving_side_effects, Vec::<String>::new());
}

/// The two session clocks are independent, and both stores must move them
/// on exactly the same triggers.
///
/// `last_active_at` is the STATE-MACHINE clock: stamped at create and by
/// every `transition_session`. `last_event_at` is the ACTIVITY clock
/// (migration 0068): `None` until the first event, then bumped by every
/// `append_session_event`. Crossing them is a live bug in both directions —
/// the eviction scanner keys its idempotency dedup on `last_active_at`
/// staying frozen across an event append, and the orchestrator's task list
/// orders on `last_event_at` NOT moving when a session merely changes state.
async fn session_activity_clock_is_independent(ctx: &Ctx) {
    let meta = &ctx.meta;
    let created_at = ctx.clock.now_utc();
    let id = meta.create_session(spec("conf:activity")).await.unwrap();

    // A session that has not emitted an event has no activity clock — the
    // orchestrator's fallback to `last_active_at` depends on the NULL.
    let s = meta.get_session(id).await.unwrap();
    assert_eq!(s.last_active_at, created_at);
    assert_eq!(s.last_event_at, None, "no events yet ⇒ no activity clock");

    // An event append bumps ONLY the activity clock.
    ctx.clock.advance(Duration::from_secs(60));
    let first_event_at = ctx.clock.now_utc();
    meta.append_session_event(id, "agent_message", serde_json::json!({"text": "hi"}))
        .await
        .unwrap();
    let s = meta.get_session(id).await.unwrap();
    assert_eq!(s.last_event_at, Some(first_event_at));
    assert_eq!(
        s.last_active_at, created_at,
        "an event append must NOT move the state-machine clock"
    );

    // A state transition bumps ONLY the state-machine clock. This is the
    // ordering bug in the task list: the session did nothing new, yet
    // `last_active_at` jumps ahead of its last real event.
    ctx.clock.advance(Duration::from_secs(60));
    let transition_at = ctx.clock.now_utc();
    meta.transition_session(id, SessionState::Failed, BindingDisposition::Detach)
        .await
        .unwrap();
    let s = meta.get_session(id).await.unwrap();
    assert_eq!(s.last_active_at, transition_at);
    assert_eq!(
        s.last_event_at,
        Some(first_event_at),
        "a state transition must NOT move the activity clock"
    );
}

/// `list_active_sessions` feeds the app-facing session list, so it must
/// project the activity clock — an unprojected column silently degrades the
/// task ordering back to `last_active_at` instead of failing loudly.
async fn list_active_sessions_projects_activity_clock(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta
        .create_session(spec("conf:activity-list"))
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(30));
    let event_at = ctx.clock.now_utc();
    meta.append_session_event(id, "agent_message", serde_json::json!({"text": "hi"}))
        .await
        .unwrap();

    let listed = meta.list_active_sessions().await.unwrap();
    let s = listed
        .iter()
        .find(|s| s.id == id)
        .expect("pending session is in the active set");
    assert_eq!(s.last_event_at, Some(event_at));
}

/// ADR 0026 artifacts: insert/get roundtrip (incl. `file_name`, added by
/// migration 0110), session scoping, and usage aggregation.
async fn artifact_insert_get_usage(ctx: &Ctx) {
    let sid = ctx
        .meta
        .create_session(spec("test.invalid/artifacts:latest"))
        .await
        .unwrap();
    let id = uuid::Uuid::from_u128(0xA1);
    ctx.meta
        .insert_artifact(
            id,
            sid,
            "artifacts/k1",
            "text/html",
            42,
            Some("cap"),
            Some("report.html"),
        )
        .await
        .unwrap();

    let row = ctx.meta.get_artifact(sid, id).await.unwrap().unwrap();
    assert_eq!(row.id, id);
    assert_eq!(row.blob_key, "artifacts/k1");
    assert_eq!(row.media_type, "text/html");
    assert_eq!(row.size_bytes, 42);
    assert_eq!(row.caption.as_deref(), Some("cap"));
    assert_eq!(row.file_name.as_deref(), Some("report.html"));

    // NULL caption + file_name round-trip as None.
    let id2 = uuid::Uuid::from_u128(0xA2);
    ctx.meta
        .insert_artifact(id2, sid, "artifacts/k2", "image/png", 8, None, None)
        .await
        .unwrap();
    let row2 = ctx.meta.get_artifact(sid, id2).await.unwrap().unwrap();
    assert_eq!(row2.caption, None);
    assert_eq!(row2.file_name, None);

    // Session scoping: a valid id under the wrong session is None.
    let other = ctx
        .meta
        .create_session(spec("test.invalid/artifacts-b:latest"))
        .await
        .unwrap();
    assert!(ctx.meta.get_artifact(other, id).await.unwrap().is_none());

    // A duplicate id is an error on both stores (PK).
    let dup = ctx
        .meta
        .insert_artifact(id, sid, "artifacts/k1", "text/html", 42, None, None)
        .await;
    assert!(dup.is_err(), "duplicate artifact id must error");

    // Usage aggregates count + bytes for the session only.
    assert_eq!(ctx.meta.artifact_usage(sid).await.unwrap(), (2, 50));
    assert_eq!(ctx.meta.artifact_usage(other).await.unwrap(), (0, 0));
}

/// Migration 0110 semantics: artifact rows have no FK to `sessions` —
/// an insert for a session id with no sessions row succeeds and reads
/// back (rows outlive their session; the cross-session registry
/// references them by id).
async fn artifact_outlives_sessions(ctx: &Ctx) {
    let ghost = SessionId::from(uuid::Uuid::from_u128(0xDEAD));
    let id = uuid::Uuid::from_u128(0xA3);
    ctx.meta
        .insert_artifact(
            id,
            ghost,
            "artifacts/ghost",
            "text/markdown",
            7,
            None,
            Some("notes.md"),
        )
        .await
        .unwrap();
    let row = ctx.meta.get_artifact(ghost, id).await.unwrap().unwrap();
    assert_eq!(row.media_type, "text/markdown");
    assert_eq!(row.file_name.as_deref(), Some("notes.md"));
    assert_eq!(ctx.meta.artifact_usage(ghost).await.unwrap(), (1, 7));
}

/// A prompt sent to an idle session can append before the un-park resume
/// runs its rung-1 rewind. A rewind that tombstones the user's own message
/// surfaces as a spurious `recovered_from_checkpoint{checkpoint_lag,
/// rolled_back: 1}`. The positive-provenance predicate makes user
/// input un-tombstoneable by construction: the race is benign at every
/// interleaving, and a clean idle resume (nothing but input past the
/// cursor) rolls back ZERO rows — so `apply_rung1_rewind` emits no
/// recovery event at all. Genuine lag (guest rows past the cursor)
/// must still count and still fire — non-vacuity is asserted here too.
async fn rewind_never_tombstones_user_input(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta
        .create_session(spec("conf:rewind-input"))
        .await
        .unwrap();

    let cursor = meta
        .append_session_event(id, "status_changed", serde_json::json!({"to": "idle"}))
        .await
        .unwrap();

    // The incident shape: ONLY user input lands past the cursor (the
    // prompt echo, a deferred tool answer, an uploaded file) plus an
    // unknown future kind — nothing the guest produced.
    meta.append_session_event(
        id,
        "agent_message",
        serde_json::json!({"role": "user", "text": "ok resume"}),
    )
    .await
    .unwrap();
    meta.append_session_event(
        id,
        "tool_result_submitted",
        serde_json::json!({"tool_call_id": "t1", "result_json": "{}"}),
    )
    .await
    .unwrap();
    meta.append_session_event(
        id,
        "file_shared",
        serde_json::json!({"caption": "spec.pdf", "artifact_id": "art9"}),
    )
    .await
    .unwrap();
    meta.append_session_event(id, "some_future_kind", serde_json::json!({}))
        .await
        .unwrap();

    // A clean idle resume: zero rows tombstoned, zero epoch bump, and
    // therefore (in the coordinator) zero recovery events emitted.
    let summary = meta.rewind_session_to_cursor(id, cursor).await.unwrap();
    assert_eq!(summary.rolled_back, 0, "user input never rolls back");
    assert_eq!(summary.recovery_epoch, 0, "no-op rewind bumps nothing");
    let events = meta
        .list_session_events_since(id, cursor, 1000)
        .await
        .unwrap();
    assert!(
        events.iter().all(|e| e.rewound_at.is_none()),
        "no row past the cursor was tombstoned",
    );

    // Non-vacuity: with GENUINE guest history past the cursor, the
    // rewind still counts exactly the guest rows — user input still
    // survives alongside them.
    meta.append_session_event(id, "run_started", serde_json::json!({"run_id": "r1"}))
        .await
        .unwrap();
    meta.append_session_event(
        id,
        "agent_message",
        serde_json::json!({"role": "assistant", "text": "working…"}),
    )
    .await
    .unwrap();
    let summary = meta.rewind_session_to_cursor(id, cursor).await.unwrap();
    assert_eq!(
        summary.rolled_back, 2,
        "genuine guest history still counts (run_started + assistant message)",
    );
    assert_eq!(summary.recovery_epoch, 1, "genuine lag bumps the epoch");
    let events = meta
        .list_session_events_since(id, cursor, 1000)
        .await
        .unwrap();
    for e in &events {
        let guest_history = matches!(e.kind.as_str(), "run_started")
            || (e.kind == "agent_message"
                && e.payload.get("role").and_then(|v| v.as_str()) == Some("assistant"));
        assert_eq!(
            e.rewound_at.is_some(),
            guest_history,
            "kind {} (payload {:?}) tombstone state",
            e.kind,
            e.payload,
        );
    }
}

conformance!(
    t_rewind_excludes_coordinator_facts,
    super::rewind_excludes_coordinator_facts
);
conformance!(
    t_rewind_never_tombstones_user_input,
    super::rewind_never_tombstones_user_input
);

/// The idempotent prompt accept (PR #556 finding #3): a retry with the
/// same `prompt_id` appends NOTHING — no duplicate receipt, no
/// duplicate user echo — and a `prompt_id` claimed by a different
/// command is a Conflict.
async fn prompt_accept_is_idempotent_on_prompt_id(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta.create_session(spec("conf:accept")).await.unwrap();
    let now = ctx.clock.now_utc();

    let row = engram_core::types::outbox::OutboxRow {
        prompt_id: "p-accept-1".into(),
        session_id: id,
        kind: engram_core::types::outbox::OutboxKind::Prompt,
        payload: serde_json::json!({"text": "hello"}),
        created_at: now,
        attempts: 0,
        not_before: now,
        delivered_at: None,
        acked_at: None,
    };
    let events = vec![
        (
            "prompt_received".to_string(),
            serde_json::json!({"prompt_id": "p-accept-1"}),
        ),
        (
            "agent_message".to_string(),
            serde_json::json!({"role": "user", "text": "hello", "prompt_id": "p-accept-1"}),
        ),
    ];

    // Fresh accept: both events append, in order, and the row exists.
    let idxs = meta
        .append_events_with_outbox_idempotent(id, &events, &row)
        .await
        .unwrap()
        .expect("fresh accept appends");
    assert_eq!(idxs.len(), 2, "one idx per event");
    assert!(idxs[0] < idxs[1], "events append in order");
    let after_first = meta.list_session_events_since(id, -1, 1000).await.unwrap();

    // Retry (same prompt_id, same command): appends NOTHING.
    let retry = meta
        .append_events_with_outbox_idempotent(id, &events, &row)
        .await
        .unwrap();
    assert!(retry.is_none(), "retry is the designed no-op");
    let after_retry = meta.list_session_events_since(id, -1, 1000).await.unwrap();
    assert_eq!(
        after_first.len(),
        after_retry.len(),
        "a retry appends no duplicate receipt/echo rows",
    );

    // Same prompt_id, DIFFERENT command: corruption, not idempotency.
    let mut stolen = row.clone();
    stolen.kind = engram_core::types::outbox::OutboxKind::ToolResult;
    let err = meta
        .append_events_with_outbox_idempotent(id, &events, &stolen)
        .await
        .expect_err("a different command on the same prompt_id must conflict");
    assert!(
        matches!(err, engram_core::error::MetaError::Conflict(_)),
        "got {err:?}",
    );

    // Same prompt_id, same kind, DIFFERENT payload (text/mode): the
    // payload is part of the command identity — a divergent re-send
    // conflicts loudly instead of silently dropping the new text
    // (review finding on #993).
    let mut divergent = row.clone();
    divergent.payload = serde_json::json!({"text": "something else entirely"});
    let err = meta
        .append_events_with_outbox_idempotent(id, &events, &divergent)
        .await
        .expect_err("a divergent payload on the same prompt_id must conflict");
    assert!(
        matches!(err, engram_core::error::MetaError::Conflict(_)),
        "got {err:?}",
    );
    let after_divergent = meta.list_session_events_since(id, -1, 1000).await.unwrap();
    assert_eq!(
        after_first.len(),
        after_divergent.len(),
        "a rejected divergent re-send appends nothing",
    );
}

conformance!(
    t_prompt_accept_is_idempotent_on_prompt_id,
    super::prompt_accept_is_idempotent_on_prompt_id
);
conformance!(
    t_list_session_events_pages,
    super::list_session_events_pages_without_gap_or_dup
);
conformance!(
    t_events_backward_walk_equals_forward_walk,
    super::events_backward_walk_equals_forward_walk
);
conformance!(
    t_events_kind_filter,
    super::events_kind_filter_equals_in_memory_filter
);
conformance!(
    t_events_tool_name_filter,
    super::events_tool_name_filter_spares_nameless_kinds
);
conformance!(
    t_events_before_bounds,
    super::events_before_bounds_are_empty_and_tail
);
conformance!(
    t_events_limit_clamps,
    super::events_limit_clamps_identically_both_directions
);
conformance!(t_placement_no_fit, super::placement_no_fit);
conformance!(
    t_a_host_without_reported_cores_has_no_cpu_gate,
    super::a_host_without_reported_cores_has_no_cpu_gate
);
conformance!(
    t_session_budget_is_the_create_time_reservation,
    super::session_budget_is_the_create_time_reservation
);
conformance!(
    t_enabled_image_config_update,
    super::enabled_image_config_update
);
conformance!(t_live_enable_work_empty, super::live_enable_work_empty);
conformance!(
    t_capturing_disk_manifests_in_flight,
    super::capturing_disk_manifests_in_flight
);
conformance!(t_snapshot_totals, super::snapshot_totals_aggregate);
conformance!(
    t_stale_pending_reservation,
    super::stale_pending_reservation
);
conformance!(
    t_session_activity_clock,
    super::session_activity_clock_is_independent
);
conformance!(
    t_list_active_sessions_activity_clock,
    super::list_active_sessions_projects_activity_clock
);
conformance!(
    t_artifact_insert_get_usage,
    super::artifact_insert_get_usage
);
conformance!(
    t_artifact_outlives_sessions,
    super::artifact_outlives_sessions
);

async fn seed_teleport(ctx: &Ctx, row: engram_core::types::teleport::TeleportRow) {
    if let Some(sim) = &ctx.sim {
        sim.with_db_mut(|db| {
            db.teleports.insert(row.id, row);
        });
    } else {
        sqlx::query("INSERT INTO session_teleports (id, session_id, kind, reason, phase, source_host_id, source_sandbox_id, dest_host_id, mem_budget_mib, cpu_budget_vcpus, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) ON CONFLICT (id) DO UPDATE SET phase = EXCLUDED.phase")
            .bind(row.id.as_uuid()).bind(row.session_id.as_uuid()).bind(row.kind.as_str()).bind(row.reason.as_str()).bind(row.phase.as_str())
            .bind(row.source_host_id.as_uuid()).bind(row.source_sandbox_id.as_uuid()).bind(row.dest_host_id.as_uuid())
            .bind(row.mem_budget_mib).bind(row.cpu_budget_vcpus).bind(row.created_at)
            .execute(ctx._pg.as_ref().unwrap().store.pool()).await.unwrap();
    }
}

async fn teleport_fixture(
    ctx: &Ctx,
    source: HostId,
    dest: HostId,
) -> engram_core::types::teleport::TeleportRow {
    use engram_core::types::teleport::*;
    TeleportRow {
        id: engram_core::TeleportId::new(),
        session_id: ctx
            .meta
            .create_session(spec("conf:teleport"))
            .await
            .unwrap(),
        kind: TeleportKind::Snapshot,
        reason: TeleportReason::RetireHost,
        phase: TeleportPhase::Admitted,
        source_host_id: source,
        source_sandbox_id: engram_core::SandboxId::new(),
        dest_host_id: dest,
        dest_sandbox_id: None,
        pinned_dest: false,
        mem_budget_mib: 4096,
        cpu_budget_vcpus: 2,
        snapshot_id: None,
        export_id: None,
        live_payload: None,
        attempts: 0,
        error: None,
        created_at: ctx.clock.now_utc(),
        updated_at: ctx.clock.now_utc(),
        finished_at: None,
    }
}

async fn host_retirement_grant_blockers(ctx: &Ctx) {
    use engram_core::types::host::{
        CordonOwner, DeleteHostOutcome, RetirementBlocker as B, RetirementGrant as G,
    };
    let m = &ctx.meta;
    let h = HostId::new();
    let other = HostId::new();
    for id in [h, other] {
        m.upsert_host(host_record(id, "retirement", ctx.clock.now_utc()))
            .await
            .unwrap();
    }
    assert_eq!(
        m.delete_host(h).await.unwrap(),
        DeleteHostOutcome::NotRetired(HostStatus::Ready)
    );
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::NotRequested
    );
    assert!(m
        .request_host_retirement(h, CordonOwner::Operator, "shed", ctx.clock.now_utc())
        .await
        .unwrap());
    assert_eq!(m.list_retiring_hosts().await.unwrap().len(), 1);
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Blocked(vec![B::NoHeartbeatSinceRequest])
    );
    ctx.clock.advance(Duration::from_secs(1));
    m.touch_host_heartbeat(h, heartbeat_fixture())
        .await
        .unwrap();
    let sid = m.create_session(spec("conf:bound")).await.unwrap();
    m.assign_session_host(sid, Some(h)).await.unwrap();
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Blocked(vec![B::BoundSessions(1)])
    );
    m.transition_session(sid, SessionState::Failed, BindingDisposition::Detach)
        .await
        .unwrap();
    // Detach can create a tombstone. Clear it before the next isolated blocker.
    if let Some(sim) = &ctx.sim {
        sim.with_db_mut(|db| db.sandbox_tombstones.clear());
    } else {
        sqlx::query("DELETE FROM sandbox_tombstones")
            .execute(ctx._pg.as_ref().unwrap().store.pool())
            .await
            .unwrap();
    }
    for source in [true, false] {
        let mut t = teleport_fixture(
            ctx,
            if source { h } else { other },
            if source { other } else { h },
        )
        .await;
        seed_teleport(ctx, t.clone()).await;
        assert_eq!(
            m.grant_host_retirement(h, ctx.clock.now_utc())
                .await
                .unwrap(),
            G::Blocked(vec![if source {
                B::OpenTeleportsAsSource(1)
            } else {
                B::OpenTeleportsAsDest(1)
            }])
        );
        t.phase = engram_core::types::teleport::TeleportPhase::Done;
        seed_teleport(ctx, t).await;
    }
    let sb = engram_core::SandboxId::new();
    if let Some(sim) = &ctx.sim {
        sim.with_db_mut(|db| {
            db.sandbox_tombstones
                .insert((h, sb), (None, ctx.clock.now_utc()));
        });
    } else {
        sqlx::query(
            "INSERT INTO sandbox_tombstones(host_id,sandbox_id,created_at) VALUES ($1,$2,$3)",
        )
        .bind(h.as_uuid())
        .bind(sb.as_uuid())
        .bind(ctx.clock.now_utc())
        .execute(ctx._pg.as_ref().unwrap().store.pool())
        .await
        .unwrap();
    }
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Blocked(vec![B::PendingTombstones(1)])
    );
    if let Some(sim) = &ctx.sim {
        sim.with_db_mut(|db| db.sandbox_tombstones.clear());
    } else {
        sqlx::query("DELETE FROM sandbox_tombstones")
            .execute(ctx._pg.as_ref().unwrap().store.pool())
            .await
            .unwrap();
    }
    let mut hb = heartbeat_fixture();
    hb.capacity.running_sandboxes = 1;
    m.touch_host_heartbeat(h, hb).await.unwrap();
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Blocked(vec![B::ResidentSandboxes(1)])
    );
    m.touch_host_heartbeat(h, heartbeat_fixture())
        .await
        .unwrap();
    if let Some(sim) = &ctx.sim {
        sim.with_db_mut(|db| db.hosts.get_mut(&h).unwrap().cordoned = false);
    } else {
        sqlx::query("UPDATE hosts SET cordoned = false WHERE id = $1")
            .bind(h.as_uuid())
            .execute(ctx._pg.as_ref().unwrap().store.pool())
            .await
            .unwrap();
    }
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Blocked(vec![B::NotCordoned])
    );
    m.set_host_cordon(h, Some(CordonOwner::Operator), Some("shed"))
        .await
        .unwrap();
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Granted
    );
    assert_eq!(
        m.get_host(h).await.unwrap().unwrap().status,
        HostStatus::Retired
    );
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Granted
    );
    assert_eq!(m.delete_host(h).await.unwrap(), DeleteHostOutcome::Deleted);
    assert_eq!(m.delete_host(h).await.unwrap(), DeleteHostOutcome::Deleted);
    assert!(m.get_host(h).await.unwrap().is_none());
    assert!(m.host_retirement_status(h).await.unwrap().is_none());
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::NotRequested
    );
    let history = if let Some(sim) = &ctx.sim {
        sim.with_db(|db| db.teleports.len() as i64)
    } else {
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM session_teleports")
            .fetch_one(ctx._pg.as_ref().unwrap().store.pool())
            .await
            .unwrap()
    };
    assert_eq!(
        history, 2,
        "host deletion retains terminal teleport history"
    );
}

async fn retired_host_pins_through_heartbeat_and_register(ctx: &Ctx) {
    use engram_core::types::host::{CordonOwner, HeartbeatAck, RetirementGrant};
    let h = HostId::new();
    let m = &ctx.meta;
    m.upsert_host(host_record(h, "retired", ctx.clock.now_utc()))
        .await
        .unwrap();
    m.request_host_retirement(h, CordonOwner::Admin, "test", ctx.clock.now_utc())
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(1));
    m.touch_host_heartbeat(h, heartbeat_fixture())
        .await
        .unwrap();
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        RetirementGrant::Granted
    );
    for status in [HostStatus::Ready, HostStatus::Draining] {
        let mut hb = heartbeat_fixture();
        hb.status = status;
        hb.lease_renew_until = Some(ctx.clock.now_utc() + chrono::Duration::seconds(900));
        assert_eq!(
            m.touch_host_heartbeat(h, hb).await.unwrap(),
            HeartbeatAck::Refused(HostStatus::Retired)
        );
    }
    let mut register = host_record(h, "retired", ctx.clock.now_utc());
    register.lease_expires_at = Some(ctx.clock.now_utc() + chrono::Duration::seconds(600));
    m.upsert_host(register).await.unwrap();
    let row = m.get_host(h).await.unwrap().unwrap();
    assert_eq!(row.status, HostStatus::Retired);
    assert_eq!(row.lease_state, HostLeaseState::None);
    assert_eq!(row.lease_epoch, 2);
    assert_eq!(
        row.lease_expires_at,
        Some(ctx.clock.now_utc() + chrono::Duration::seconds(600))
    );
    assert!(m.list_active_hosts().await.unwrap().is_empty());
    assert!(m.list_lease_expired_hosts().await.unwrap().is_empty());
    assert!(m.set_host_status(h, HostStatus::Ready).await.is_err());
    assert!(m
        .mark_host_dead_if_lease_expired(h)
        .await
        .unwrap()
        .is_empty());
    assert!(!m.renew_host_lease(h, ctx.clock.now_utc()).await.unwrap());
    assert!(!m.begin_host_handoff(h, ctx.clock.now_utc()).await.unwrap());
    assert_eq!(
        m.get_host(h).await.unwrap().unwrap().status,
        HostStatus::Retired
    );
    assert!(m.list_retiring_hosts().await.unwrap().is_empty());
    assert!(!m
        .cancel_host_retirement(h, CordonOwner::Admin)
        .await
        .unwrap());
    assert!(!m
        .request_host_retirement(h, CordonOwner::Admin, "again", ctx.clock.now_utc())
        .await
        .unwrap());
}

async fn cordon_owner_round_trip(ctx: &Ctx) {
    use engram_core::types::host::CordonOwner::{Admin, Operator};
    let m = &ctx.meta;
    let h = HostId::new();
    m.upsert_host(host_record(h, "owner", ctx.clock.now_utc()))
        .await
        .unwrap();
    m.set_host_cordon(h, Some(Operator), Some("scale down"))
        .await
        .unwrap();
    assert!(!m.cancel_host_retirement(h, Admin).await.unwrap());
    let row = m.get_host(h).await.unwrap().unwrap();
    assert_eq!(row.cordon_owner, Some(Operator));
    assert_eq!(row.cordon_reason.as_deref(), Some("scale down"));
    let request_time = ctx.clock.now_utc();
    m.request_host_retirement(h, Operator, "shed", request_time)
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(2));
    m.request_host_retirement(h, Operator, "shed again", ctx.clock.now_utc())
        .await
        .unwrap();
    assert_eq!(
        m.host_retirement_status(h)
            .await
            .unwrap()
            .unwrap()
            .requested_at,
        Some(request_time)
    );
    assert!(m.cancel_host_retirement(h, Operator).await.unwrap());
    let row = m.get_host(h).await.unwrap().unwrap();
    assert!(!row.cordoned);
    assert!(row.cordon_owner.is_none());
    assert!(row.cordon_reason.is_none());
    assert!(row.retire_requested_at.is_none());
    m.set_host_cordon(h, Some(Admin), None).await.unwrap();
    assert!(!m.cancel_host_retirement(h, Operator).await.unwrap());
    assert!(m.cancel_host_retirement(h, Admin).await.unwrap());
}

async fn teleport_reservation_arm_counts_open_rows(ctx: &Ctx) {
    use engram_core::types::teleport::TeleportPhase;
    let h = HostId::new();
    let source = HostId::new();
    let m = &ctx.meta;
    for id in [h, source] {
        m.upsert_host(host_record(id, "budget", ctx.clock.now_utc()))
            .await
            .unwrap();
    }
    let mut hb = heartbeat_fixture();
    hb.utilization.allocatable_mib = 4096;
    m.touch_host_heartbeat(h, hb).await.unwrap();
    let mut t = teleport_fixture(ctx, source, h).await;
    let pending = SessionId::new();
    let ws = engram_core::traits::metadata::SessionCreateWriteSet {
        managed_boot_selection: None,
        managed_initial_prompt: None,
        managed_creation: None,
        mcp_policy: None,
        session_id: pending,
        spec: spec("conf:placement"),
        mem_budget_mib: 1,
        cpu_budget_vcpus: 1,
        sealed_secrets: None,
        sealed_credential_values: None,
        capabilities: Vec::new(),
        integration_policy_json: None,
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            Vec::new(),
            None,
            None,
            Vec::new(),
        ),
        oauth_binding: None,
        labels: Default::default(),
    };
    m.reserve_and_persist_create(ws, &[], 0).await.unwrap();
    for phase in [
        TeleportPhase::Admitted,
        TeleportPhase::Captured,
        TeleportPhase::Restored,
        TeleportPhase::RollingBack,
    ] {
        t.phase = phase;
        seed_teleport(ctx, t.clone()).await;
        let reserved = m.per_host_reserved().await.unwrap();
        assert_eq!(reserved[&h].mem_mib, 4096);
        assert_eq!(reserved[&h].vcpus, 2);
        let detail = m.placement_no_fit_details(&[h], 1, 1).await.unwrap();
        assert_eq!(detail[0].reason, "ram_full");
        assert!(m
            .place_queued_session(pending, 1, 1, &[h], 0)
            .await
            .unwrap()
            .is_none());
    }
    t.phase = TeleportPhase::Done;
    seed_teleport(ctx, t).await;
    assert!(!m.per_host_reserved().await.unwrap().contains_key(&h));
    assert_eq!(
        m.place_queued_session(pending, 1, 1, &[h], 0)
            .await
            .unwrap(),
        Some(h)
    );
}

conformance!(
    t_host_retirement_grant_blockers,
    super::host_retirement_grant_blockers
);
conformance!(
    t_retired_host_pins_through_heartbeat_and_register,
    super::retired_host_pins_through_heartbeat_and_register
);
conformance!(t_cordon_owner_round_trip, super::cordon_owner_round_trip);
conformance!(
    t_teleport_reservation_arm_counts_open_rows,
    super::teleport_reservation_arm_counts_open_rows
);

async fn retirement_capture_and_enable_work(ctx: &Ctx) {
    use engram_core::types::host::{CordonOwner, RetirementBlocker as B, RetirementGrant as G};
    let m = &ctx.meta;
    let h = HostId::new();
    m.upsert_host(host_record(h, "work", ctx.clock.now_utc()))
        .await
        .unwrap();
    let parent = m
        .create_or_get_enable_job("conf:retire-capture", None, &ImageConfig::default())
        .await
        .unwrap()
        .id;
    let job = m.insert_capture_job(new_capture(parent)).await.unwrap();
    let job = m.place_capture_job(job.id, &[h]).await.unwrap().unwrap();
    m.request_host_retirement(h, CordonOwner::Admin, "test", ctx.clock.now_utc())
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(1));
    m.touch_host_heartbeat(h, heartbeat_fixture())
        .await
        .unwrap();
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Blocked(vec![B::CaptureJobs(1)])
    );
    let reserved = m.per_host_reserved().await.unwrap();
    assert_eq!(reserved[&h].mem_mib, job.mem_budget_mib);
    assert_eq!(
        m.live_enable_work_by_host(Duration::from_secs(300))
            .await
            .unwrap()[&h]
            .captures,
        1
    );
    m.record_capture_job_report(&CaptureJobReport {
        job_id: job.id,
        epoch: job.epoch,
        stage: CaptureJobStage::Done,
        progress: None,
        fc_snapshot_version: None,
        terminal: Some(CaptureTerminalReport::Done {
            result_bincode: bincode::serialize(&capture_result_fixture()).unwrap(),
        }),
    })
    .await
    .unwrap();
    let now = ctx.clock.now_utc();
    if let Some(sim) = &ctx.sim {
        sim.with_db_mut(|db| {
            let row = db.enable_jobs.get_mut(&parent).unwrap();
            row.job.state = engram_core::types::registry::EnableJobState::Materializing;
            row.job.materialize_host_id = Some(h);
            row.claimed_at = Some(now);
        });
    } else {
        sqlx::query("UPDATE enable_jobs SET state = 'materializing', materialize_host_id = $2, claimed_at = $3 WHERE id = $1").bind(parent).bind(h.as_uuid()).bind(now).execute(ctx._pg.as_ref().unwrap().store.pool()).await.unwrap();
    }
    assert_eq!(
        m.grant_host_retirement(h, now).await.unwrap(),
        G::Blocked(vec![B::EnableWork(1)])
    );
    assert_eq!(
        m.live_enable_work_by_host(Duration::from_secs(300))
            .await
            .unwrap()[&h]
            .materializes,
        1
    );
    ctx.clock.advance(Duration::from_secs(300));
    assert!(m
        .live_enable_work_by_host(Duration::from_secs(300))
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        m.grant_host_retirement(h, ctx.clock.now_utc())
            .await
            .unwrap(),
        G::Granted
    );
}
conformance!(
    t_retirement_capture_and_enable_work,
    super::retirement_capture_and_enable_work
);

async fn binding_epoch_minted_by_binding_writes(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta
        .create_session(spec("conf:binding-epochs"))
        .await
        .unwrap();
    let host = HostId::new();
    meta.upsert_host(host_record(host, "epochs", ctx.clock.now_utc()))
        .await
        .unwrap();
    let first = engram_core::SandboxId::new();
    assert_eq!(
        meta.transition_session_created(sid, first).await.unwrap(),
        1
    );
    let second = engram_core::SandboxId::new();
    assert_eq!(
        meta.rebind_session_guarded(
            sid,
            host,
            second,
            Some(Some(first)),
            &[SessionState::Created]
        )
        .await
        .unwrap(),
        2
    );
    assert!(meta
        .rebind_session_guarded(
            sid,
            host,
            first,
            Some(Some(first)),
            &[SessionState::Created]
        )
        .await
        .is_err());
    assert_eq!(
        meta.fenced_assign_sandbox(sid, 0, Some(first), Some(host))
            .await
            .unwrap(),
        Some(3)
    );
    assert_eq!(
        meta.fenced_assign_sandbox(sid, 0, None, Some(host))
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        meta.assign_session_sandbox_guarded(sid, None, Some(None), &[])
            .await
            .unwrap(),
        None
    );
    assert!(matches!(
        meta.fenced_assign_sandbox(sid, 99, Some(second), Some(host))
            .await,
        Err(MetaError::Conflict(_))
    ));
    assert_eq!(
        meta.fenced_assign_sandbox(sid, 0, Some(second), Some(host))
            .await
            .unwrap(),
        Some(4)
    );
    assert_eq!(
        meta.assign_session_sandbox_guarded(
            sid,
            Some(first),
            Some(Some(second)),
            &[SessionState::Created]
        )
        .await
        .unwrap(),
        Some(5)
    );
    assert_eq!(
        meta.assign_session_sandbox_guarded(sid, None, Some(Some(first)), &[SessionState::Created])
            .await
            .unwrap(),
        None
    );
    assert_eq!(meta.rebind_session(sid, host, second).await.unwrap(), 6);
    // Reconcile's absent-binding CAS must not clear a newly bound sandbox.
    assert!(matches!(
        meta.assign_session_sandbox_guarded(sid, None, Some(None), &[])
            .await,
        Err(MetaError::Conflict(_))
    ));
    assert_eq!(
        meta.get_session(sid).await.unwrap().sandbox_id,
        Some(second)
    );
    assert_eq!(meta.session_binding_generations(sid).await.unwrap().0, 6);
}
conformance!(
    t_binding_epoch_minted_by_binding_writes,
    super::binding_epoch_minted_by_binding_writes
);

async fn fenced_binding_preserves_cleanup_and_strike_reset(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta
        .create_session(spec("conf:fenced-binding-cleanup"))
        .await
        .unwrap();
    let first = engram_core::SandboxId::new();
    meta.transition_session_created(sid, first).await.unwrap();
    assert!(meta
        .apply_missing_sandbox_strikes(&[], &[sid], 2)
        .await
        .unwrap()
        .is_empty());

    // A rejected clear must retain the strike streak.
    assert!(matches!(
        meta.fenced_assign_sandbox(sid, 1, None, None).await,
        Err(MetaError::Conflict(_))
    ));
    assert_eq!(
        meta.apply_missing_sandbox_strikes(&[], &[sid], 2)
            .await
            .unwrap(),
        vec![sid]
    );

    // A bind resets strikes and mints one epoch.
    assert!(meta
        .apply_missing_sandbox_strikes(&[], &[sid], 2)
        .await
        .unwrap()
        .is_empty());
    let second = engram_core::SandboxId::new();
    assert_eq!(
        meta.fenced_assign_sandbox(sid, 0, Some(second), None)
            .await
            .unwrap(),
        Some(2)
    );
    assert!(meta
        .apply_missing_sandbox_strikes(&[], &[sid], 2)
        .await
        .unwrap()
        .is_empty());

    // A clear resets strikes without minting an epoch and without touching
    // the chunk-GC barrier: a binding is not a pin-set source.
    let generation = meta.chunk_generation().await.unwrap();
    assert_eq!(
        meta.fenced_assign_sandbox(sid, 0, None, None)
            .await
            .unwrap(),
        None
    );
    let session = meta.get_session(sid).await.unwrap();
    assert_eq!(session.sandbox_id, None);
    assert_eq!(meta.chunk_generation().await.unwrap(), generation);
    assert_eq!(meta.session_binding_generations(sid).await.unwrap().0, 2);
    assert!(meta
        .apply_missing_sandbox_strikes(&[], &[sid], 2)
        .await
        .unwrap()
        .is_empty());
}
conformance!(
    t_fenced_binding_preserves_cleanup_and_strike_reset,
    super::fenced_binding_preserves_cleanup_and_strike_reset
);

async fn settle_harness_generation_exactly_once(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:settlement")).await.unwrap();
    for (kind, run) in [
        ("run_started", "open"),
        ("run_started", "kept"),
        ("run_started", "done"),
        ("run_completed", "done"),
    ] {
        meta.append_session_event(sid, kind, serde_json::json!({"run_id": run}))
            .await
            .unwrap();
    }
    // Generation 2 continues "kept" (ADR 0123 C5): only "open" settles.
    let settled = meta
        .settle_harness_generation(sid, 2, &["kept".into()], ctx.clock.now_utc())
        .await
        .unwrap();
    let settled = settled.expect("generation advanced");
    assert_eq!(settled.len(), 1);
    assert_eq!(settled[0].run_id, "open");
    let no_continued: [String; 0] = [];
    assert!(meta
        .settle_harness_generation(sid, 2, &no_continued, ctx.clock.now_utc())
        .await
        .unwrap()
        .is_none());
    assert!(meta
        .settle_harness_generation(sid, 1, &no_continued, ctx.clock.now_utc())
        .await
        .unwrap()
        .is_none());
    let rows = meta
        .list_session_events_window(
            sid,
            EventCursor::After(-1),
            100,
            &["run_interrupted".into()],
            &[],
        )
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].idx, settled[0].idx);
    assert_eq!(rows[0].payload["run_id"], "open");
    assert_eq!(rows[0].payload["cause"], "harness_replaced");
    assert_eq!(rows[0].payload["idempotency_key"], "run_interrupted:open");
    assert_eq!(rows[0].created_at, ctx.clock.now_utc());
    // A later generation that continues nothing settles "kept" too.
    let settled = meta
        .settle_harness_generation(sid, 3, &no_continued, ctx.clock.now_utc())
        .await
        .unwrap();
    let settled = settled.expect("generation advanced");
    assert_eq!(settled.len(), 1);
    assert_eq!(settled[0].run_id, "kept");
    assert!(meta
        .settle_harness_generation(sid, 3, &no_continued, ctx.clock.now_utc())
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        meta.settle_harness_generation(sid, 4, &no_continued, ctx.clock.now_utc())
            .await
            .unwrap(),
        Some(Vec::new())
    );
}

conformance!(
    t_settle_harness_generation_exactly_once,
    super::settle_harness_generation_exactly_once
);

async fn harness_event_delivery_dedups(ctx: &Ctx) {
    let meta = &ctx.meta;
    let sid = meta.create_session(spec("conf:event-dedup")).await.unwrap();
    let other = meta
        .create_session(spec("conf:event-dedup-other"))
        .await
        .unwrap();
    let payload = serde_json::json!({"type": "harness_idle", "at": ctx.clock.now_utc()});
    let first = meta
        .append_session_event_idempotent(sid, "harness:1:1", "harness_idle", payload.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        meta.append_session_event_idempotent(sid, "harness:1:1", "harness_idle", payload.clone())
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        meta.append_session_event_idempotent(sid, "harness:1:2", "harness_idle", payload.clone())
            .await
            .unwrap(),
        Some(first + 1)
    );
    assert_eq!(
        meta.append_session_event_idempotent(sid, "harness:2:1", "harness_idle", payload.clone())
            .await
            .unwrap(),
        Some(first + 2)
    );
    assert!(meta
        .append_session_event_idempotent(other, "harness:1:1", "harness_idle", payload)
        .await
        .unwrap()
        .is_some());
    assert_eq!(
        meta.list_session_events_window(sid, EventCursor::After(-1), 100, &[], &[])
            .await
            .unwrap()
            .len(),
        3
    );
    let payload = serde_json::json!({"type": "harness_idle", "at": ctx.clock.now_utc()});
    let (left, right) = tokio::join!(
        meta.append_session_event_idempotent(sid, "harness:2:2", "harness_idle", payload.clone()),
        meta.append_session_event_idempotent(sid, "harness:2:2", "harness_idle", payload),
    );
    assert_eq!(
        usize::from(left.unwrap().is_some()) + usize::from(right.unwrap().is_some()),
        1
    );
    assert!(meta
        .append_session_event_idempotent(sid, "invalid", "harness_idle", serde_json::Value::Null)
        .await
        .is_err());
    assert_eq!(
        meta.list_session_events_window(sid, EventCursor::After(-1), 100, &[], &[])
            .await
            .unwrap()
            .len(),
        4
    );
}
conformance!(
    t_harness_event_delivery_dedups,
    super::harness_event_delivery_dedups
);

async fn teleport_admission_fixture(
    ctx: &Ctx,
) -> engram_core::types::teleport::TeleportAdmitRequest {
    teleport_admission_fixture_with(ctx, |_| None).await
}
async fn teleport_admission_fixture_with(
    ctx: &Ctx,
    credential_values: impl FnOnce(SessionId) -> Option<engram_core::types::SessionSecrets>,
) -> engram_core::types::teleport::TeleportAdmitRequest {
    use engram_core::types::teleport::*;
    let source = HostId::new();
    let dest = HostId::new();
    for h in [source, dest] {
        let mut row = host_record(h, "teleport", ctx.clock.now_utc());
        row.utilization.allocatable_mib = 4096;
        ctx.meta.upsert_host(row).await.unwrap();
        let mut hb = heartbeat_fixture();
        hb.utilization.allocatable_mib = 4096;
        ctx.meta.touch_host_heartbeat(h, hb).await.unwrap();
    }
    let sid = SessionId::new();
    let ws = engram_core::traits::metadata::SessionCreateWriteSet {
        managed_boot_selection: None,
        managed_initial_prompt: None,
        managed_creation: None,
        mcp_policy: None,
        session_id: sid,
        spec: spec("conf:teleport-machine"),
        mem_budget_mib: 4096,
        cpu_budget_vcpus: 2,
        sealed_secrets: None,
        sealed_credential_values: credential_values(sid),
        capabilities: Vec::new(),
        integration_policy_json: None,
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            Vec::new(),
            None,
            None,
            Vec::new(),
        ),
        oauth_binding: None,
        labels: Default::default(),
    };
    assert!(matches!(
        ctx.meta
            .reserve_and_persist_create(ws, &[source], 0)
            .await
            .unwrap(),
        engram_core::traits::metadata::CreateDisposition::Placed(_)
    ));
    ctx.meta
        .transition_session_created(sid, engram_core::SandboxId::new())
        .await
        .unwrap();
    ctx.meta
        .transition_session(sid, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();
    TeleportAdmitRequest {
        id: engram_core::TeleportId::new(),
        session_id: sid,
        reason: TeleportReason::Ui,
        epoch: 0,
        candidates: vec![source, dest],
        pinned_dest: None,
        mem_budget_mib: 4096,
        cpu_budget_vcpus: 2,
        max_open_per_dest: 1,
        kind: engram_core::types::teleport::TeleportKind::Live,
    }
}
async fn admit_teleport(
    ctx: &Ctx,
    req: engram_core::types::teleport::TeleportAdmitRequest,
) -> engram_core::types::teleport::TeleportRow {
    let engram_core::types::teleport::TeleportAdmitOutcome::Admitted(row) =
        ctx.meta.teleport_admit(req).await.unwrap()
    else {
        panic!("admission refused")
    };
    *row
}
async fn teleport_admit_reserves_dest_under_lock(ctx: &Ctx) {
    use engram_core::types::teleport::*;
    let req = teleport_admission_fixture(ctx).await;
    let sid = req.session_id;
    let mut stale = req.clone();
    stale.epoch = 1;
    assert!(matches!(
        ctx.meta.teleport_admit(stale).await.unwrap(),
        TeleportAdmitOutcome::Fenced
    ));
    let mut too_big = req.clone();
    too_big.mem_budget_mib = 4097;
    too_big.pinned_dest = Some(req.candidates[1]);
    assert!(matches!(
        ctx.meta.teleport_admit(too_big).await.unwrap(),
        TeleportAdmitOutcome::NoFit
    ));
    assert_eq!(
        ctx.meta.get_session(sid).await.unwrap().status,
        SessionState::Active
    );
    assert!(ctx.meta.list_open_teleports().await.unwrap().is_empty());
    let mut zero = req.clone();
    zero.max_open_per_dest = 0;
    assert!(matches!(
        ctx.meta.teleport_admit(zero).await.unwrap(),
        TeleportAdmitOutcome::NoFit
    ));
    ctx.meta
        .set_host_cordon(
            req.candidates[1],
            Some(engram_core::types::host::CordonOwner::Admin),
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        ctx.meta.teleport_admit(req.clone()).await.unwrap(),
        TeleportAdmitOutcome::NoFit
    ));
    ctx.meta
        .set_host_cordon(req.candidates[1], None, None)
        .await
        .unwrap();
    let row = admit_teleport(ctx, req.clone()).await;
    assert_eq!(row.kind, TeleportKind::Live);
    assert_eq!(
        ctx.meta.get_session(sid).await.unwrap().host_id,
        Some(row.source_host_id)
    );
    assert_eq!(
        ctx.meta.per_host_reserved().await.unwrap()[&row.dest_host_id].mem_mib,
        4096
    );
    assert_eq!(
        ctx.meta.per_host_reserved().await.unwrap()[&row.source_host_id].mem_mib,
        4096
    );
    assert!(matches!(
        ctx.meta.teleport_admit(req).await,
        Err(MetaError::Conflict(_))
    ));
    let mut second = teleport_admission_fixture(ctx).await;
    second.candidates = vec![row.dest_host_id];
    assert!(matches!(
        ctx.meta.teleport_admit(second.clone()).await.unwrap(),
        TeleportAdmitOutcome::NoFit
    ));
    let mut hb = heartbeat_fixture();
    hb.utilization.allocatable_mib = 32768;
    ctx.meta
        .touch_host_heartbeat(row.dest_host_id, hb)
        .await
        .unwrap();
    // RAM now fits both moves; the open-count limit alone refuses this one.
    assert!(matches!(
        ctx.meta.teleport_admit(second.clone()).await.unwrap(),
        TeleportAdmitOutcome::NoFit
    ));
    ctx.meta
        .transition_session(
            second.session_id,
            SessionState::Evicting,
            BindingDisposition::Retain,
        )
        .await
        .unwrap();
    assert!(matches!(
        ctx.meta.teleport_admit(second).await.unwrap(),
        TeleportAdmitOutcome::SessionNotActive(SessionState::Evicting)
    ));
}
async fn teleport_phase_cas_is_fenced_and_legal(ctx: &Ctx) {
    use engram_core::types::teleport::*;
    let row = admit_teleport(ctx, teleport_admission_fixture(ctx).await).await;
    assert!(!ctx
        .meta
        .teleport_advance(
            row.id,
            TeleportPhase::Admitted,
            TeleportPhase::Captured,
            TeleportPatch::default(),
            1
        )
        .await
        .unwrap());
    assert!(matches!(
        ctx.meta
            .teleport_advance(
                row.id,
                TeleportPhase::Admitted,
                TeleportPhase::Done,
                TeleportPatch::default(),
                0
            )
            .await,
        Err(MetaError::Conflict(_))
    ));
    let patch = TeleportPatch {
        export_id: Some("export".into()),
        live_payload: Some(serde_json::json!({"peer_token":"test-token"})),
        kind: Some(TeleportKind::Snapshot),
        ..Default::default()
    };
    assert!(ctx
        .meta
        .teleport_advance(
            row.id,
            TeleportPhase::Admitted,
            TeleportPhase::Admitted,
            patch,
            0
        )
        .await
        .unwrap());
    assert_eq!(
        ctx.meta
            .open_teleport_for_session(row.session_id)
            .await
            .unwrap()
            .unwrap()
            .export_id
            .as_deref(),
        Some("export")
    );
    assert!(ctx
        .meta
        .teleport_advance(
            row.id,
            TeleportPhase::Admitted,
            TeleportPhase::Captured,
            TeleportPatch::default(),
            0
        )
        .await
        .unwrap());
    assert!(!ctx
        .meta
        .teleport_advance(
            row.id,
            TeleportPhase::Admitted,
            TeleportPhase::Captured,
            TeleportPatch::default(),
            0
        )
        .await
        .unwrap());
    assert_eq!(
        ctx.meta
            .open_teleport_for_session(row.session_id)
            .await
            .unwrap()
            .unwrap()
            .live_payload,
        Some(serde_json::json!({"peer_token":"test-token"}))
    );
}
async fn restored_teleport(ctx: &Ctx) -> engram_core::types::teleport::TeleportRow {
    use engram_core::types::teleport::*;
    let row = admit_teleport(ctx, teleport_admission_fixture(ctx).await).await;
    ctx.meta
        .teleport_advance(
            row.id,
            TeleportPhase::Admitted,
            TeleportPhase::Captured,
            TeleportPatch::default(),
            0,
        )
        .await
        .unwrap();
    ctx.meta
        .teleport_advance(
            row.id,
            TeleportPhase::Captured,
            TeleportPhase::Restored,
            TeleportPatch {
                dest_sandbox_id: Some(engram_core::SandboxId::new()),
                ..Default::default()
            },
            0,
        )
        .await
        .unwrap();
    ctx.meta
        .open_teleport_for_session(row.session_id)
        .await
        .unwrap()
        .unwrap()
}
async fn teleport_commit_is_one_statement(ctx: &Ctx) {
    use engram_core::types::teleport::*;
    let row = restored_teleport(ctx).await;
    let before = ctx.meta.per_host_reserved().await.unwrap();
    assert_eq!(before[&row.source_host_id].mem_mib, 4096);
    assert_eq!(before[&row.dest_host_id].mem_mib, 4096);
    assert_eq!(ctx.meta.teleport_commit(row.id, 1).await.unwrap(), None);
    assert_eq!(
        ctx.meta
            .session_binding_generations(row.session_id)
            .await
            .unwrap(),
        (1, 0)
    );
    assert_eq!(ctx.meta.teleport_commit(row.id, 0).await.unwrap(), Some(2));
    assert_eq!(
        ctx.meta
            .session_binding_generations(row.session_id)
            .await
            .unwrap(),
        (2, 0)
    );
    assert_eq!(ctx.meta.teleport_commit(row.id, 0).await.unwrap(), None);
    let s = ctx.meta.get_session(row.session_id).await.unwrap();
    assert_eq!(s.host_id, Some(row.dest_host_id));
    assert_eq!(s.sandbox_id, row.dest_sandbox_id);
    assert_eq!(
        ctx.meta
            .open_teleport_for_session(row.session_id)
            .await
            .unwrap()
            .unwrap()
            .phase,
        TeleportPhase::Committed
    );
    assert!(ctx
        .meta
        .sandbox_tombstones_for_host(row.source_host_id)
        .await
        .unwrap()
        .is_empty());
    // The session's own reservation moved to the destination; the source
    // keeps the move's budget until release (its VM is still paused there).
    let after = ctx.meta.per_host_reserved().await.unwrap();
    assert_eq!(
        after.get(&row.source_host_id).map_or(0, |r| r.mem_mib),
        row.mem_budget_mib
    );
    assert_eq!(
        after[&row.dest_host_id].mem_mib,
        before[&row.dest_host_id].mem_mib
    );
    let mismatch = restored_teleport(ctx).await;
    ctx.meta
        .fenced_assign_sandbox(
            mismatch.session_id,
            0,
            Some(engram_core::SandboxId::new()),
            Some(mismatch.source_host_id),
        )
        .await
        .unwrap();
    assert_eq!(
        ctx.meta.teleport_commit(mismatch.id, 0).await.unwrap(),
        None
    );
}
async fn teleport_release_entombs_source(ctx: &Ctx) {
    use engram_core::types::teleport::*;
    let row = restored_teleport(ctx).await;
    ctx.meta.teleport_commit(row.id, 0).await.unwrap();
    ctx.meta
        .teleport_advance(
            row.id,
            TeleportPhase::Committed,
            TeleportPhase::Attached,
            TeleportPatch::default(),
            0,
        )
        .await
        .unwrap();
    assert!(!ctx
        .meta
        .teleport_release_source(row.id, 0, SourceRelease::SourceHostGone)
        .await
        .unwrap());
    assert!(!ctx
        .meta
        .teleport_release_source(row.id, 1, SourceRelease::DestroyAcked)
        .await
        .unwrap());
    assert!(ctx
        .meta
        .teleport_release_source(row.id, 0, SourceRelease::DestroyAcked)
        .await
        .unwrap());
    assert!(!ctx
        .meta
        .teleport_release_source(row.id, 0, SourceRelease::DestroyAcked)
        .await
        .unwrap());
    assert_eq!(
        ctx.meta
            .sandbox_tombstones_for_host(row.source_host_id)
            .await
            .unwrap(),
        vec![row.source_sandbox_id]
    );
    let events = ctx
        .meta
        .list_session_events_since(row.session_id, -1, 100)
        .await
        .unwrap();
    let finished: Vec<_> = events
        .iter()
        .filter(|e| e.kind == "teleport_finished")
        .collect();
    assert_eq!(finished.len(), 1);
    assert_eq!(finished[0].payload["outcome"], "done");
    assert!(ctx
        .meta
        .open_teleport_for_session(row.session_id)
        .await
        .unwrap()
        .is_none());
}
async fn teleport_rollback_keeps_dest_reserved_until_aborted(ctx: &Ctx) {
    use engram_core::types::teleport::*;
    let row = restored_teleport(ctx).await;
    ctx.meta
        .teleport_advance(
            row.id,
            TeleportPhase::Restored,
            TeleportPhase::RollingBack,
            TeleportPatch {
                error: Some("capture_failed".into()),
                ..Default::default()
            },
            0,
        )
        .await
        .unwrap();
    assert_eq!(
        ctx.meta.per_host_reserved().await.unwrap()[&row.dest_host_id].mem_mib,
        4096
    );
    assert!(ctx.meta.teleport_abort(row.id, 0).await.unwrap());
    assert!(!ctx
        .meta
        .per_host_reserved()
        .await
        .unwrap()
        .contains_key(&row.dest_host_id));
    let events = ctx
        .meta
        .list_session_events_since(row.session_id, -1, 100)
        .await
        .unwrap();
    let finished: Vec<_> = events
        .iter()
        .filter(|e| e.kind == "teleport_finished")
        .collect();
    assert_eq!(finished.len(), 1);
    assert_eq!(finished[0].payload["outcome"], "aborted");
    assert_eq!(finished[0].payload["error"], "capture_failed");
}
async fn dead_host_orphan_skips_open_teleport_sources(ctx: &Ctx) {
    let row = restored_teleport(ctx).await;
    assert!(ctx
        .meta
        .mark_host_dead_if_lease_expired(row.source_host_id)
        .await
        .unwrap()
        .is_empty());
    let s = ctx.meta.get_session(row.session_id).await.unwrap();
    assert_eq!(s.status, SessionState::Evacuating);
    assert_eq!(s.sandbox_id, Some(row.source_sandbox_id));
}
fn lost(error: &str) -> engram_core::types::teleport::TeleportSettle {
    engram_core::types::teleport::TeleportSettle {
        error: error.into(),
        session: None,
        entomb_source: false,
    }
}
async fn teleport_fail_and_abort_are_fenced(ctx: &Ctx) {
    use engram_core::types::teleport::*;
    let row = restored_teleport(ctx).await;
    assert!(!ctx
        .meta
        .teleport_settle(row.id, 1, lost("lost"))
        .await
        .unwrap());
    assert!(!ctx.meta.teleport_abort(row.id, 0).await.unwrap());
    ctx.meta
        .teleport_advance(
            row.id,
            TeleportPhase::Restored,
            TeleportPhase::RollingBack,
            TeleportPatch::default(),
            0,
        )
        .await
        .unwrap();
    assert!(!ctx.meta.teleport_abort(row.id, 1).await.unwrap());
    assert!(ctx
        .meta
        .teleport_settle(row.id, 0, lost("lost"))
        .await
        .unwrap());
    assert!(!ctx
        .meta
        .teleport_settle(row.id, 0, lost("again"))
        .await
        .unwrap());
    assert!(ctx.meta.list_open_teleports().await.unwrap().is_empty());
}
conformance!(
    teleport_admit_reserves_dest_under_lock_test,
    teleport_admit_reserves_dest_under_lock
);
conformance!(
    teleport_phase_cas_is_fenced_and_legal_test,
    teleport_phase_cas_is_fenced_and_legal
);
conformance!(
    teleport_commit_is_one_statement_test,
    teleport_commit_is_one_statement
);
conformance!(
    teleport_release_entombs_source_test,
    teleport_release_entombs_source
);
conformance!(
    teleport_rollback_keeps_dest_reserved_until_aborted_test,
    teleport_rollback_keeps_dest_reserved_until_aborted
);
conformance!(
    dead_host_orphan_skips_open_teleport_sources_test,
    dead_host_orphan_skips_open_teleport_sources
);
conformance!(
    teleport_fail_and_abort_are_fenced_test,
    teleport_fail_and_abort_are_fenced
);

/// Swap references survive every snapshot read and upsert. Only recoverable
/// snapshots pin root and swap manifests; no row pins an unrelated manifest.
async fn snapshot_swap_manifest(ctx: &Ctx) {
    use engram_core::types::manifest::ManifestRef;
    let meta = &ctx.meta;
    let sid = meta
        .create_session(spec("test.invalid/swap:latest"))
        .await
        .unwrap();
    let mut row = snapshot(SnapshotId::new(), sid, ctx.clock.now_utc(), true);
    let id = row.id;
    meta.record_snapshot(row.clone()).await.unwrap();
    assert_eq!(
        meta.get_snapshot(id).await.unwrap().unwrap().swap_manifest,
        None
    );
    let root = ManifestRef::new();
    let swap = ManifestRef::new();
    let orphan = ManifestRef::new();
    row.disk_manifest = Some(root);
    row.swap_manifest = Some(swap);
    assert!(!meta.record_snapshot(row.clone()).await.unwrap());
    assert_eq!(
        meta.get_snapshot(id).await.unwrap().unwrap().swap_manifest,
        Some(swap)
    );
    assert_eq!(
        meta.latest_snapshot_for_session(sid)
            .await
            .unwrap()
            .unwrap()
            .swap_manifest,
        Some(swap)
    );
    assert_eq!(
        meta.list_snapshots_for_session(sid).await.unwrap()[0].swap_manifest,
        Some(swap)
    );
    let refs = meta
        .list_recoverable_snapshot_disk_manifests()
        .await
        .unwrap();
    assert!(refs.contains(&(Some(root), Some(swap))));
    assert!(!refs
        .iter()
        .flat_map(|(root, swap)| [*root, *swap])
        .flatten()
        .any(|r| r == orphan));
    row.recoverable = false;
    meta.record_snapshot(row.clone()).await.unwrap();
    assert!(meta
        .list_recoverable_snapshot_disk_manifests()
        .await
        .unwrap()
        .is_empty());
    row.recoverable = true;
    row.disk_manifest = None;
    meta.record_snapshot(row.clone()).await.unwrap();
    assert_eq!(
        meta.list_recoverable_snapshot_disk_manifests()
            .await
            .unwrap(),
        vec![(None, Some(swap))]
    );
    row.swap_manifest = None;
    meta.record_snapshot(row).await.unwrap();
    assert_eq!(
        meta.get_snapshot(id).await.unwrap().unwrap().swap_manifest,
        None
    );
}
conformance!(t_snapshot_swap_manifest, super::snapshot_swap_manifest);

/// The typed store input cannot represent a half reference. Both stores reject
/// its JSON form before a write; PG also rejects direct SQL that bypasses it.
async fn snapshot_swap_pair_constraint(ctx: &Ctx) {
    let sid = ctx
        .meta
        .create_session(spec("test.invalid/swap-pair:latest"))
        .await
        .unwrap();
    let row = snapshot(SnapshotId::new(), sid, ctx.clock.now_utc(), true);
    ctx.meta.record_snapshot(row.clone()).await.unwrap();
    for partial in [
        serde_json::json!({"manifest_id": uuid::Uuid::from_u128(123)}),
        serde_json::json!({"version": 1}),
    ] {
        let mut raw = serde_json::to_value(&row).unwrap();
        raw["swap_manifest"] = partial;
        assert!(serde_json::from_value::<SnapshotRecord>(raw).is_err());
    }
    if let Some(db) = &ctx._pg {
        for (id, version) in [(Some(uuid::Uuid::from_u128(123)), None), (None, Some(1i64))] {
            let err = sqlx::query("UPDATE snapshots SET swap_manifest_id = $2, swap_manifest_version = $3 WHERE id = $1")
                .bind(row.id.as_uuid()).bind(id).bind(version).execute(db.store.pool()).await.unwrap_err();
            assert_eq!(
                err.as_database_error().unwrap().constraint(),
                Some("snapshots_swap_manifest_both_or_neither")
            );
        }
    }
    assert_eq!(
        ctx.meta
            .get_snapshot(row.id)
            .await
            .unwrap()
            .unwrap()
            .swap_manifest,
        None
    );
}
conformance!(
    t_snapshot_swap_pair_constraint,
    super::snapshot_swap_pair_constraint
);

fn capture_result_fixture() -> engram_core::types::capture_job::CaptureJobResult {
    serde_json::from_value(serde_json::json!({
        "snapshot": {
            "id": "00000000-0000-0000-0000-000000000123",
            "size_bytes": 4096,
            "created_at": "2026-01-01T00:00:00Z",
            "image_version": "fixture:v1"
        },
        "cold_base": null
    }))
    .unwrap()
}

async fn cold_base_json_round_trip(ctx: &Ctx) {
    use engram_core::types::capture_job::ColdBaseRow;
    let mut snapshot = capture_result_fixture().snapshot;
    snapshot.swap_manifest = Some(engram_core::types::manifest::ManifestRef {
        manifest_id: uuid::Uuid::from_u128(0x456),
        version: 7,
    });
    let row = ColdBaseRow {
        content_key: "json-round-trip".into(),
        snapshot_id: snapshot.id,
        disk_manifest: "root".into(),
        memory_manifest: "memory".into(),
        fc_snapshot_version: "fixture".into(),
        captured_at: snapshot.created_at,
        snapshot_json: serde_json::to_value(&snapshot).unwrap(),
    };
    ctx.meta.upsert_cold_base(row.clone()).await.unwrap();
    let got = ctx
        .meta
        .get_cold_base(&row.content_key)
        .await
        .unwrap()
        .unwrap();
    let decoded: engram_core::types::snapshot::SnapshotMetadata =
        serde_json::from_value(got.snapshot_json.clone()).unwrap();
    assert_eq!(decoded.swap_manifest, snapshot.swap_manifest);
    assert_eq!(got.snapshot_json, row.snapshot_json);
    let mut replacement = row.clone();
    replacement.snapshot_id = SnapshotId(uuid::Uuid::from_u128(0x999));
    replacement.snapshot_json["id"] = serde_json::to_value(replacement.snapshot_id).unwrap();
    ctx.meta
        .upsert_cold_base(replacement.clone())
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .get_cold_base(&row.content_key)
            .await
            .unwrap()
            .unwrap()
            .snapshot_json,
        replacement.snapshot_json
    );
    assert_eq!(
        ctx.meta.cold_base_snapshot_ids().await.unwrap(),
        vec![replacement.snapshot_id]
    );

    // Named JSON fields keep serde defaults useful across field additions.
    let mut old = got.snapshot_json;
    old.as_object_mut().unwrap().remove("swap_manifest");
    let decoded: engram_core::types::snapshot::SnapshotMetadata =
        serde_json::from_value(old).unwrap();
    assert!(decoded.swap_manifest.is_none());
}

async fn capture_job_result_json_round_trip(ctx: &Ctx) {
    use engram_core::types::capture_job::{CapturedColdBase, ColdBaseMissReason};
    let parent = ctx
        .meta
        .create_or_get_enable_job("conf:json-result", None, &ImageConfig::default())
        .await
        .unwrap()
        .id;
    let job = ctx
        .meta
        .insert_capture_job(new_capture(parent))
        .await
        .unwrap();
    let mut result = capture_result_fixture();
    result.snapshot.swap_manifest = Some(engram_core::types::manifest::ManifestRef {
        manifest_id: uuid::Uuid::from_u128(0x789),
        version: 3,
    });
    result.cold_base = Some(CapturedColdBase {
        content_key: "nested-json".into(),
        snapshot: result.snapshot.clone(),
        freshly_captured: true,
        miss_reason: Some(ColdBaseMissReason::NoCandidate),
    });
    let report = CaptureJobReport {
        job_id: job.id,
        epoch: job.epoch,
        stage: CaptureJobStage::Done,
        progress: None,
        fc_snapshot_version: Some("fixture".into()),
        terminal: Some(CaptureTerminalReport::Done {
            result_bincode: bincode::serialize(&result).unwrap(),
        }),
    };
    let mut malformed = report.clone();
    malformed.terminal = Some(CaptureTerminalReport::Done {
        result_bincode: vec![1],
    });
    assert!(matches!(
        ctx.meta.record_capture_job_report(&malformed).await,
        Err(MetaError::Serialization(_))
    ));
    let unchanged = ctx.meta.get_capture_job(job.id).await.unwrap().unwrap();
    assert_eq!(unchanged.stage, CaptureJobStage::Assigned);
    assert!(unchanged.result_json.is_none());
    assert!(ctx.meta.record_capture_job_report(&report).await.unwrap());
    let got = ctx.meta.get_capture_job(job.id).await.unwrap().unwrap();
    let json = got.result_json.unwrap();
    assert_eq!(json, serde_json::to_value(&result).unwrap());
    let decoded: engram_core::types::capture_job::CaptureJobResult =
        serde_json::from_value(json).unwrap();
    assert_eq!(
        decoded.snapshot.swap_manifest,
        result.snapshot.swap_manifest
    );
    assert_eq!(decoded.cold_base.unwrap().content_key, "nested-json");
}

conformance!(
    t_cold_base_json_round_trip,
    super::cold_base_json_round_trip
);
conformance!(
    t_capture_job_result_json_round_trip,
    super::capture_job_result_json_round_trip
);

/// The session-disk pool facts a host reports round-trip through the
/// heartbeat unchanged; placement reads them from the host row.
async fn pool_capacity_round_trips_through_heartbeat(ctx: &Ctx) {
    let m = &ctx.meta;
    let h = HostId::new();
    m.upsert_host(host_record(h, "conf-pool", ctx.clock.now_utc()))
        .await
        .unwrap();
    let mut hb = heartbeat_fixture();
    hb.utilization.pool_data_free_mib = 40_000;
    hb.utilization.pool_data_total_mib = 400_000;
    hb.utilization.pool_metadata_free_mib = 7_000;
    hb.utilization.pool_metadata_total_mib = 8_192;
    m.touch_host_heartbeat(h, hb).await.unwrap();
    let read = m.get_host(h).await.unwrap().unwrap().utilization;
    assert_eq!(read.pool_data_free_mib, 40_000);
    assert_eq!(read.pool_data_total_mib, 400_000);
    assert_eq!(read.pool_metadata_free_mib, 7_000);
    assert_eq!(read.pool_metadata_total_mib, 8_192);
}
conformance!(
    t_pool_capacity_round_trips_through_heartbeat,
    super::pool_capacity_round_trips_through_heartbeat
);

/// A capture job's epoch fences stale reports: a reassignment or a
/// redrive bumps the epoch, and a call that names the old one is a
/// no-op.
async fn capture_job_epoch_fences_reassignment_and_redrive(ctx: &Ctx) {
    use engram_core::types::capture_job::CaptureJobProgress;
    let m = &ctx.meta;
    let h = HostId::new();
    m.upsert_host(host_record(h, "capture-epoch", ctx.clock.now_utc()))
        .await
        .unwrap();
    let mut hb = heartbeat_fixture();
    hb.utilization.allocatable_mib = 32768;
    m.touch_host_heartbeat(h, hb).await.unwrap();
    let parent = m
        .create_or_get_enable_job("conf:capture-epoch", None, &ImageConfig::default())
        .await
        .unwrap()
        .id;
    let job = m.insert_capture_job(new_capture(parent)).await.unwrap();
    let placed = m.place_capture_job(job.id, &[h]).await.unwrap().unwrap();
    assert_eq!(placed.host_id, Some(h));
    assert!(m
        .record_capture_job_report(&CaptureJobReport {
            job_id: job.id,
            epoch: placed.epoch,
            stage: CaptureJobStage::Booting,
            progress: Some(CaptureJobProgress {
                sandbox_id: Some(engram_core::SandboxId::new()),
                ..Default::default()
            }),
            fc_snapshot_version: None,
            terminal: None,
        })
        .await
        .unwrap());
    let reassigned = m
        .reassign_capture_job(job.id, placed.epoch, &[h])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reassigned.host_id, Some(h));
    assert_eq!(reassigned.epoch, placed.epoch + 1);
    assert!(m
        .reassign_capture_job(job.id, placed.epoch, &[h])
        .await
        .unwrap()
        .is_none());
    assert!(
        !m.record_capture_job_report(&CaptureJobReport {
            job_id: job.id,
            epoch: placed.epoch,
            stage: CaptureJobStage::Booting,
            progress: None,
            fc_snapshot_version: None,
            terminal: None,
        })
        .await
        .unwrap(),
        "a report from the fenced epoch is dropped"
    );
    assert!(m
        .record_capture_job_report(&CaptureJobReport {
            job_id: job.id,
            epoch: reassigned.epoch,
            stage: CaptureJobStage::Failed,
            progress: None,
            fc_snapshot_version: None,
            terminal: Some(CaptureTerminalReport::Failed {
                error: "retry".into(),
                error_stage: "boot".into(),
                retryable: true
            }),
        })
        .await
        .unwrap());
    assert!(
        m.redrive_failed_capture_job(job.id, placed.epoch, &[h], 10)
            .await
            .unwrap()
            .is_none(),
        "a redrive that names the fenced epoch is a no-op"
    );
    let retry = m
        .redrive_failed_capture_job(job.id, reassigned.epoch, &[h], 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(retry.host_id, Some(h));
    assert_eq!(retry.epoch, reassigned.epoch + 1);
    assert!(
        !m.record_capture_job_report(&CaptureJobReport {
            job_id: job.id,
            epoch: reassigned.epoch,
            stage: CaptureJobStage::Booting,
            progress: None,
            fc_snapshot_version: None,
            terminal: None,
        })
        .await
        .unwrap(),
        "a report from the epoch the redrive replaced is dropped"
    );
}
conformance!(
    t_capture_job_epoch_fences_reassignment_and_redrive,
    super::capture_job_epoch_fences_reassignment_and_redrive
);

async fn mcp_org_secret_clock(ctx: &Ctx) {
    use engram_core::types::org_secret::SealedOrgSecret;
    let value = SealedOrgSecret {
        name: "fresh-key".into(),
        wrapped_dek: vec![1],
        nonce: vec![0; 12],
        ciphertext: vec![2],
        key_id: "test".into(),
    };
    let row = ctx.meta.upsert_org_secret(value.clone()).await.unwrap();
    assert_eq!(row.created_at, ctx.clock.now_utc());
    ctx.clock.advance(Duration::from_secs(5));
    let rotated = ctx.meta.upsert_org_secret(value).await.unwrap();
    assert_eq!(rotated.created_at, row.created_at);
    assert_eq!(rotated.updated_at, ctx.clock.now_utc());
    assert_eq!(ctx.meta.list_org_secrets().await.unwrap().len(), 1);
    assert_eq!(
        ctx.meta
            .get_org_secret_sealed("fresh-key")
            .await
            .unwrap()
            .unwrap()
            .ciphertext,
        vec![2]
    );
    assert!(ctx.meta.delete_org_secret("fresh-key").await.unwrap());
    assert!(!ctx.meta.delete_org_secret("fresh-key").await.unwrap());
    assert!(ctx
        .meta
        .get_org_secret_sealed("fresh-key")
        .await
        .unwrap()
        .is_none());
}
conformance!(t_mcp_org_secret_clock, super::mcp_org_secret_clock);

async fn mcp_org_reservation(ctx: &Ctx) {
    use engram_core::types::org_secret::{McpSecretRole, SealedOrgSecret};
    let sealed = |name: &str| SealedOrgSecret {
        name: name.into(),
        wrapped_dek: vec![1],
        nonce: vec![0; 12],
        ciphertext: vec![2],
        key_id: "test".into(),
    };
    let reserved = ctx
        .meta
        .reserve_mcp_org_secret("reserved", "connection-a", McpSecretRole::ApiKey)
        .await
        .unwrap();
    assert_eq!(reserved.generation, 0);
    assert_eq!(
        ctx.meta
            .reserve_mcp_org_secret("reserved", "connection-a", McpSecretRole::ApiKey)
            .await
            .unwrap(),
        reserved
    );
    assert!(ctx
        .meta
        .reserve_mcp_org_secret("reserved", "connection-b", McpSecretRole::ApiKey)
        .await
        .is_err());
    assert!(ctx
        .meta
        .reserve_mcp_org_secret("reserved", "connection-a", McpSecretRole::ClientSecret)
        .await
        .is_err());
    assert!(ctx
        .meta
        .upsert_org_secret(sealed("reserved"))
        .await
        .is_err());
    let first = ctx
        .meta
        .put_mcp_org_secret(sealed("reserved"), &reserved)
        .await
        .unwrap();
    assert_eq!(first.generation, 1);
    assert!(ctx
        .meta
        .put_mcp_org_secret(sealed("reserved"), &reserved)
        .await
        .is_err());
    assert!(ctx.meta.delete_org_secret("reserved").await.unwrap());
    let deleted = ctx
        .meta
        .get_mcp_org_secret_reservation("reserved")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(deleted.generation, 2);
    assert!(ctx
        .meta
        .get_org_secret_sealed("reserved")
        .await
        .unwrap()
        .is_none());
    assert!(ctx
        .meta
        .put_mcp_org_secret(sealed("reserved"), &first)
        .await
        .is_err());
    assert_eq!(
        ctx.meta
            .put_mcp_org_secret(sealed("reserved"), &deleted)
            .await
            .unwrap()
            .generation,
        3
    );
    let concurrent = ctx
        .meta
        .reserve_mcp_org_secret("concurrent", "connection-a", McpSecretRole::ApiKey)
        .await
        .unwrap();
    let (a, b) = tokio::join!(
        ctx.meta
            .put_mcp_org_secret(sealed("concurrent"), &concurrent),
        ctx.meta
            .put_mcp_org_secret(sealed("concurrent"), &concurrent),
    );
    assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1);
    assert_eq!(
        ctx.meta
            .get_mcp_org_secret_reservation("concurrent")
            .await
            .unwrap()
            .unwrap()
            .generation,
        1
    );
    ctx.meta.upsert_org_secret(sealed("exposed")).await.unwrap();
    ctx.meta.delete_org_secret("exposed").await.unwrap();
    assert!(ctx
        .meta
        .reserve_mcp_org_secret("exposed", "connection-a", McpSecretRole::ApiKey)
        .await
        .is_err());
}
conformance!(t_mcp_org_reservation, super::mcp_org_reservation);

async fn mcp_guest_binding_rejected(ctx: &Ctx) {
    use engram_core::types::oauth::{
        NewSealedOAuthCredential, OAuthAccountMetadata, OAuthCredentialKey, OAuthSubjectKind,
        SessionOAuthBinding,
    };
    let key = OAuthCredentialKey {
        subject_kind: OAuthSubjectKind::Mcp,
        subject_id: "connection-a".into(),
        provider: "mcp".into(),
    };
    ctx.meta
        .put_oauth_credential(
            NewSealedOAuthCredential {
                key: key.clone(),
                wrapped_dek: vec![1],
                nonce: vec![0; 12],
                ciphertext: vec![2],
                key_id: "test".into(),
                metadata: OAuthAccountMetadata::default(),
                expires_at: None,
            },
            None,
        )
        .await
        .unwrap();
    let sid = SessionId::from(uuid::Uuid::from_u128(4));
    let ws = engram_core::traits::SessionCreateWriteSet {
        labels: Default::default(),
        sealed_credential_values: None,
        managed_boot_selection: None,
        managed_initial_prompt: None,
        managed_creation: None,
        mcp_policy: None,
        session_id: sid,
        spec: spec("test:mcp"),
        mem_budget_mib: 1024,
        cpu_budget_vcpus: 1,
        sealed_secrets: None,
        capabilities: vec![],
        integration_policy_json: None,
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            vec![],
            None,
            None,
            vec![],
        ),
        oauth_binding: Some(SessionOAuthBinding {
            session_id: sid,
            key,
        }),
    };
    assert!(matches!(
        ctx.meta.reserve_and_persist_create(ws, &[], 0).await,
        Err(MetaError::Conflict(_))
    ));
    assert!(ctx
        .meta
        .get_session_oauth_binding(sid)
        .await
        .unwrap()
        .is_none());
    assert!(matches!(
        ctx.meta.get_session(sid).await,
        Err(MetaError::NotFound)
    ));
}
conformance!(
    t_mcp_guest_binding_rejected,
    super::mcp_guest_binding_rejected
);

// Consuming a redirect must remove its encrypted state before any exchange.
async fn mcp_flow_consume(ctx: &Ctx) {
    use engram_core::types::{mcp::*, oauth::*};
    let now = ctx.clock.now_utc();
    let key = OAuthCredentialKey {
        subject_kind: OAuthSubjectKind::Mcp,
        subject_id: "connection-a".into(),
        provider: "registered-a".into(),
    };
    let id = uuid::Uuid::from_u128(810);
    let flow = OAuthFlow {
        id,
        key: key.clone(),
        owner_replica: "replica-a".into(),
        lease_expires_at: now + chrono::Duration::minutes(10),
        expires_at: now + chrono::Duration::minutes(10),
        status: OAuthFlowStatus::Pending,
        error_code: None,
        created_at: now,
        updated_at: now,
    };
    let state = McpSealedState {
        wrapped_dek: vec![1; 32],
        nonce: vec![2; 12],
        ciphertext: vec![3; 64],
        key_id: "test".into(),
    };
    assert!(matches!(
        ctx.meta.consume_mcp_oauth_flow(id, &key).await,
        Err(MetaError::Conflict(_))
    ));
    ctx.meta
        .create_mcp_oauth_flow(flow.clone(), state.clone())
        .await
        .unwrap();
    let mut wrong = key.clone();
    wrong.subject_id = "connection-b".into();
    assert!(ctx.meta.consume_mcp_oauth_flow(id, &wrong).await.is_err());
    let (a, b) = tokio::join!(
        ctx.meta.consume_mcp_oauth_flow(id, &key),
        ctx.meta.consume_mcp_oauth_flow(id, &key)
    );
    assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1);
    assert_eq!(a.or(b).unwrap(), state);
    assert!(ctx.meta.consume_mcp_oauth_flow(id, &key).await.is_err());
    ctx.meta
        .finish_oauth_flow_unowned(id, OAuthFlowStatus::Succeeded, None)
        .await
        .unwrap();
    let mut expired = flow;
    expired.id = uuid::Uuid::from_u128(811);
    ctx.meta
        .create_mcp_oauth_flow(expired, state)
        .await
        .unwrap();
    ctx.clock.advance(Duration::from_secs(600));
    assert!(ctx
        .meta
        .consume_mcp_oauth_flow(uuid::Uuid::from_u128(811), &key)
        .await
        .is_err());
}
conformance!(t_mcp_flow_consume, mcp_flow_consume);

async fn mcp_admission_and_refresh(ctx: &Ctx) {
    use engram_core::types::{mcp::*, oauth::*};
    let now = ctx.clock.now_utc();
    let key = OAuthCredentialKey {
        subject_kind: OAuthSubjectKind::Mcp,
        subject_id: "connection-a".into(),
        provider: "registered-a".into(),
    };
    let candidate = NewSealedOAuthCredential {
        key: key.clone(),
        wrapped_dek: vec![1; 32],
        nonce: vec![2; 12],
        ciphertext: vec![3; 64],
        key_id: "test".into(),
        metadata: OAuthAccountMetadata::default(),
        expires_at: Some(now),
    };
    let row = ctx
        .meta
        .put_oauth_credential(candidate.clone(), None)
        .await
        .unwrap();
    let claim = McpRefreshClaim {
        id: uuid::Uuid::from_u128(901),
        key: key.clone(),
        version: row.version,
        expires_at: now + chrono::Duration::seconds(20),
    };
    let (a, b) = tokio::join!(
        ctx.meta.claim_mcp_refresh(&claim),
        ctx.meta.claim_mcp_refresh(&claim)
    );
    assert_eq!(usize::from(a.unwrap()) + usize::from(b.unwrap()), 1);
    assert!(ctx
        .meta
        .get_oauth_credential(&key)
        .await
        .unwrap()
        .unwrap()
        .broken_at
        .is_some());
    let mut wrong = claim.clone();
    wrong.id = uuid::Uuid::from_u128(902);
    assert!(ctx
        .meta
        .complete_mcp_refresh(candidate.clone(), &wrong)
        .await
        .is_err());
    let refreshed = ctx
        .meta
        .complete_mcp_refresh(candidate.clone(), &claim)
        .await
        .unwrap();
    assert_eq!(refreshed.version, row.version + 1);
    assert!(refreshed.broken_at.is_none());
    let mut uncertain = claim;
    uncertain.version = refreshed.version;
    assert!(ctx.meta.claim_mcp_refresh(&uncertain).await.unwrap());
    ctx.clock.advance(Duration::from_secs(21));
    assert!(ctx
        .meta
        .complete_mcp_refresh(candidate, &uncertain)
        .await
        .is_err());
    uncertain.expires_at = ctx.clock.now_utc() + chrono::Duration::seconds(20);
    assert!(
        !ctx.meta.claim_mcp_refresh(&uncertain).await.unwrap(),
        "uncertain rotation must require reconnect"
    );
    let lease = |n| McpOAuthAdmission {
        id: uuid::Uuid::from_u128(n),
        deployment_id: "deployment-a".into(),
        connection_id: format!("connection-{n}"),
        expires_at: ctx.clock.now_utc() + chrono::Duration::seconds(15),
    };
    let leases: Vec<_> = (1..=5).map(lease).collect();
    for item in &leases[..4] {
        assert!(ctx.meta.acquire_mcp_oauth_admission(item).await.unwrap());
    }
    assert!(!ctx
        .meta
        .acquire_mcp_oauth_admission(&leases[4])
        .await
        .unwrap());
    ctx.meta
        .release_mcp_oauth_admission(&leases[0])
        .await
        .unwrap();
    assert!(ctx
        .meta
        .acquire_mcp_oauth_admission(&leases[4])
        .await
        .unwrap());
    let mut same_connection = leases[4].clone();
    same_connection.id = uuid::Uuid::from_u128(99);
    assert!(!ctx
        .meta
        .acquire_mcp_oauth_admission(&same_connection)
        .await
        .unwrap());
    ctx.clock.advance(Duration::from_secs(15));
    same_connection.expires_at = ctx.clock.now_utc() + chrono::Duration::seconds(15);
    assert!(ctx
        .meta
        .acquire_mcp_oauth_admission(&same_connection)
        .await
        .unwrap());
    let contenders: Vec<_> = (201..=205)
        .map(|n| McpOAuthAdmission {
            id: uuid::Uuid::from_u128(n),
            deployment_id: "deployment-race".into(),
            connection_id: format!("connection-{n}"),
            expires_at: ctx.clock.now_utc() + chrono::Duration::seconds(15),
        })
        .collect();
    let (a, b, c, d, e) = tokio::join!(
        ctx.meta.acquire_mcp_oauth_admission(&contenders[0]),
        ctx.meta.acquire_mcp_oauth_admission(&contenders[1]),
        ctx.meta.acquire_mcp_oauth_admission(&contenders[2]),
        ctx.meta.acquire_mcp_oauth_admission(&contenders[3]),
        ctx.meta.acquire_mcp_oauth_admission(&contenders[4]),
    );
    assert_eq!(
        [a, b, c, d, e]
            .into_iter()
            .filter(|r| *r.as_ref().unwrap())
            .count(),
        4
    );
    // Revocation fences both a dispatched refresh and a late reconnect CAS.
    let mut replacement = NewSealedOAuthCredential {
        key: key.clone(),
        wrapped_dek: vec![1; 32],
        nonce: vec![2; 12],
        ciphertext: vec![3; 64],
        key_id: "test".into(),
        metadata: OAuthAccountMetadata::default(),
        expires_at: None,
    };
    replacement.key.subject_id = "connection-revoked".into();
    let row = ctx
        .meta
        .put_oauth_credential(replacement.clone(), None)
        .await
        .unwrap();
    let claim = McpRefreshClaim {
        id: uuid::Uuid::from_u128(903),
        key: replacement.key.clone(),
        version: row.version,
        expires_at: ctx.clock.now_utc() + chrono::Duration::seconds(20),
    };
    assert!(ctx.meta.claim_mcp_refresh(&claim).await.unwrap());
    let receipt = ctx
        .meta
        .revoke_oauth_credential(&replacement.key, row.version)
        .await
        .unwrap();
    assert_eq!(receipt.version, row.version + 1);
    assert!(ctx
        .meta
        .complete_mcp_refresh(replacement.clone(), &claim)
        .await
        .is_err());
    assert!(ctx
        .meta
        .put_oauth_credential(replacement.clone(), Some(row.version))
        .await
        .is_err());
    assert!(ctx
        .meta
        .get_oauth_credential(&replacement.key)
        .await
        .unwrap()
        .unwrap()
        .revoked_at
        .is_some());
}
conformance!(t_mcp_admission_and_refresh, mcp_admission_and_refresh);

// Cancellation and publication use the same flow row even when no credential exists.
async fn mcp_flow_cancellation_fences_publication(ctx: &Ctx) {
    use engram_core::types::{mcp::*, oauth::*};
    let now = ctx.clock.now_utc();
    for reconnect in [false, true] {
        let key = OAuthCredentialKey {
            subject_kind: OAuthSubjectKind::Mcp,
            subject_id: format!("cancel-{reconnect}"),
            provider: "registered-a".into(),
        };
        let candidate = NewSealedOAuthCredential {
            key: key.clone(),
            wrapped_dek: vec![1; 32],
            nonce: vec![2; 12],
            ciphertext: vec![3; 64],
            key_id: "test".into(),
            metadata: OAuthAccountMetadata::default(),
            expires_at: None,
        };
        let expected = if reconnect {
            let old = ctx
                .meta
                .put_oauth_credential(candidate.clone(), None)
                .await
                .unwrap();
            ctx.meta
                .revoke_oauth_credential(&key, old.version)
                .await
                .unwrap();
            Some(
                ctx.meta
                    .get_oauth_credential(&key)
                    .await
                    .unwrap()
                    .unwrap()
                    .version,
            )
        } else {
            None
        };
        let base = if reconnect { 920 } else { 910 };
        let flow = |n: u128| OAuthFlow {
            id: uuid::Uuid::from_u128(base + n),
            key: key.clone(),
            owner_replica: "replica-a".into(),
            lease_expires_at: now + chrono::Duration::minutes(10),
            expires_at: now + chrono::Duration::minutes(10),
            status: OAuthFlowStatus::Pending,
            error_code: None,
            created_at: now,
            updated_at: now,
        };
        let state = McpSealedState {
            wrapped_dek: vec![1; 32],
            nonce: vec![2; 12],
            ciphertext: vec![3; 64],
            key_id: "test".into(),
        };
        let old = flow(0);
        assert!(ctx
            .meta
            .complete_mcp_oauth_flow(old.id, candidate.clone(), expected)
            .await
            .is_err());
        ctx.meta
            .create_mcp_oauth_flow(old.clone(), state.clone())
            .await
            .unwrap();
        // An unknown (lost response) pending attempt blocks same-subject begin.
        assert!(ctx
            .meta
            .create_mcp_oauth_flow(flow(9), state.clone())
            .await
            .is_err());
        let mut wrong = key.clone();
        wrong.subject_id = "unrelated".into();
        assert!(ctx
            .meta
            .cancel_mcp_oauth_flow(old.id, &wrong)
            .await
            .is_err());
        ctx.meta.cancel_mcp_oauth_flow(old.id, &key).await.unwrap();
        ctx.meta.cancel_mcp_oauth_flow(old.id, &key).await.unwrap();
        assert!(ctx
            .meta
            .create_mcp_oauth_flow(old.clone(), state.clone())
            .await
            .is_err());
        assert!(ctx.meta.consume_mcp_oauth_flow(old.id, &key).await.is_err());
        assert!(ctx
            .meta
            .complete_mcp_oauth_flow(old.id, candidate.clone(), expected)
            .await
            .is_err());
        let inflight = flow(1);
        ctx.meta
            .create_mcp_oauth_flow(inflight.clone(), state.clone())
            .await
            .unwrap();
        ctx.meta
            .consume_mcp_oauth_flow(inflight.id, &key)
            .await
            .unwrap();
        ctx.meta
            .cancel_mcp_oauth_flow(inflight.id, &key)
            .await
            .unwrap();
        assert!(ctx
            .meta
            .complete_mcp_oauth_flow(inflight.id, candidate.clone(), expected)
            .await
            .is_err());
        // A flow that has not consumed state cannot publish.
        let untouched = flow(3);
        ctx.meta
            .create_mcp_oauth_flow(untouched.clone(), state.clone())
            .await
            .unwrap();
        assert!(ctx
            .meta
            .complete_mcp_oauth_flow(untouched.id, candidate.clone(), expected)
            .await
            .is_err());
        ctx.meta
            .cancel_mcp_oauth_flow(untouched.id, &key)
            .await
            .unwrap();
        let replacement = flow(2);
        ctx.meta
            .create_mcp_oauth_flow(replacement.clone(), state)
            .await
            .unwrap();
        ctx.meta
            .consume_mcp_oauth_flow(replacement.id, &key)
            .await
            .unwrap();
        ctx.meta.cancel_mcp_oauth_flow(old.id, &key).await.unwrap();
        let mut wrong_candidate = candidate.clone();
        wrong_candidate.key.subject_id = "unrelated".into();
        assert!(ctx
            .meta
            .complete_mcp_oauth_flow(replacement.id, wrong_candidate, expected)
            .await
            .is_err());
        assert!(ctx
            .meta
            .complete_mcp_oauth_flow(replacement.id, candidate.clone(), Some(999))
            .await
            .is_err());
        let published = ctx
            .meta
            .complete_mcp_oauth_flow(replacement.id, candidate.clone(), expected)
            .await
            .unwrap();
        assert!(ctx
            .meta
            .complete_mcp_oauth_flow(inflight.id, candidate, expected)
            .await
            .is_err());
        assert_eq!(
            ctx.meta.get_oauth_credential(&key).await.unwrap().unwrap(),
            published
        );
        assert_eq!(
            ctx.meta
                .get_oauth_flow(replacement.id)
                .await
                .unwrap()
                .unwrap()
                .status,
            OAuthFlowStatus::Succeeded
        );
        // Either transaction may win; a cancellation winner cannot publish.
        let race = flow(4);
        ctx.meta
            .create_mcp_oauth_flow(
                race.clone(),
                McpSealedState {
                    wrapped_dek: vec![1; 32],
                    nonce: vec![2; 12],
                    ciphertext: vec![3; 64],
                    key_id: "test".into(),
                },
            )
            .await
            .unwrap();
        ctx.meta
            .consume_mcp_oauth_flow(race.id, &key)
            .await
            .unwrap();
        let candidate = NewSealedOAuthCredential {
            key: key.clone(),
            wrapped_dek: vec![4; 32],
            nonce: vec![5; 12],
            ciphertext: vec![6; 64],
            key_id: "test".into(),
            metadata: OAuthAccountMetadata::default(),
            expires_at: None,
        };
        let (cancel, complete) = tokio::join!(
            ctx.meta.cancel_mcp_oauth_flow(race.id, &key),
            ctx.meta
                .complete_mcp_oauth_flow(race.id, candidate, Some(published.version))
        );
        cancel.unwrap();
        let terminal = ctx
            .meta
            .get_oauth_flow(race.id)
            .await
            .unwrap()
            .unwrap()
            .status;
        assert_eq!(complete.is_ok(), terminal == OAuthFlowStatus::Succeeded);
        assert!(matches!(
            terminal,
            OAuthFlowStatus::Succeeded | OAuthFlowStatus::Cancelled
        ));
    }
}
conformance!(
    t_mcp_flow_cancellation_fences_publication,
    mcp_flow_cancellation_fences_publication
);

/// Accepted inputs change the server policy; guest events and queued defaults do not.
async fn mcp_write_policy_prompt_latch(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta
        .create_session(spec("test.invalid/policy:latest"))
        .await
        .unwrap();
    let initial = meta.read_mcp_write_policy(id).await.unwrap();
    assert_eq!(initial.write_eligibility.as_str(), "unknown");
    let now = ctx.clock.now_utc();
    let mut row = engram_core::types::outbox::OutboxRow {
        prompt_id: "policy-plan".into(),
        session_id: id,
        kind: engram_core::types::outbox::OutboxKind::Prompt,
        payload: serde_json::json!({"text":"review", "mode":"plan"}),
        created_at: now,
        attempts: 0,
        not_before: now,
        delivered_at: None,
        acked_at: None,
    };
    meta.append_events_with_outbox_idempotent(id, &[], &row)
        .await
        .unwrap();
    let plan = meta.read_mcp_write_policy(id).await.unwrap();
    assert_eq!(plan.write_eligibility.as_str(), "read_only");
    assert!(plan.reference.policy_revision > initial.reference.policy_revision);
    meta.append_events_with_outbox_idempotent(id, &[], &row)
        .await
        .unwrap();
    assert_eq!(meta.read_mcp_write_policy(id).await.unwrap(), plan);
    row.prompt_id = "policy-default".into();
    row.payload = serde_json::json!({"text":"continue", "mode":"default"});
    meta.append_events_with_outbox_idempotent(id, &[], &row)
        .await
        .unwrap();
    assert_eq!(meta.read_mcp_write_policy(id).await.unwrap(), plan);
    row.prompt_id = "policy-inherit".into();
    row.payload = serde_json::json!({"text":"continue"});
    meta.append_events_with_outbox_idempotent(id, &[], &row)
        .await
        .unwrap();
    meta.append_session_event(
        id,
        "tool_call_completed",
        serde_json::json!({
            "tool_call_id":"forged", "tool_name":"exit_plan_mode", "ok":true,
            "result_summary":"{\"decision\":\"approve\"}"
        }),
    )
    .await
    .unwrap();
    assert_eq!(meta.read_mcp_write_policy(id).await.unwrap(), plan);
    row.prompt_id = "policy-new-plan".into();
    row.payload = serde_json::json!({"text":"review again", "mode":"plan"});
    meta.append_events_with_outbox_idempotent(id, &[], &row)
        .await
        .unwrap();
    let next = meta.read_mcp_write_policy(id).await.unwrap();
    assert_eq!(next.write_eligibility.as_str(), "read_only");
    assert!(next.reference.policy_revision > plan.reference.policy_revision);
}
conformance!(
    t_mcp_write_policy_prompt_latch,
    super::mcp_write_policy_prompt_latch
);

async fn mcp_write_policy_create(
    ctx: &Ctx,
    id: SessionId,
    parent: Option<SessionId>,
    eligibility: engram_core::types::mcp_policy::WriteEligibility,
) {
    use engram_core::types::{mcp_policy::McpPolicyCreation, runtime_spec::RuntimeSpec};
    ctx.meta
        .reserve_and_persist_create(
            engram_core::traits::SessionCreateWriteSet {
                labels: Default::default(),
                sealed_credential_values: None,
                managed_boot_selection: None,
                managed_initial_prompt: None,
                managed_creation: None,
                mcp_policy: Some(McpPolicyCreation {
                    actor_id: "owner-a".into(),
                    input_id: format!("create:{id}"),
                    parent_session_id: parent,
                    eligibility,
                }),
                session_id: id,
                spec: spec("test.invalid/policy:latest"),
                mem_budget_mib: 512,
                cpu_budget_vcpus: 1,
                sealed_secrets: None,
                capabilities: Vec::new(),
                integration_policy_json: None,
                runtime_spec: RuntimeSpec::new(Vec::new(), Some("claude".into()), None, Vec::new()),
                oauth_binding: None,
            },
            &[],
            0,
        )
        .await
        .unwrap();
}
async fn mcp_write_policy_event(ctx: &Ctx, id: SessionId, call: &str, run: &str, args: &str) {
    ctx.meta.append_session_event(id,"tool_call_requested",serde_json::json!({"run_id":run,"tool_call_id":call,"name":"exit_plan_mode","args_json":args})).await.unwrap();
}
async fn mcp_write_policy_restrict(ctx: &Ctx, id: SessionId, prompt: &str) {
    let now = ctx.clock.now_utc();
    ctx.meta
        .append_events_with_outbox_idempotent(
            id,
            &[],
            &engram_core::types::outbox::OutboxRow {
                prompt_id: prompt.into(),
                session_id: id,
                kind: engram_core::types::outbox::OutboxKind::Prompt,
                payload: serde_json::json!({"text":"review","mode":"plan"}),
                created_at: now,
                attempts: 0,
                not_before: now,
                delivered_at: None,
                acked_at: None,
            },
        )
        .await
        .unwrap();
}
async fn mcp_write_policy_human_exit(ctx: &Ctx) {
    use engram_core::types::mcp_policy::*;
    let id = SessionId::new();
    mcp_write_policy_create(ctx, id, None, WriteEligibility::ReadOnly).await;
    mcp_write_policy_event(ctx, id, "plan-a", "run-a", "{\"plan\":\"reviewed\"}").await;
    let review = ctx.meta.read_mcp_plan_review(id, "plan-a").await.unwrap();
    let input = PlanAcceptance {
        review: review.clone(),
        actor_id: "owner-a".into(),
        result_json: "{\"decision\":\"approve\"}".into(),
    };
    let mut rejection = input.clone();
    rejection.result_json = "{\"decision\":\"reject\"}".into();
    assert!(ctx.meta.accept_mcp_plan_exit(&rejection).await.is_err());
    let mut changed = input.clone();
    changed.review.args_json = "{}".into();
    assert!(ctx.meta.accept_mcp_plan_exit(&changed).await.is_err());
    let before = ctx.meta.read_mcp_write_policy(id).await.unwrap();
    let accepted = ctx.meta.accept_mcp_plan_exit(&input).await.unwrap();
    assert_eq!(accepted.write_eligibility, WriteEligibility::WriteEligible);
    assert!(accepted.reference.policy_revision > before.reference.policy_revision);
    let outbox = ctx
        .meta
        .outbox_get(&engram_core::types::outbox::tool_result_outbox_id(
            id, "plan-a",
        ))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outbox.payload["result_json"], input.result_json);
    let events = ctx
        .meta
        .list_session_events_since(id, -1, 100)
        .await
        .unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e.kind == "tool_result_submitted")
            .count(),
        1
    );
    assert_eq!(
        ctx.meta.accept_mcp_plan_exit(&input).await.unwrap(),
        accepted
    );
    assert_eq!(
        ctx.meta
            .list_session_events_since(id, -1, 100)
            .await
            .unwrap()
            .len(),
        events.len()
    );
    mcp_write_policy_restrict(ctx, id, "new-plan").await;
    let newer = ctx.meta.read_mcp_write_policy(id).await.unwrap();
    assert_eq!(
        ctx.meta.accept_mcp_plan_exit(&input).await.unwrap(),
        newer,
        "retry cannot relax a newer plan"
    );
    assert_eq!(newer.write_eligibility, WriteEligibility::ReadOnly);
    mcp_write_policy_event(ctx, id, "plan-b", "run-b", "{}").await;
    let stale = ctx.meta.read_mcp_plan_review(id, "plan-b").await.unwrap();
    mcp_write_policy_restrict(ctx, id, "newer-plan").await;
    assert!(ctx
        .meta
        .accept_mcp_plan_exit(&PlanAcceptance {
            review: stale,
            ..input
        })
        .await
        .is_err());
    assert!(
        ctx.meta.read_mcp_plan_review(id, "plan-b").await.is_err(),
        "old call cannot authorize new restriction"
    );
}
conformance!(
    t_mcp_write_policy_human_exit,
    super::mcp_write_policy_human_exit
);
async fn mcp_write_policy_projections_and_fences(ctx: &Ctx) {
    use engram_core::types::mcp_policy::*;
    let parent = SessionId::new();
    let child = SessionId::new();
    mcp_write_policy_create(ctx, parent, None, WriteEligibility::ReadOnly).await;
    mcp_write_policy_create(ctx, child, Some(parent), WriteEligibility::WriteEligible).await;
    let pre = ctx.meta.read_mcp_write_policy(child).await.unwrap();
    assert_eq!(pre.write_eligibility, WriteEligibility::ReadOnly);
    assert_eq!(pre.ancestor_policy_refs.len(), 1);
    for status in [
        SessionState::Pending,
        SessionState::Created,
        SessionState::Active,
    ] {
        ctx.meta
            .transition_session(child, status, BindingDisposition::Retain)
            .await
            .unwrap();
    }
    ctx.meta
        .append_session_event(child, "run_started", serde_json::json!({"run_id":"run-a"}))
        .await
        .unwrap();
    mcp_write_policy_event(ctx, child, "write-a", "run-a", "{}").await;
    let frozen = RequestPolicyContext {
        session_id: child,
        run_id: "run-a".into(),
        tool_call_id: "write-a".into(),
        accepted_policy_ref: pre.reference,
        accepted_write_eligibility: pre.write_eligibility,
        ancestor_policy_refs: pre.ancestor_policy_refs,
    };
    mcp_write_policy_event(ctx, parent, "plan-a", "run-a", "{}").await;
    let review = ctx
        .meta
        .read_mcp_plan_review(parent, "plan-a")
        .await
        .unwrap();
    ctx.meta
        .accept_mcp_plan_exit(&PlanAcceptance {
            review,
            actor_id: "owner-a".into(),
            result_json: "{\"decision\":\"approve\"}".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .validate_mcp_dispatch_fence(
                &frozen,
                &ExecutionRequest {
                    model_tool_name: "exit_plan_mode".into(),
                    original_arguments: "{}".into()
                }
            )
            .await
            .unwrap(),
        DispatchFence::Unknown,
        "earlier read-only request cannot gain writes"
    );
    let p = ctx.meta.read_mcp_write_policy(child).await.unwrap();
    assert_eq!(p.write_eligibility, WriteEligibility::WriteEligible);
    let current = RequestPolicyContext {
        accepted_policy_ref: p.reference,
        accepted_write_eligibility: p.write_eligibility,
        ancestor_policy_refs: p.ancestor_policy_refs,
        ..frozen
    };
    assert_eq!(
        ctx.meta
            .validate_mcp_dispatch_fence(
                &current,
                &ExecutionRequest {
                    model_tool_name: "exit_plan_mode".into(),
                    original_arguments: "{}".into()
                }
            )
            .await
            .unwrap(),
        DispatchFence::Current
    );
    let mut forged = current.clone();
    forged.run_id = "other-run".into();
    assert_eq!(
        ctx.meta
            .validate_mcp_dispatch_fence(
                &forged,
                &ExecutionRequest {
                    model_tool_name: "exit_plan_mode".into(),
                    original_arguments: "{}".into()
                }
            )
            .await
            .unwrap(),
        DispatchFence::Stale
    );
    forged = current.clone();
    forged.ancestor_policy_refs.clear();
    assert_eq!(
        ctx.meta
            .validate_mcp_dispatch_fence(
                &forged,
                &ExecutionRequest {
                    model_tool_name: "exit_plan_mode".into(),
                    original_arguments: "{}".into()
                }
            )
            .await
            .unwrap(),
        DispatchFence::Stale
    );
    mcp_write_policy_restrict(ctx, parent, "parent-plan").await;
    assert_ne!(
        ctx.meta
            .validate_mcp_dispatch_fence(
                &current,
                &ExecutionRequest {
                    model_tool_name: "exit_plan_mode".into(),
                    original_arguments: "{}".into()
                }
            )
            .await
            .unwrap(),
        DispatchFence::Current
    );
    assert_eq!(
        ctx.meta
            .read_mcp_write_policy(child)
            .await
            .unwrap()
            .write_eligibility,
        WriteEligibility::ReadOnly
    );
    let legacy = ctx
        .meta
        .create_session(spec("test.invalid/legacy:latest"))
        .await
        .unwrap();
    mcp_write_policy_restrict(ctx, legacy, "legacy-plan").await;
    mcp_write_policy_event(ctx, legacy, "legacy-call", "run-a", "{}").await;
    assert!(ctx
        .meta
        .read_mcp_plan_review(legacy, "legacy-call")
        .await
        .is_err());
    let id = SessionId::new();
    mcp_write_policy_create(ctx, id, None, WriteEligibility::ReadOnly).await;
    mcp_write_policy_event(ctx, id, "plan", "run", "{}").await;
    let reviewed = ctx.meta.read_mcp_plan_review(id, "plan").await.unwrap();
    mcp_write_policy_event(ctx, id, "plan", "run", "{\"changed\":true}").await;
    assert!(ctx
        .meta
        .accept_mcp_plan_exit(&PlanAcceptance {
            review: reviewed,
            actor_id: "owner-a".into(),
            result_json: "{\"decision\":\"approve\"}".into()
        })
        .await
        .is_err());
}
conformance!(
    t_mcp_write_policy_projections_and_fences,
    super::mcp_write_policy_projections_and_fences
);

async fn mcp_write_policy_deferred_execution_identity(ctx: &Ctx) {
    use engram_core::types::mcp_policy::*;
    use serde_json::json;

    let deferred = json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids":["write-a"]});
    for (name, completion, followup, expected) in [
        (
            "ordinary",
            json!({"run_id":"run-a","ok":true}),
            None,
            DispatchFence::Stale,
        ),
        (
            "parked marker only",
            json!({"run_id":"run-a","ok":true}),
            Some(("harness_parked", json!({}))),
            DispatchFence::Stale,
        ),
        (
            "empty association",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids":[]}),
            None,
            DispatchFence::Stale,
        ),
        (
            "unrelated call",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids":["write-b"]}),
            None,
            DispatchFence::Stale,
        ),
        (
            "failed run",
            json!({"run_id":"run-a","ok":false,"deferred_tool_call_ids":["write-a"]}),
            None,
            DispatchFence::Stale,
        ),
        (
            "wrong run",
            json!({"run_id":"run-b","ok":true,"deferred_tool_call_ids":["write-a"]}),
            None,
            DispatchFence::Stale,
        ),
        (
            "duplicate call",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids":["write-a","write-a"]}),
            None,
            DispatchFence::Stale,
        ),
        (
            "empty call",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids":["write-a",""]}),
            None,
            DispatchFence::Stale,
        ),
        (
            "long call",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids":["write-a","x".repeat(257)]}),
            None,
            DispatchFence::Stale,
        ),
        (
            "nonstring call",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids":["write-a",1]}),
            None,
            DispatchFence::Stale,
        ),
        (
            "nonarray association",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids":"write-a"}),
            None,
            DispatchFence::Stale,
        ),
        (
            "too many calls",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids": std::iter::once("write-a".to_owned()).chain((0..128).map(|n| format!("call-{n}"))).collect::<Vec<_>>()}),
            None,
            DispatchFence::Stale,
        ),
        (
            "interrupted",
            deferred.clone(),
            Some(("run_interrupted", json!({"run_id":"run-a"}))),
            DispatchFence::Stale,
        ),
        (
            "new run",
            deferred.clone(),
            Some(("run_started", json!({"run_id":"run-b"}))),
            DispatchFence::Stale,
        ),
        (
            "submitted result",
            deferred.clone(),
            Some((
                "tool_result_submitted",
                json!({"tool_call_id":"write-a","result_json":"{}"}),
            )),
            DispatchFence::Stale,
        ),
        (
            "completed call",
            deferred.clone(),
            Some((
                "tool_call_completed",
                json!({"run_id":"run-a","tool_call_id":"write-a","ok":true}),
            )),
            DispatchFence::Stale,
        ),
        (
            "canceled call",
            deferred.clone(),
            Some((
                "tool_call_cancel_requested",
                json!({"run_id":"run-a","tool_call_id":"write-a","name":"mcp__fixture__write"}),
            )),
            DispatchFence::Stale,
        ),
        (
            "changed request",
            deferred.clone(),
            Some((
                "tool_call_requested",
                json!({"run_id":"run-a","tool_call_id":"write-a","name":"mcp__fixture__write","args_json":"{\"changed\":true}"}),
            )),
            DispatchFence::Stale,
        ),
        (
            "request after completion",
            deferred.clone(),
            None,
            DispatchFence::Stale,
        ),
        (
            "deferred before parked marker",
            deferred.clone(),
            None,
            DispatchFence::Current,
        ),
        (
            "maximum association",
            json!({"run_id":"run-a","ok":true,"deferred_tool_call_ids": std::iter::once("write-a".to_owned()).chain((0..127).map(|n| format!("call-{n}"))).collect::<Vec<_>>()}),
            None,
            DispatchFence::Current,
        ),
    ] {
        let id = SessionId::new();
        mcp_write_policy_create(ctx, id, None, WriteEligibility::WriteEligible).await;
        for status in [
            SessionState::Pending,
            SessionState::Created,
            SessionState::Active,
        ] {
            ctx.meta
                .transition_session(id, status, BindingDisposition::Retain)
                .await
                .unwrap();
        }
        ctx.meta
            .append_session_event(id, "run_started", json!({"run_id":"run-a"}))
            .await
            .unwrap();
        let call = json!({"run_id":"run-a","tool_call_id":"write-a","name":"mcp__fixture__write","args_json":"{}"});
        if name != "request after completion" {
            ctx.meta
                .append_session_event(id, "tool_call_requested", call.clone())
                .await
                .unwrap();
        }
        let policy = ctx.meta.read_mcp_write_policy(id).await.unwrap();
        let request = RequestPolicyContext {
            session_id: id,
            run_id: "run-a".into(),
            tool_call_id: "write-a".into(),
            accepted_policy_ref: policy.reference,
            accepted_write_eligibility: policy.write_eligibility,
            ancestor_policy_refs: policy.ancestor_policy_refs,
        };
        let execution = ExecutionRequest {
            model_tool_name: "mcp__fixture__write".into(),
            original_arguments: "{}".into(),
        };
        ctx.meta
            .append_session_event(id, "run_completed", completion)
            .await
            .unwrap();
        if name == "request after completion" {
            ctx.meta
                .append_session_event(id, "tool_call_requested", call)
                .await
                .unwrap();
        }
        if let Some((kind, payload)) = followup {
            ctx.meta
                .append_session_event(id, kind, payload)
                .await
                .unwrap();
        }
        assert_eq!(
            ctx.meta
                .validate_mcp_execution_identity(&request, &execution)
                .await
                .unwrap(),
            expected,
            "{name}"
        );
        assert_eq!(
            ctx.meta
                .validate_mcp_dispatch_fence(&request, &execution)
                .await
                .unwrap(),
            expected,
            "{name}"
        );
        if expected == DispatchFence::Current {
            let mut forged = request.clone();
            forged.run_id = "other-run".into();
            assert_eq!(
                ctx.meta
                    .validate_mcp_execution_identity(&forged, &execution)
                    .await
                    .unwrap(),
                DispatchFence::Stale
            );
            for changed in [
                ExecutionRequest {
                    model_tool_name: "mcp__fixture__other".into(),
                    ..execution.clone()
                },
                ExecutionRequest {
                    original_arguments: "{ }".into(),
                    ..execution.clone()
                },
            ] {
                assert_eq!(
                    ctx.meta
                        .validate_mcp_execution_identity(&request, &changed)
                        .await
                        .unwrap(),
                    DispatchFence::Stale
                );
            }
            ctx.meta.rewind_session_to_cursor(id, 0).await.unwrap();
            assert_eq!(
                ctx.meta
                    .validate_mcp_execution_identity(&request, &execution)
                    .await
                    .unwrap(),
                DispatchFence::Stale
            );
        }
    }
}
conformance!(
    t_mcp_write_policy_deferred_execution_identity,
    super::mcp_write_policy_deferred_execution_identity
);

async fn mcp_write_policy_restore_and_generic_results(ctx: &Ctx) {
    use engram_core::types::mcp_policy::*;
    let id = SessionId::new();
    mcp_write_policy_create(ctx, id, None, WriteEligibility::ReadOnly).await;
    mcp_write_policy_event(ctx, id, "automatic-plan", "run-a", "{}").await;
    let now = ctx.clock.now_utc();
    let row = engram_core::types::outbox::OutboxRow {
        prompt_id: engram_core::types::outbox::tool_result_outbox_id(id, "automatic-plan"),
        session_id: id,
        kind: engram_core::types::outbox::OutboxKind::ToolResult,
        payload: serde_json::json!({"tool_call_id":"automatic-plan","result_json":"{\"decision\":\"approve\"}"}),
        created_at: now,
        attempts: 0,
        not_before: now,
        delivered_at: None,
        acked_at: None,
    };
    ctx.meta.append_session_event_and_outbox(id,"tool_result_submitted",serde_json::json!({"tool_call_id":"automatic-plan","result_json":"{\"decision\":\"approve\"}"}),&row).await.unwrap();
    assert_eq!(
        ctx.meta
            .read_mcp_write_policy(id)
            .await
            .unwrap()
            .write_eligibility,
        WriteEligibility::ReadOnly
    );
    assert!(ctx
        .meta
        .read_mcp_plan_review(id, "automatic-plan")
        .await
        .is_err());
    mcp_write_policy_event(ctx, id, "restored-plan", "run-a", "{}").await;
    let review = ctx
        .meta
        .read_mcp_plan_review(id, "restored-plan")
        .await
        .unwrap();
    ctx.meta.rewind_session_to_cursor(id, -1).await.unwrap();
    assert!(ctx
        .meta
        .accept_mcp_plan_exit(&PlanAcceptance {
            review,
            actor_id: "owner-a".into(),
            result_json: "{\"decision\":\"approve\"}".into()
        })
        .await
        .is_err());
    assert_eq!(
        ctx.meta
            .read_mcp_write_policy(id)
            .await
            .unwrap()
            .write_eligibility,
        WriteEligibility::ReadOnly
    );
    mcp_write_policy_event(ctx, id, "current-plan", "run-b", "{}").await;
    let review = ctx
        .meta
        .read_mcp_plan_review(id, "current-plan")
        .await
        .unwrap();
    ctx.meta
        .accept_mcp_plan_exit(&PlanAcceptance {
            review,
            actor_id: "owner-a".into(),
            result_json: "{\"decision\":\"approve\"}".into(),
        })
        .await
        .unwrap();
    for status in [
        SessionState::Pending,
        SessionState::Created,
        SessionState::Active,
    ] {
        ctx.meta
            .transition_session(id, status, BindingDisposition::Retain)
            .await
            .unwrap();
    }
    ctx.meta
        .append_session_event(id, "run_started", serde_json::json!({"run_id":"run-b"}))
        .await
        .unwrap();
    mcp_write_policy_event(ctx, id, "write-b", "run-b", "{}").await;
    let p = ctx.meta.read_mcp_write_policy(id).await.unwrap();
    let frozen = RequestPolicyContext {
        session_id: id,
        run_id: "run-b".into(),
        tool_call_id: "write-b".into(),
        accepted_policy_ref: p.reference.clone(),
        accepted_write_eligibility: p.write_eligibility,
        ancestor_policy_refs: p.ancestor_policy_refs.clone(),
    };
    assert_eq!(
        ctx.meta
            .validate_mcp_dispatch_fence(
                &frozen,
                &ExecutionRequest {
                    model_tool_name: "exit_plan_mode".into(),
                    original_arguments: "{}".into()
                }
            )
            .await
            .unwrap(),
        DispatchFence::Current
    );
    ctx.meta
        .fenced_assign_sandbox(id, 0, Some(engram_core::SandboxId::new()), None)
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .validate_mcp_dispatch_fence(
                &frozen,
                &ExecutionRequest {
                    model_tool_name: "exit_plan_mode".into(),
                    original_arguments: "{}".into()
                }
            )
            .await
            .unwrap(),
        DispatchFence::Stale
    );
    let restored = ctx.meta.read_mcp_write_policy(id).await.unwrap();
    assert_eq!(
        restored.reference.policy_revision,
        p.reference.policy_revision
    );
    assert_eq!(restored.write_eligibility, WriteEligibility::WriteEligible);
    if let Some(db) = &ctx._pg {
        let reopened = engram_postgres::PostgresStore::connect(&db.url)
            .await
            .unwrap()
            .with_clock(ctx.clock.clone());
        assert_eq!(
            reopened.read_mcp_write_policy(id).await.unwrap(),
            restored,
            "new connection reads durable policy after restore"
        );
    }
}
conformance!(
    t_mcp_write_policy_restore_and_generic_results,
    super::mcp_write_policy_restore_and_generic_results
);

async fn mcp_write_policy_restriction_race(ctx: &Ctx) {
    use engram_core::types::mcp_policy::*;
    let id = SessionId::new();
    mcp_write_policy_create(ctx, id, None, WriteEligibility::WriteEligible).await;
    for status in [
        SessionState::Pending,
        SessionState::Created,
        SessionState::Active,
    ] {
        ctx.meta
            .transition_session(id, status, BindingDisposition::Retain)
            .await
            .unwrap();
    }
    ctx.meta
        .append_session_event(id, "run_started", serde_json::json!({"run_id":"run-a"}))
        .await
        .unwrap();
    mcp_write_policy_event(ctx, id, "call-a", "run-a", "{}").await;
    let p = ctx.meta.read_mcp_write_policy(id).await.unwrap();
    let frozen = RequestPolicyContext {
        session_id: id,
        run_id: "run-a".into(),
        tool_call_id: "call-a".into(),
        accepted_policy_ref: p.reference,
        accepted_write_eligibility: p.write_eligibility,
        ancestor_policy_refs: p.ancestor_policy_refs,
    };
    let expected = ExecutionRequest {
        model_tool_name: "exit_plan_mode".into(),
        original_arguments: "{}".into(),
    };
    let (fence, ()) = tokio::join!(
        ctx.meta.validate_mcp_dispatch_fence(&frozen, &expected),
        mcp_write_policy_restrict(ctx, id, "race-plan")
    );
    assert!(
        matches!(
            fence.unwrap(),
            DispatchFence::Current | DispatchFence::Unknown
        ),
        "the lock defines which operation is admitted first"
    );
    assert_ne!(
        ctx.meta
            .validate_mcp_dispatch_fence(
                &frozen,
                &ExecutionRequest {
                    model_tool_name: "exit_plan_mode".into(),
                    original_arguments: "{}".into()
                }
            )
            .await
            .unwrap(),
        DispatchFence::Current,
        "a committed restriction blocks every later fence"
    );
}
conformance!(
    t_mcp_write_policy_restriction_race,
    super::mcp_write_policy_restriction_race
);

async fn mcp_write_policy_history_bound(ctx: &Ctx) {
    use engram_core::types::mcp_policy::WriteEligibility;
    let id = SessionId::new();
    mcp_write_policy_create(ctx, id, None, WriteEligibility::ReadOnly).await;
    ctx.meta
        .append_session_event(id, "run_started", serde_json::json!({"run_id":"run-bound"}))
        .await
        .unwrap();
    let request = serde_json::json!({"run_id":"run-bound","tool_call_id":"bounded-plan","name":"exit_plan_mode","args_json":"{}"});
    let events: Vec<_> = (0..1023)
        .map(|_| ("tool_call_requested".to_string(), request.clone()))
        .collect();
    let now = ctx.clock.now_utc();
    ctx.meta
        .append_events_with_outbox_idempotent(
            id,
            &events,
            &engram_core::types::outbox::OutboxRow {
                prompt_id: "bounded-request-input".into(),
                session_id: id,
                kind: engram_core::types::outbox::OutboxKind::Prompt,
                payload: serde_json::json!({"text":"test history"}),
                created_at: now,
                attempts: 0,
                not_before: now,
                delivered_at: None,
                acked_at: None,
            },
        )
        .await
        .unwrap();
    assert!(ctx
        .meta
        .read_mcp_plan_review(id, "bounded-plan")
        .await
        .is_ok());
    ctx.meta
        .append_session_event(id, "tool_call_requested", request)
        .await
        .unwrap();
    assert!(ctx
        .meta
        .read_mcp_plan_review(id, "bounded-plan")
        .await
        .is_err());
}
conformance!(
    t_mcp_write_policy_history_bound,
    super::mcp_write_policy_history_bound
);

async fn mcp_write_policy_parent_lifecycle(ctx: &Ctx) {
    use engram_core::types::mcp_policy::WriteEligibility;
    let parent = SessionId::new();
    let child = SessionId::new();
    mcp_write_policy_create(ctx, parent, None, WriteEligibility::WriteEligible).await;
    mcp_write_policy_create(ctx, child, Some(parent), WriteEligibility::WriteEligible).await;
    ctx.meta
        .transition_session(parent, SessionState::Pending, BindingDisposition::Retain)
        .await
        .unwrap();
    assert!(
        matches!(
            ctx.meta.delete_pending_session(parent).await,
            Err(engram_core::MetaError::Db(_))
        ),
        "immutable parent FK must preserve ancestry"
    );
    assert_eq!(
        ctx.meta
            .read_mcp_write_policy(child)
            .await
            .unwrap()
            .write_eligibility,
        WriteEligibility::WriteEligible
    );
    ctx.meta
        .transition_session(parent, SessionState::Failed, BindingDisposition::Retain)
        .await
        .unwrap();
    let policy = ctx.meta.read_mcp_write_policy(child).await.unwrap();
    assert_eq!(policy.write_eligibility, WriteEligibility::Unknown);
    assert!(!policy.current);
    assert_eq!(policy.ancestor_policy_refs.len(), 1);
}
conformance!(
    t_mcp_write_policy_parent_lifecycle,
    super::mcp_write_policy_parent_lifecycle
);

async fn mcp_read_execution_identity(ctx: &Ctx) {
    use engram_core::types::mcp_policy::*;
    for eligibility in [
        WriteEligibility::Unknown,
        WriteEligibility::ReadOnly,
        WriteEligibility::WriteEligible,
    ] {
        let parent = SessionId::new();
        let id = SessionId::new();
        mcp_write_policy_create(ctx, parent, None, eligibility).await;
        mcp_write_policy_create(ctx, id, Some(parent), eligibility).await;
        for status in [
            SessionState::Pending,
            SessionState::Created,
            SessionState::Active,
        ] {
            ctx.meta
                .transition_session(id, status, BindingDisposition::Retain)
                .await
                .unwrap();
        }
        ctx.meta
            .append_session_event(id, "run_started", serde_json::json!({"run_id":"run-a"}))
            .await
            .unwrap();
        mcp_write_policy_event(ctx, id, "call-a", "run-a", "{ \"value\": 1 }").await;
        let p = ctx.meta.read_mcp_write_policy(id).await.unwrap();
        let frozen = RequestPolicyContext {
            session_id: id,
            run_id: "run-a".into(),
            tool_call_id: "call-a".into(),
            accepted_policy_ref: p.reference,
            accepted_write_eligibility: p.write_eligibility,
            ancestor_policy_refs: p.ancestor_policy_refs,
        };
        let expected = ExecutionRequest {
            model_tool_name: "exit_plan_mode".into(),
            original_arguments: "{ \"value\": 1 }".into(),
        };
        assert_eq!(
            ctx.meta
                .validate_mcp_execution_identity(&frozen, &expected)
                .await
                .unwrap(),
            DispatchFence::Current
        );
        let mut changed = expected.clone();
        changed.original_arguments = "{\"value\":1}".into();
        assert_eq!(
            ctx.meta
                .validate_mcp_execution_identity(&frozen, &changed)
                .await
                .unwrap(),
            DispatchFence::Stale
        );
        changed = expected.clone();
        changed.model_tool_name = "different".into();
        assert_eq!(
            ctx.meta
                .validate_mcp_execution_identity(&frozen, &changed)
                .await
                .unwrap(),
            DispatchFence::Stale
        );
        let mut stale = frozen.clone();
        stale.ancestor_policy_refs.clear();
        assert_eq!(
            ctx.meta
                .validate_mcp_execution_identity(&stale, &expected)
                .await
                .unwrap(),
            DispatchFence::Stale
        );
        ctx.meta
            .append_session_event(id, "run_interrupted", serde_json::json!({"run_id":"run-a"}))
            .await
            .unwrap();
        assert_eq!(
            ctx.meta
                .validate_mcp_execution_identity(&frozen, &expected)
                .await
                .unwrap(),
            DispatchFence::Stale
        );
    }
}
conformance!(
    t_mcp_read_execution_identity,
    super::mcp_read_execution_identity
);

async fn managed_deny_retention(ctx: &Ctx) {
    use engram_core::types::managed_deny::*;
    let meta = &ctx.meta;
    let sid = meta
        .create_session(spec("test.invalid/managed:latest"))
        .await
        .unwrap();
    let hid = HostId::new();
    meta.upsert_host(host_record(hid, "managed-host", ctx.clock.now_utc()))
        .await
        .unwrap();
    meta.assign_session_host(sid, Some(hid)).await.unwrap();
    let sandbox = engram_core::SandboxId::new();
    let epoch = meta.transition_session_created(sid, sandbox).await.unwrap();
    let target = ManagedPolicyTarget {
        session_id: sid,
        sandbox_id: sandbox,
        host_id: hid,
        binding_epoch: epoch,
    };
    assert_eq!(meta.managed_policy_target(sid).await.unwrap(), target);
    let one = ManagedDenyPolicy::new(1, ["a.example".into()]).unwrap();
    meta.retain_managed_deny(&target, &one).await.unwrap();
    meta.retain_managed_deny(&target, &one).await.unwrap();
    assert!(meta
        .bind_session_integration_policy(sid, "{}")
        .await
        .is_err());
    let smaller = ManagedDenyPolicy::new(2, ["b.example".into()]).unwrap();
    assert!(meta.retain_managed_deny(&target, &smaller).await.is_err());
    let union = ManagedDenyPolicy::new(2, ["a.example".into(), "b.example".into()]).unwrap();
    meta.retain_managed_deny(&target, &union).await.unwrap();
    assert!(meta.retain_managed_deny(&target, &one).await.is_err());
    let mut stale = target.clone();
    stale.binding_epoch += 1;
    assert!(meta.retain_managed_deny(&stale, &union).await.is_err());
    let stored: engram_core::types::integration::IntegrationPolicy = serde_json::from_str(
        &meta
            .get_session_integration_policy(sid)
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(stored.managed_deny, Some(union.clone()));
    assert_eq!(
        meta.managed_policy_target(sid).await.unwrap(),
        target,
        "deny updates must not change physical epoch"
    );
    meta.transition_session(sid, SessionState::Failed, BindingDisposition::Detach)
        .await
        .unwrap();
    assert!(meta.managed_policy_target(sid).await.is_err());
    assert!(meta.retain_managed_deny(&target, &union).await.is_err());
}
conformance!(t_managed_deny_retention, super::managed_deny_retention);

use engram_testkit::operator::managed_creation_ws;

async fn managed_creation_exact_retry_and_held_queue(ctx: &Ctx) {
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    use engram_core::traits::CreateDisposition;
    assert!(!ctx.meta.has_live_managed_creations().await.unwrap());
    let ws = managed_creation_ws(SessionId::new());
    let frozen = ws.managed_creation.clone().unwrap();
    let host = HostId::new();
    ctx.meta
        .upsert_host(host_record(host, "managed-host", ctx.clock.now_utc()))
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .reserve_and_persist_create(ws.clone(), &[host], 0)
            .await
            .unwrap(),
        CreateDisposition::Queued
    );
    assert_eq!(
        ctx.meta
            .read_managed_creation(&frozen.identity)
            .await
            .unwrap(),
        frozen
    );
    assert_eq!(
        ctx.meta.get_session(ws.session_id).await.unwrap().status,
        SessionState::Queued
    );
    assert_eq!(
        ctx.meta.get_session_workload(ws.session_id).await.unwrap(),
        (Some(ws.runtime_spec.clone()), Some("claude".into()))
    );
    assert!(ctx.meta.has_live_managed_creations().await.unwrap());
    assert!(ctx
        .meta
        .list_queued_sessions_fifo()
        .await
        .unwrap()
        .iter()
        .all(|r| r.session.id != ws.session_id));
    assert_eq!(
        ctx.meta
            .place_queued_session(ws.session_id, 512, 1, &[host], 0)
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        ctx.meta
            .reserve_and_persist_create(ws.clone(), &[host], 0)
            .await
            .unwrap(),
        CreateDisposition::Queued
    );
    let (a, b) = tokio::join!(
        ctx.meta.reserve_and_persist_create(ws.clone(), &[], 0),
        ctx.meta.reserve_and_persist_create(ws.clone(), &[], 0)
    );
    assert_eq!(a.unwrap(), CreateDisposition::Queued);
    assert_eq!(b.unwrap(), CreateDisposition::Queued);
    assert_eq!(
        ctx.meta
            .read_mcp_write_policy(ws.session_id)
            .await
            .unwrap()
            .write_eligibility
            .as_str(),
        "read_only"
    );
    if let Some(db) = &ctx._pg {
        // A fresh store and connection pool recover the same exact bytes.
        let reopened = engram_postgres::PostgresStore::connect(&db.url)
            .await
            .unwrap();
        assert_eq!(
            reopened
                .read_managed_creation(&frozen.identity)
                .await
                .unwrap(),
            frozen
        );
        let pool = sqlx::PgPool::connect(&db.url).await.unwrap();
        assert!(sqlx::query(
            "UPDATE session_managed_creations SET native_bytes=$2 WHERE session_id=$1"
        )
        .bind(ws.session_id.as_uuid())
        .bind(b"[]".as_slice())
        .execute(&pool)
        .await
        .is_err());
        assert_eq!(
            reopened
                .read_managed_creation(&frozen.identity)
                .await
                .unwrap(),
            frozen
        );
        pool.close().await;
    }
    ctx.meta
        .transition_session(
            ws.session_id,
            SessionState::Failed,
            BindingDisposition::RequireUnbound,
        )
        .await
        .unwrap();
    assert!(!ctx.meta.has_live_managed_creations().await.unwrap());
}
conformance!(
    t_managed_creation_exact_retry_and_held_queue,
    super::managed_creation_exact_retry_and_held_queue
);

async fn managed_creation_rejects_changes_and_rolls_back(ctx: &Ctx) {
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    use engram_core::types::managed_create::digest;
    let ws = managed_creation_ws(SessionId::new());
    let original = ws.managed_creation.clone().unwrap();
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    for change in 0..8 {
        let mut bad = ws.clone();
        let authority = bad.managed_creation.as_mut().unwrap();
        match change {
            0 => {
                authority.native.bytes = b"[]".to_vec();
                authority.native.digest = digest(b"[]");
            }
            1 => authority.native.version = 2,
            2 => authority.native.digest = digest(b"other"),
            3 => authority.identity.input_digest = digest(b"other"),
            4 => authority.identity.task_id = "other-task".into(),
            5 => {
                authority.identity.policy.actor_id = "other-owner".into();
                bad.mcp_policy = Some(authority.identity.policy.clone());
            }
            6 => {
                authority.identity.policy.input_id = "other-input".into();
                bad.mcp_policy = Some(authority.identity.policy.clone());
            }
            _ => {
                let id = SessionId::new();
                bad.session_id = id;
                authority.identity.session_id = id;
            }
        }
        assert!(
            ctx.meta
                .reserve_and_persist_create(bad.clone(), &[], 0)
                .await
                .is_err(),
            "change {change}"
        );
        if bad.session_id != ws.session_id {
            assert!(ctx.meta.get_session(bad.session_id).await.is_err());
        }
    }
    // A new reservation cannot write another session's sealed header values.
    let mut other = managed_creation_ws(SessionId::new());
    other.sealed_credential_values = Some(engram_core::types::SessionSecrets {
        session_id: ws.session_id,
        wrapped_dek: vec![1; 4],
        nonce: vec![2; 12],
        ciphertext: vec![3; 9],
        key_id: "test-key".into(),
        created_at: ctx.clock.now_utc(),
    });
    let other_id = other.session_id;
    assert!(matches!(
        ctx.meta.reserve_and_persist_create(other, &[], 0).await,
        Err(MetaError::Conflict(_))
    ));
    assert!(matches!(
        ctx.meta.get_session(other_id).await,
        Err(MetaError::NotFound)
    ));
    assert!(ctx
        .meta
        .get_session_credential_values(ws.session_id)
        .await
        .unwrap()
        .is_none());

    let mut wrong = original.identity.clone();
    wrong.task_id = "other-task".into();
    assert!(ctx.meta.read_managed_creation(&wrong).await.is_err());
    wrong = original.identity.clone();
    wrong.session_id = SessionId::new();
    assert!(ctx.meta.read_managed_creation(&wrong).await.is_err());
    let legacy = ctx
        .meta
        .create_session(spec("test.invalid/legacy:latest"))
        .await
        .unwrap();
    wrong.session_id = legacy;
    assert!(ctx.meta.read_managed_creation(&wrong).await.is_err());
    let adopt = managed_creation_ws(legacy);
    let adopt_identity = adopt.managed_creation.as_ref().unwrap().identity.clone();
    assert!(ctx
        .meta
        .reserve_and_persist_create(adopt, &[], 0)
        .await
        .is_err());
    assert!(ctx
        .meta
        .read_managed_creation(&adopt_identity)
        .await
        .is_err());
    let mut bad = managed_creation_ws(SessionId::new());
    let id = bad.session_id;
    bad.mcp_policy.as_mut().unwrap().parent_session_id = Some(SessionId::new());
    bad.managed_creation.as_mut().unwrap().identity.policy = bad.mcp_policy.clone().unwrap();
    assert!(ctx
        .meta
        .reserve_and_persist_create(bad.clone(), &[], 0)
        .await
        .is_err());
    assert!(ctx.meta.get_session(id).await.is_err());
    assert!(ctx
        .meta
        .read_managed_creation(&bad.managed_creation.as_ref().unwrap().identity)
        .await
        .is_err());
    bad.mcp_policy.as_mut().unwrap().parent_session_id = None;
    bad.managed_creation.as_mut().unwrap().identity.policy = bad.mcp_policy.clone().unwrap();
    ctx.meta
        .reserve_and_persist_create(bad, &[], 0)
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .read_managed_creation(&original.identity)
            .await
            .unwrap(),
        original
    );
}
conformance!(
    t_managed_creation_rejects_changes_and_rolls_back,
    super::managed_creation_rejects_changes_and_rolls_back
);

async fn managed_creation_race_parent_and_late_rollback(ctx: &Ctx) {
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    use engram_core::types::{managed_create::digest, mcp_policy::WriteEligibility, oauth::*};
    let parent = SessionId::new();
    mcp_write_policy_create(ctx, parent, None, WriteEligibility::ReadOnly).await;
    let mut ws = managed_creation_ws(SessionId::new());
    ws.mcp_policy.as_mut().unwrap().parent_session_id = Some(parent);
    ws.mcp_policy.as_mut().unwrap().eligibility = WriteEligibility::WriteEligible;
    ws.managed_creation.as_mut().unwrap().identity.policy = ws.mcp_policy.clone().unwrap();
    let mut other = ws.clone();
    other
        .managed_creation
        .as_mut()
        .unwrap()
        .identity
        .input_digest = digest(b"different original input");
    let (a, b) = tokio::join!(
        ctx.meta.reserve_and_persist_create(ws.clone(), &[], 0),
        ctx.meta.reserve_and_persist_create(other.clone(), &[], 0)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let winner = if a.is_ok() { ws.clone() } else { other };
    let identity = winner.managed_creation.as_ref().unwrap().identity.clone();
    assert_eq!(
        ctx.meta.read_managed_creation(&identity).await.unwrap(),
        winner.managed_creation.unwrap()
    );
    assert_eq!(
        ctx.meta
            .read_mcp_write_policy(ws.session_id)
            .await
            .unwrap()
            .write_eligibility,
        WriteEligibility::ReadOnly
    );
    let mut bad_parent = identity;
    bad_parent.policy.parent_session_id = None;
    assert!(ctx.meta.read_managed_creation(&bad_parent).await.is_err());

    // Missing OAuth credential fails after session/native/runtime writes in PG.
    // The simulator checks the same condition before its atomic in-memory write.
    let mut failed = managed_creation_ws(SessionId::new());
    failed.oauth_binding = Some(SessionOAuthBinding {
        session_id: failed.session_id,
        key: OAuthCredentialKey {
            subject_kind: OAuthSubjectKind::User,
            subject_id: "missing-user".into(),
            provider: "missing-provider".into(),
        },
    });
    let frozen = failed.managed_creation.clone().unwrap();
    assert!(ctx
        .meta
        .reserve_and_persist_create(failed.clone(), &[], 0)
        .await
        .is_err());
    assert!(ctx.meta.get_session(failed.session_id).await.is_err());
    assert!(ctx
        .meta
        .read_managed_creation(&frozen.identity)
        .await
        .is_err());
    assert!(ctx
        .meta
        .get_session_runtime_spec(failed.session_id)
        .await
        .unwrap()
        .is_none());
    failed.oauth_binding = None;
    ctx.meta
        .reserve_and_persist_create(failed, &[], 0)
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .read_managed_creation(&frozen.identity)
            .await
            .unwrap(),
        frozen
    );
}
conformance!(
    t_managed_creation_race_parent_and_late_rollback,
    super::managed_creation_race_parent_and_late_rollback
);

async fn managed_creation_denies_stale_session(ctx: &Ctx) {
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    let ws = managed_creation_ws(SessionId::new());
    let identity = ws.managed_creation.as_ref().unwrap().identity.clone();
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    ctx.meta
        .transition_session(
            ws.session_id,
            SessionState::Failed,
            BindingDisposition::Detach,
        )
        .await
        .unwrap();
    assert!(ctx.meta.read_managed_creation(&identity).await.is_err());
    assert!(ctx
        .meta
        .reserve_and_persist_create(ws, &[], 0)
        .await
        .is_err());
}
conformance!(
    t_managed_creation_denies_stale_session,
    super::managed_creation_denies_stale_session
);

async fn managed_creation_held_retry_denies_requeued_epoch(ctx: &Ctx) {
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    let ws = managed_creation_ws(SessionId::new());
    let frozen = ws.managed_creation.clone().unwrap();
    let id = ws.session_id;
    assert!(matches!(
        ctx.meta.read_held_managed_creation(&frozen.identity).await,
        Err(MetaError::NotFound)
    ));
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .read_held_managed_creation(&frozen.identity)
            .await
            .unwrap(),
        frozen
    );
    let mut wrong = frozen.identity.clone();
    wrong.task_id = "another-task".into();
    assert!(matches!(
        ctx.meta.read_held_managed_creation(&wrong).await,
        Err(MetaError::Conflict(_))
    ));
    ctx.meta
        .transition_session(
            id,
            SessionState::Pending,
            BindingDisposition::RequireUnbound,
        )
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .transition_session_created(id, engram_core::SandboxId::new())
            .await
            .unwrap(),
        1
    );
    ctx.meta
        .transition_session(id, SessionState::Idle, BindingDisposition::Detach)
        .await
        .unwrap();
    ctx.meta
        .transition_session(id, SessionState::Queued, BindingDisposition::RequireUnbound)
        .await
        .unwrap();
    let session = ctx.meta.get_session(id).await.unwrap();
    assert_eq!(session.status, SessionState::Queued);
    assert!(session.host_id.is_none() && session.sandbox_id.is_none());
    assert_eq!(
        ctx.meta
            .read_managed_creation(&frozen.identity)
            .await
            .unwrap(),
        frozen
    );
    assert!(matches!(
        ctx.meta.read_held_managed_creation(&frozen.identity).await,
        Err(MetaError::Conflict(_))
    ));
    assert!(matches!(
        ctx.meta.reserve_and_persist_create(ws, &[], 0).await,
        Err(MetaError::Conflict(_))
    ));
}
conformance!(
    t_managed_creation_held_retry_denies_requeued_epoch,
    super::managed_creation_held_retry_denies_requeued_epoch
);

fn managed_boot_request(
    ws: &engram_core::traits::SessionCreateWriteSet,
    host: HostId,
) -> engram_core::types::managed_boot::ManagedBootPrepare {
    use engram_core::types::{managed_boot::*, managed_cold::*, managed_deny::*, sandbox::*};
    let creation = ws.managed_creation.as_ref().unwrap();
    let sandbox_id = engram_core::SandboxId::new();
    let disk = engram_core::types::manifest::ManifestRef::new();
    let drives: Vec<_> = (0..3)
        .map(|i| AuxRoDrive {
            drive_id: AuxRoDrive::slot_drive_id(i),
            guest_mount: AuxRoDrive::slot_guest_mount(i),
            fs_type: "squashfs".into(),
            sha256: Some("a".repeat(64)),
        })
        .collect();
    let spec = SandboxSpec {
        image: ws.spec.image.clone(),
        rootfs_source: Some("disk.ext4".into()),
        image_uri: None,
        rootfs_manifest: Some(disk),
        cpu: CpuLimit { vcpus: 1 },
        memory: MemoryLimit { max_mib: 512 },
        disk: DiskLimit { max_gib: 1 },
        ttl: None,
        env: Default::default(),
        workdir: None,
        network: Default::default(),
        aux_ro_drives: drives.clone(),
        swap_mib: None,
        swap_source: None,
        swap_manifest: None,
    };
    ManagedBootPrepare {
        capture_authority: None,
        bootstrap_policy: ManagedDenyPolicy::new(1, ["tools.example".into()]).unwrap(),
        key: ManagedBootKey {
            creation: creation.identity.clone(),
            context: ManagedPolicyContext {
                target: ManagedPolicyTarget {
                    session_id: ws.session_id,
                    host_id: host,
                    sandbox_id,
                    binding_epoch: 1,
                },
                operator_generation: 1,
                operator_identity: engram_testkit::operator::candidate().identity().unwrap(),
                binding_hash: None,
            },
            boot_attempt: format!("boot-{}", ws.session_id),
            native_digest: creation.native.digest.clone(),
        },
        cold: ManagedColdPrepare {
            version: 1,
            session_id: ws.session_id,
            sandbox_id,
            boot_attempt: format!("boot-{}", ws.session_id),
            image: spec.image.clone(),
            disk: ManagedColdDisk {
                manifest: disk,
                sha256: "b".repeat(64),
                size_bytes: 4096,
                source: ManagedColdSource::FreshImage {
                    base_manifest: engram_core::types::manifest::ManifestRef::new(),
                },
            },
            kernel_sha256: "c".repeat(64),
            aux_ro_drives: drives,
        },
        sandbox_spec_json: serde_json::to_string(&spec).unwrap(),
    }
}
async fn managed_boot_claim_is_atomic_and_exact(ctx: &Ctx) {
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    use engram_core::types::managed_boot::*;
    let ws = managed_creation_ws(SessionId::new());
    let host = HostId::new();
    ctx.meta
        .upsert_host(host_record(host, "managed-host", ctx.clock.now_utc()))
        .await
        .unwrap();
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    assert_eq!(
        ctx.meta.managed_boot_open(ws.session_id).await.unwrap(),
        Some(false)
    );
    let request = managed_boot_request(&ws, host);
    managed_operator_gate_fixture(ctx, &request.key, false).await;
    assert!(ctx.meta.claim_managed_boot(request.clone()).await.is_err());
    managed_operator_gate_fixture(ctx, &request.key, true).await;
    for field in ["image", "cpu", "memory"] {
        let mut invalid = request.clone();
        let mut spec = invalid.spec().unwrap();
        match field {
            "image" => {
                spec.image = "test.invalid/another:latest".into();
                invalid.cold.image = spec.image.clone();
            }
            "cpu" => spec.cpu.vcpus = u32::try_from(ws.cpu_budget_vcpus).unwrap() + 1,
            _ => spec.memory.max_mib = u32::try_from(ws.mem_budget_mib).unwrap() + 1,
        }
        invalid.sandbox_spec_json = serde_json::to_string(&spec).unwrap();
        assert!(ctx.meta.claim_managed_boot(invalid).await.is_err());
        assert!(ctx
            .meta
            .get_managed_boot(&request.key.creation)
            .await
            .unwrap()
            .is_none());
    }
    let (a, b) = tokio::join!(
        ctx.meta.claim_managed_boot(request.clone()),
        ctx.meta.claim_managed_boot(request.clone())
    );
    assert_eq!(a.unwrap().revision, 1);
    assert_eq!(b.unwrap().revision, 1);
    let row = ctx.meta.read_managed_boot(&request.key).await.unwrap();
    assert_eq!(row.phase, ManagedBootPhase::Claimed);
    assert_eq!(
        ctx.meta.managed_policy_target(ws.session_id).await.unwrap(),
        request.key.context.target
    );
    assert!(ctx
        .meta
        .read_held_managed_creation(&request.key.creation)
        .await
        .is_err());
    assert_eq!(
        ctx.meta.list_managed_boots(None, 10).await.unwrap(),
        vec![request.key.clone()]
    );
    for n in 0..8 {
        let mut wrong = request.clone();
        match n {
            0 => wrong.key.boot_attempt.push('x'),
            1 => wrong.key.context.target.binding_epoch += 1,
            2 => wrong.key.context.operator_generation += 1,
            3 => wrong.key.native_digest = engram_core::types::managed_create::digest(b"wrong"),
            4 => wrong.key.creation.task_id.push('x'),
            5 => wrong.key.context.target.host_id = HostId::new(),
            6 => wrong.key.context.target.sandbox_id = engram_core::SandboxId::new(),
            _ => wrong.key.creation.policy.parent_session_id = Some(SessionId::new()),
        }
        assert!(ctx.meta.claim_managed_boot(wrong.clone()).await.is_err());
        assert!(ctx.meta.read_managed_boot(&wrong.key).await.is_err());
    }
    assert_eq!(
        ctx.meta
            .read_managed_boot(&request.key)
            .await
            .unwrap()
            .revision,
        1
    );
}
conformance!(
    t_managed_boot_claim_is_atomic_and_exact,
    super::managed_boot_claim_is_atomic_and_exact
);

// Fixture only: this exercises the real transactional predicate, not the
// authenticated publisher or public admission (which remain closed).
async fn managed_operator_gate_fixture(
    ctx: &Ctx,
    key: &engram_core::types::managed_boot::ManagedBootKey,
    open: bool,
) {
    if let Some(sim) = &ctx.sim {
        sim.with_db_mut(|db| {
            db.managed_operator_gate = Some((
                key.context.operator_generation,
                key.context.operator_identity.clone(),
                open,
            ))
        });
    } else {
        sqlx::query("UPDATE managed_operator_generation_gate SET published_generation=$1,published_identity=$2,admission_open=$3 WHERE singleton")
            .bind(key.context.operator_generation as i64).bind(&key.context.operator_identity).bind(open)
            .execute(ctx._pg.as_ref().unwrap().store.pool()).await.unwrap();
    }
}

async fn managed_boot_prepared_fixture(
    ctx: &Ctx,
) -> (
    engram_core::traits::SessionCreateWriteSet,
    engram_core::types::managed_boot::ManagedBootRecord,
) {
    use engram_core::types::{managed_boot::*, managed_create::digest};
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    let ws = managed_creation_ws(SessionId::new());
    let host = HostId::new();
    ctx.meta
        .upsert_host(host_record(host, "managed-host", ctx.clock.now_utc()))
        .await
        .unwrap();
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    let request = managed_boot_request(&ws, host);
    managed_operator_gate_fixture(ctx, &request.key, true).await;
    let row = ctx.meta.claim_managed_boot(request.clone()).await.unwrap();
    let prepared = ManagedBootPreparedReceipt {
        request,
        host_incarnation: "host-incarnation".into(),
        network_identity: digest(b"network"),
        guest_ip: "192.0.2.2".parse().unwrap(),
        receipt_id: digest(b"prepared"),
    };
    let row = ctx
        .meta
        .advance_managed_boot(
            &row.request.key,
            row.revision,
            ManagedBootAdvance::Prepared(Box::new(prepared)),
        )
        .await
        .unwrap();
    (ws, row)
}
async fn managed_boot_target_read_is_exact(ctx: &Ctx) {
    use engram_core::types::managed_deny::ManagedPolicyTarget;
    let (_ws, row) = managed_boot_prepared_fixture(ctx).await;
    let target = row.request.key.context.target.clone();
    let read = ctx
        .meta
        .read_managed_boot_for_target(&target)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&read).unwrap(),
        serde_json::to_value(&row).unwrap()
    );
    for field in ["session", "host", "sandbox", "epoch"] {
        let mut changed = target.clone();
        match field {
            "session" => changed.session_id = SessionId::new(),
            "host" => changed.host_id = HostId::new(),
            "sandbox" => changed.sandbox_id = engram_core::SandboxId::new(),
            "epoch" => changed.binding_epoch += 1,
            _ => unreachable!(),
        }
        assert!(
            ctx.meta
                .read_managed_boot_for_target(&changed)
                .await
                .is_err(),
            "accepted changed {field}"
        );
    }
    // A physical target from an ordinary session supplies no managed boot authority.
    let ordinary = ctx
        .meta
        .create_session(spec("test.invalid/ordinary:latest"))
        .await
        .unwrap();
    ctx.meta
        .assign_session_host(ordinary, Some(target.host_id))
        .await
        .unwrap();
    let sandbox = engram_core::SandboxId::new();
    let epoch = ctx
        .meta
        .transition_session_created(ordinary, sandbox)
        .await
        .unwrap();
    assert!(ctx
        .meta
        .read_managed_boot_for_target(&ManagedPolicyTarget {
            session_id: ordinary,
            host_id: target.host_id,
            sandbox_id: sandbox,
            binding_epoch: epoch,
        })
        .await
        .is_err());
    ctx.meta
        .advance_managed_boot(
            &row.request.key,
            row.revision,
            engram_core::types::managed_boot::ManagedBootAdvance::Interrupt,
        )
        .await
        .unwrap();
    // Interruption remains readable as state, never permission to apply or start.
    assert_eq!(
        ctx.meta
            .read_managed_boot_for_target(&target)
            .await
            .unwrap()
            .phase,
        engram_core::types::managed_boot::ManagedBootPhase::Interrupted
    );
}
conformance!(
    t_managed_boot_target_read_is_exact,
    super::managed_boot_target_read_is_exact
);

async fn managed_boot_target_read_finalized_and_stale(ctx: &Ctx) {
    let row = managed_boot_finalized_fixture(ctx).await;
    let target = row.request.key.context.target.clone();
    assert_eq!(
        ctx.meta
            .read_managed_boot_for_target(&target)
            .await
            .unwrap()
            .phase,
        engram_core::types::managed_boot::ManagedBootPhase::Finalized
    );
    // A later physical placement makes the retained old receipt unusable.
    let sandbox = engram_core::SandboxId::new();
    if let Some(sim) = &ctx.sim {
        sim.with_db_mut(|db| {
            db.sessions
                .get_mut(&target.session_id)
                .unwrap()
                .session
                .sandbox_id = Some(sandbox);
        });
    } else {
        sqlx::query("UPDATE sessions SET sandbox_id=$2 WHERE id=$1")
            .bind(target.session_id.as_uuid())
            .bind(sandbox.as_uuid())
            .execute(ctx._pg.as_ref().unwrap().store.pool())
            .await
            .unwrap();
    }
    assert!(ctx
        .meta
        .read_managed_boot_for_target(&target)
        .await
        .is_err());
}
conformance!(
    t_managed_boot_target_read_finalized_and_stale,
    super::managed_boot_target_read_finalized_and_stale
);

async fn managed_boot_finalized_fixture(
    ctx: &Ctx,
) -> engram_core::types::managed_boot::ManagedBootRecord {
    use engram_core::types::{managed_boot::*, managed_create::digest, managed_deny::*};
    let (ws, row) = managed_boot_prepared_fixture(ctx).await;
    let prepared = row.prepared.clone().unwrap();
    let mut context = row.request.key.context.clone();
    context.binding_hash = Some(digest(b"binding"));
    let policy = ManagedAppliedState::new(
        context.clone(),
        row.request.bootstrap_policy.clone(),
        prepared.host_incarnation.clone(),
        "proxy-incarnation".into(),
        Some(ManagedNetworkProof {
            target: context.target,
            guest_ip: "192.0.2.2".parse().unwrap(),
            network_identity: prepared.network_identity.clone(),
        }),
    )
    .unwrap();
    let bytes = ws.managed_creation.unwrap().native.bytes;
    let f = ManagedBootFinalization {
        prepared,
        policy,
        native_version: 1,
        combined_manifest_digest: digest(&bytes),
        combined_manifest: bytes,
        agent_digest: digest(b"sealed fixture agent"),
    };
    let sealed_agent = ManagedBootSealedAgent {
        wrapped_dek: vec![1],
        nonce: vec![2; 12],
        ciphertext: vec![3],
        key_id: "fixture".into(),
    };
    let write_policy = ctx.meta.read_mcp_write_policy(ws.session_id).await.unwrap();
    for bad_policy in [
        ManagedDenyPolicy::new(2, []).unwrap(),
        ManagedDenyPolicy::new(0, ["tools.example".into()]).unwrap(),
    ] {
        let mut wrong = f.clone();
        wrong.policy = ManagedAppliedState::new(
            wrong.policy.context.clone(),
            bad_policy,
            wrong.policy.host_incarnation.clone(),
            wrong.policy.proxy_incarnation.clone(),
            wrong.policy.network_proof.clone(),
        )
        .unwrap();
        assert!(ctx
            .meta
            .advance_managed_boot(
                &row.request.key,
                row.revision,
                ManagedBootAdvance::Finalize {
                    finalization: Box::new(wrong),
                    sealed_agent: sealed_agent.clone(),
                    write_policy: write_policy.clone(),
                }
            )
            .await
            .is_err());
    }
    let command = ManagedBootAdvance::Finalize {
        finalization: Box::new(f.clone()),
        sealed_agent,
        write_policy,
    };
    managed_operator_gate_fixture(ctx, &row.request.key, false).await;
    assert!(ctx
        .meta
        .advance_managed_boot(&row.request.key, row.revision, command.clone())
        .await
        .is_err());
    managed_operator_gate_fixture(ctx, &row.request.key, true).await;
    let finalized = ctx
        .meta
        .advance_managed_boot(&row.request.key, row.revision, command)
        .await
        .unwrap();
    let receipt = ManagedBootFinalReceipt {
        key: row.request.key.clone(),
        prepared_receipt_id: f.prepared.receipt_id.clone(),
        finalization_digest: f.digest().unwrap(),
        host_incarnation: f.prepared.host_incarnation,
        network_identity: f.prepared.network_identity,
        receipt_id: digest(b"final"),
    };
    let mut wrong = receipt.clone();
    wrong.finalization_digest = digest(b"wrong");
    assert!(ctx
        .meta
        .advance_managed_boot(
            &row.request.key,
            finalized.revision,
            ManagedBootAdvance::Finalized(wrong)
        )
        .await
        .is_err());
    ctx.meta
        .advance_managed_boot(
            &row.request.key,
            finalized.revision,
            ManagedBootAdvance::Finalized(receipt),
        )
        .await
        .unwrap()
}
async fn managed_boot_start_is_single_cas_and_generation_gated(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_create::digest};
    let row = managed_boot_finalized_fixture(ctx).await;
    let key = &row.request.key;
    let start = ManagedBootStart {
        receipt: row.receipt.clone().unwrap(),
        start_id: digest(b"start"),
    };
    managed_operator_gate_fixture(ctx, key, false).await;
    assert!(ctx
        .meta
        .advance_managed_boot(
            key,
            row.revision,
            ManagedBootAdvance::IssueStart(start.clone())
        )
        .await
        .is_err());
    managed_operator_gate_fixture(ctx, key, true).await;
    let (a, b) = tokio::join!(
        ctx.meta.advance_managed_boot(
            key,
            row.revision,
            ManagedBootAdvance::IssueStart(start.clone())
        ),
        ctx.meta.advance_managed_boot(
            key,
            row.revision,
            ManagedBootAdvance::IssueStart(start.clone())
        )
    );
    assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1);
    let issued = ctx.meta.read_managed_boot(key).await.unwrap();
    assert_eq!(issued.phase, ManagedBootPhase::StartIssued);
    assert_eq!(
        ctx.meta
            .managed_boot_open(key.creation.session_id)
            .await
            .unwrap(),
        Some(false)
    );
    let mut wrong = start.clone();
    wrong.start_id = digest(b"other start");
    assert!(ctx
        .meta
        .advance_managed_boot(key, issued.revision, ManagedBootAdvance::Started(wrong))
        .await
        .is_err());
    managed_operator_gate_fixture(ctx, key, false).await;
    assert!(ctx
        .meta
        .advance_managed_boot(
            key,
            issued.revision,
            ManagedBootAdvance::Started(start.clone())
        )
        .await
        .is_err());
    managed_operator_gate_fixture(ctx, key, true).await;
    let sid = key.creation.session_id;
    assert_eq!(
        ctx.meta.get_session(sid).await.unwrap().first_active_at,
        None
    );
    ctx.clock.advance(Duration::from_secs(1));
    let started = ctx
        .meta
        .advance_managed_boot(key, issued.revision, ManagedBootAdvance::Started(start))
        .await
        .unwrap();
    assert_eq!(started.phase, ManagedBootPhase::Started);
    let session = ctx.meta.get_session(sid).await.unwrap();
    assert_eq!(session.first_active_at, Some(ctx.clock.now_utc()));
    assert_eq!(session.terminated_at, None);
    assert_eq!(
        ctx.meta
            .managed_boot_open(key.creation.session_id)
            .await
            .unwrap(),
        Some(true)
    );
    assert_eq!(
        ctx.meta
            .managed_sandbox_open(key.context.target.sandbox_id)
            .await
            .unwrap(),
        Some(true)
    );
    managed_operator_gate_fixture(ctx, key, false).await;
    assert_eq!(
        ctx.meta
            .managed_boot_open(key.creation.session_id)
            .await
            .unwrap(),
        Some(false)
    );
    assert_eq!(
        ctx.meta
            .managed_sandbox_open(key.context.target.sandbox_id)
            .await
            .unwrap(),
        Some(false)
    );
    assert_eq!(
        ctx.meta.list_managed_boots(None, 128).await.unwrap(),
        vec![key.clone()]
    );
    assert!(ctx
        .meta
        .list_managed_boots(Some(key.creation.session_id), 128)
        .await
        .unwrap()
        .is_empty());
}
conformance!(
    t_managed_boot_start_is_single_cas_and_generation_gated,
    super::managed_boot_start_is_single_cas_and_generation_gated
);

async fn managed_boot_interrupt_capture_and_recovery(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_cold::ManagedColdSource};
    let (_, row) = managed_boot_prepared_fixture(ctx).await;
    let key = &row.request.key;
    let sid = key.creation.session_id;
    let request = ManagedCaptureRequest {
        key: key.clone(),
        capture_id: SnapshotId::new(),
    };
    assert!(ctx.meta.reserve_managed_capture(&request).await.is_err());
    ctx.meta
        .append_session_event(sid, "run_started", serde_json::json!({"run_id":"run-old"}))
        .await
        .unwrap();
    ctx.meta
        .append_session_event(
            sid,
            "tool_call_requested",
            serde_json::json!({"tool_call_id":"call-old","run_id":"run-old"}),
        )
        .await
        .unwrap();
    assert!(!ctx
        .meta
        .managed_tool_target_gone(sid, "call-old")
        .await
        .unwrap());
    let now = ctx.clock.now_utc();
    let result = engram_core::types::outbox::OutboxRow {
        prompt_id: format!("tool_result:{sid}:call-old"),
        session_id: sid,
        kind: engram_core::types::outbox::OutboxKind::ToolResult,
        payload: serde_json::json!({"tool_call_id":"call-old","result_json":"{}"}),
        created_at: now,
        not_before: now,
        attempts: 0,
        delivered_at: None,
        acked_at: None,
    };
    ctx.meta
        .append_session_event_and_outbox(
            sid,
            "tool_result_submitted",
            serde_json::json!({"tool_call_id":"call-old"}),
            &result,
        )
        .await
        .unwrap();
    let mut pending = result.clone();
    pending.prompt_id = format!("pending:{sid}");
    pending.kind = engram_core::types::outbox::OutboxKind::Prompt;
    pending.payload = serde_json::json!({"text":"next"});
    ctx.meta.outbox_enqueue(&pending).await.unwrap();
    ctx.meta
        .advance_managed_boot(key, row.revision, ManagedBootAdvance::Interrupt)
        .await
        .unwrap();
    assert!(ctx
        .meta
        .outbox_get(&result.prompt_id)
        .await
        .unwrap()
        .unwrap()
        .acked_at
        .is_some());
    assert!(ctx
        .meta
        .outbox_get(&pending.prompt_id)
        .await
        .unwrap()
        .unwrap()
        .acked_at
        .is_none());
    assert!(ctx
        .meta
        .append_session_event_and_outbox(
            sid,
            "tool_result_submitted",
            serde_json::json!({"tool_call_id":"call-old"}),
            &result
        )
        .await
        .is_err());
    let events = ctx
        .meta
        .list_session_events_since(sid, -1, 20)
        .await
        .unwrap();
    assert!(events
        .iter()
        .any(|e| e.kind == "run_interrupted" && e.payload["run_id"] == "run-old"));
    assert_eq!(
        events
            .iter()
            .find(|e| e.kind == "run_interrupted")
            .unwrap()
            .payload["type"],
        "harness_run_interrupted"
    );
    assert!(ctx.meta.managed_delivery_target_gone(sid, 1).await.unwrap());
    assert!(ctx
        .meta
        .managed_tool_target_gone(sid, "call-old")
        .await
        .unwrap());
    assert!(!ctx.meta.managed_delivery_target_gone(sid, 2).await.unwrap());
    assert!(ctx
        .meta
        .reserve_managed_capture(&request)
        .await
        .unwrap()
        .is_none());
    assert!(ctx
        .meta
        .list_managed_disk_manifests()
        .await
        .unwrap()
        .contains(&request.disk_manifest()));
    let mut competing = request.clone();
    competing.capture_id = SnapshotId::new();
    assert!(ctx.meta.reserve_managed_capture(&competing).await.is_err());
    let cold = &row.request.cold;
    let mut authority = ManagedCaptureAuthority {
        version: 1,
        request: request.clone(),
        host_incarnation: row.prepared.unwrap().host_incarnation,
        disk_manifest: request.disk_manifest(),
        disk_sha256: "d".repeat(64),
        disk_size_bytes: 4096,
        image: cold.image.clone(),
        kernel_sha256: cold.kernel_sha256.clone(),
        aux_ro_drives: cold.aux_ro_drives.clone(),
        consistency: ManagedDiskConsistency::CrashConsistentDiskCutV1,
        source_state: ManagedCapturedSourceState::Destroyed,
        record_digest: String::new(),
    };
    authority.record_digest = authority.digest().unwrap();
    let mut wrong = authority.clone();
    wrong.host_incarnation = "unknown".into();
    wrong.record_digest = wrong.digest().unwrap();
    assert!(ctx.meta.record_managed_capture(&wrong).await.is_err());
    ctx.meta.record_managed_capture(&authority).await.unwrap();
    ctx.meta.record_managed_capture(&authority).await.unwrap();
    assert_eq!(
        ctx.meta.reserve_managed_capture(&request).await.unwrap(),
        Some(authority.clone())
    );
    let mut next = row.request.clone();
    next.key.context.target.binding_epoch += 1;
    next.key.context.target.sandbox_id = engram_core::SandboxId::new();
    next.key.boot_attempt.push_str("-next");
    next.cold.boot_attempt = next.key.boot_attempt.clone();
    next.cold.sandbox_id = next.key.context.target.sandbox_id;
    next.cold.disk.manifest = authority.disk_manifest;
    next.cold.disk.sha256 = authority.disk_sha256.clone();
    next.cold.disk.source = ManagedColdSource::Capture {
        capture_id: request.capture_id,
        session_id: sid,
        sandbox_id: key.context.target.sandbox_id,
        binding_epoch: 1,
        record_digest: authority.record_digest.clone(),
    };
    let mut spec = next.spec().err();
    assert!(
        spec.take().is_some(),
        "capture-shaped input without authority is rejected"
    );
    let mut sandbox: engram_core::types::sandbox::SandboxSpec =
        serde_json::from_str(&next.sandbox_spec_json).unwrap();
    sandbox.rootfs_manifest = Some(authority.disk_manifest);
    next.sandbox_spec_json = serde_json::to_string(&sandbox).unwrap();
    next.capture_authority = Some(authority.clone());
    next.spec().unwrap();
    let recovered = ctx.meta.claim_managed_boot(next.clone()).await.unwrap();
    assert_eq!(recovered.phase, ManagedBootPhase::Claimed);
    assert_eq!(recovered.request.key.context.target.binding_epoch, 2);
    assert_eq!(
        ctx.meta.reserve_managed_capture(&request).await.unwrap(),
        Some(authority)
    );
    ctx.meta
        .append_session_event(
            sid,
            "tool_call_requested",
            serde_json::json!({"tool_call_id":"call-old","run_id":"run-new"}),
        )
        .await
        .unwrap();
    assert!(ctx
        .meta
        .managed_tool_target_gone(sid, "call-old")
        .await
        .unwrap());
    assert!(ctx.meta.read_managed_boot(key).await.is_err());
    assert_eq!(
        ctx.meta
            .managed_sandbox_open(key.context.target.sandbox_id)
            .await
            .unwrap(),
        Some(false)
    );
    assert!(ctx
        .meta
        .managed_tool_target_gone(sid, "call-old")
        .await
        .unwrap());
}
conformance!(
    t_managed_boot_interrupt_capture_and_recovery,
    super::managed_boot_interrupt_capture_and_recovery
);

async fn managed_boot_initial_prompt_is_atomic(ctx: &Ctx) {
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    use engram_core::{
        traits::metadata::ManagedInitialPrompt,
        types::outbox::{OutboxKind, OutboxRow},
    };
    let mut ws = managed_creation_ws(SessionId::new());
    let now = ctx.clock.now_utc();
    let prompt_id = format!("create:{}", ws.session_id);
    ws.managed_initial_prompt = Some(ManagedInitialPrompt {
        row: OutboxRow {
            session_id: ws.session_id,
            prompt_id: prompt_id.clone(),
            kind: OutboxKind::Prompt,
            payload: serde_json::json!({"text":"first prompt","mode":"plan"}),
            created_at: now,
            not_before: now,
            attempts: 0,
            delivered_at: None,
            acked_at: None,
        },
        events: vec![(
            "prompt_received".into(),
            serde_json::json!({"prompt_id":prompt_id}),
        )],
    });
    let mut bad = ws.clone();
    bad.managed_initial_prompt.as_mut().unwrap().row.session_id = SessionId::new();
    assert!(ctx
        .meta
        .reserve_and_persist_create(bad, &[], 0)
        .await
        .is_err());
    assert!(ctx.meta.get_session(ws.session_id).await.is_err());
    assert!(ctx.meta.outbox_get(&prompt_id).await.unwrap().is_none());
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    let row = ctx.meta.outbox_get(&prompt_id).await.unwrap().unwrap();
    assert_eq!(row.payload["text"], "first prompt");
    assert!(row.acked_at.is_none() && row.delivered_at.is_none());
    assert_eq!(
        ctx.meta
            .list_session_events_since(ws.session_id, -1, 10)
            .await
            .unwrap()
            .len(),
        1
    );
    let mut changed = ws.clone();
    changed.managed_initial_prompt.as_mut().unwrap().row.payload["text"] =
        serde_json::json!("changed");
    assert!(ctx
        .meta
        .reserve_and_persist_create(changed, &[], 0)
        .await
        .is_err());
    let mut absent = ws.clone();
    absent.managed_initial_prompt = None;
    assert!(ctx
        .meta
        .reserve_and_persist_create(absent, &[], 0)
        .await
        .is_err());
    assert_eq!(
        ctx.meta.managed_boot_open(ws.session_id).await.unwrap(),
        Some(false)
    );
}
conformance!(
    t_managed_boot_initial_prompt_is_atomic,
    super::managed_boot_initial_prompt_is_atomic
);

async fn managed_boot_retirement_preserves_source_and_next_deny(ctx: &Ctx) {
    use engram_core::types::{
        managed_boot::*, managed_create::digest, managed_deny::ManagedDenyPolicy,
    };
    for newer_desired in [false, true] {
        let (_, row) = managed_boot_prepared_fixture(ctx).await;
        let key = &row.request.key;
        let receipt = ManagedBootRetiredReceipt {
            prepared: row.prepared.clone().unwrap(),
            retained_policy: ManagedDenyPolicy::new(
                2,
                ["tools.example".into(), "next.example".into()],
            )
            .unwrap(),
            receipt_id: digest(b"retired"),
        };
        let mut wrong = receipt.clone();
        wrong.prepared.host_incarnation = "different".into();
        assert!(ctx
            .meta
            .advance_managed_boot(
                key,
                row.revision,
                ManagedBootAdvance::Retired(Box::new(wrong))
            )
            .await
            .is_err());
        let expected_policy = if newer_desired {
            let newer = ManagedDenyPolicy::new(
                3,
                [
                    "tools.example".into(),
                    "next.example".into(),
                    "later.example".into(),
                ],
            )
            .unwrap();
            ctx.meta
                .bind_session_integration_policy(
                    key.creation.session_id,
                    &serde_json::json!({"managed_deny":newer}).to_string(),
                )
                .await
                .unwrap();
            newer
        } else {
            receipt.retained_policy.clone()
        };
        let closed = ctx
            .meta
            .advance_managed_boot(
                key,
                row.revision,
                ManagedBootAdvance::Retired(Box::new(receipt.clone())),
            )
            .await
            .unwrap();
        assert_eq!(closed.phase, ManagedBootPhase::Interrupted);
        assert_eq!(closed.retired, Some(receipt.clone()));
        let retained: serde_json::Value = serde_json::from_str(
            &ctx.meta
                .get_session_integration_policy(key.creation.session_id)
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            retained["managed_deny"],
            serde_json::to_value(expected_policy).unwrap()
        );
        assert!(ctx
            .meta
            .reserve_managed_capture(&ManagedCaptureRequest {
                key: key.clone(),
                capture_id: SnapshotId::new()
            })
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            ctx.meta
                .managed_boot_open(key.creation.session_id)
                .await
                .unwrap(),
            Some(false)
        );
    }
}
conformance!(
    t_managed_boot_retirement_preserves_source_and_next_deny,
    super::managed_boot_retirement_preserves_source_and_next_deny
);

async fn managed_boot_ingestion_is_serialized_with_interruption(ctx: &Ctx) {
    use engram_core::types::{event::ManagedHarnessEvent, managed_boot::*, managed_create::digest};
    let row = managed_boot_finalized_fixture(ctx).await;
    let key = row.request.key.clone();
    let start = ManagedBootStart {
        receipt: row.receipt.unwrap(),
        start_id: digest(b"event-start"),
    };
    let row = ctx
        .meta
        .advance_managed_boot(
            &key,
            row.revision,
            ManagedBootAdvance::IssueStart(start.clone()),
        )
        .await
        .unwrap();
    let row = ctx
        .meta
        .advance_managed_boot(&key, row.revision, ManagedBootAdvance::Started(start))
        .await
        .unwrap();
    let sid = key.creation.session_id;
    let now = ctx.clock.now_utc();
    let pending = engram_core::types::outbox::OutboxRow {
        prompt_id: format!("paused:{sid}"),
        session_id: sid,
        kind: engram_core::types::outbox::OutboxKind::Prompt,
        payload: serde_json::json!({"text":"pending"}),
        created_at: now,
        not_before: now,
        attempts: 0,
        delivered_at: None,
        acked_at: None,
    };
    ctx.meta.outbox_enqueue(&pending).await.unwrap();
    let original = ManagedHarnessEvent {
        target: key.context.target.clone(),
        incarnation: 1,
        seq: 1,
        kind: "run_started".into(),
        payload: serde_json::json!({"type":"harness_run_started","run_id":"old-run","prompt_id":null,"at":now}),
        ack_id: None,
    };
    let first = ctx
        .meta
        .append_managed_harness_event(&original)
        .await
        .unwrap();
    assert!(first.idx.is_some());
    assert!(!first.outbox_acked);
    assert!(ctx
        .meta
        .append_managed_harness_event(&original)
        .await
        .unwrap()
        .idx
        .is_none());
    let mut mismatch = original.clone();
    mismatch.target.sandbox_id = engram_core::SandboxId::new();
    assert!(ctx
        .meta
        .append_managed_harness_event(&mismatch)
        .await
        .is_err());
    let mut changed = original.clone();
    changed.payload["prompt_id"] = pending.prompt_id.clone().into();
    changed.ack_id = Some(pending.prompt_id.clone());
    assert!(ctx
        .meta
        .append_managed_harness_event(&changed)
        .await
        .is_err());

    let mut consumed = pending.clone();
    consumed.prompt_id = format!("consumed:{sid}");
    ctx.meta.outbox_enqueue(&consumed).await.unwrap();
    let acknowledged = ManagedHarnessEvent {
        target: key.context.target.clone(),
        incarnation: 1,
        seq: 4,
        kind: "prompt_steered".into(),
        payload: serde_json::json!({"type":"harness_prompt_steered","prompt_id":consumed.prompt_id,"at":now}),
        ack_id: Some(consumed.prompt_id.clone()),
    };
    let accepted = ctx
        .meta
        .append_managed_harness_event(&acknowledged)
        .await
        .unwrap();
    assert!(accepted.idx.is_some() && accepted.outbox_acked);
    assert!(ctx
        .meta
        .outbox_get(&consumed.prompt_id)
        .await
        .unwrap()
        .unwrap()
        .acked_at
        .is_some());
    let mut replay = acknowledged.clone();
    replay.payload["at"] = serde_json::to_value(now + chrono::Duration::seconds(1)).unwrap();
    let accepted = ctx
        .meta
        .append_managed_harness_event(&replay)
        .await
        .unwrap();
    assert!(accepted.idx.is_none() && !accepted.outbox_acked);

    // Both ingestions have observed Started before interruption. The barriers
    // pause them at the transaction boundary without sleeps or scheduler guesses.
    let paused = Arc::new(tokio::sync::Barrier::new(3));
    let resume = Arc::new(tokio::sync::Barrier::new(3));
    let mut tasks = Vec::new();
    for (seq, kind, payload, ack_id) in [
        (
            2,
            "tool_call_requested",
            serde_json::json!({"type":"harness_tool_call_requested","tool_call_id":"late-call","run_id":"old-run","at":now}),
            None,
        ),
        (
            3,
            "run_started",
            serde_json::json!({"type":"harness_run_started","run_id":"late-run","prompt_id":pending.prompt_id,"at":now}),
            Some(pending.prompt_id.clone()),
        ),
    ] {
        let meta = ctx.meta.clone();
        let paused = paused.clone();
        let resume = resume.clone();
        let target = key.context.target.clone();
        tasks.push(tokio::spawn(async move {
            assert_eq!(meta.managed_boot_open(sid).await.unwrap(), Some(true));
            assert_eq!(meta.managed_policy_target(sid).await.unwrap(), target);
            paused.wait().await;
            resume.wait().await;
            meta.append_managed_harness_event(&ManagedHarnessEvent {
                target,
                incarnation: 1,
                seq,
                kind: kind.into(),
                payload,
                ack_id,
            })
            .await
        }));
    }
    paused.wait().await;
    ctx.meta
        .advance_managed_boot(&key, row.revision, ManagedBootAdvance::Interrupt)
        .await
        .unwrap();
    resume.wait().await;
    for task in tasks {
        assert!(task.await.unwrap().is_err());
    }
    assert!(
        ctx.meta
            .append_managed_harness_event(&original)
            .await
            .is_err(),
        "stale replay must not acknowledge after interruption"
    );
    let completed = ManagedHarnessEvent {
        target: key.context.target.clone(),
        incarnation: 1,
        seq: 5,
        kind: "tool_call_completed".into(),
        payload: serde_json::json!({"type":"harness_tool_call_completed","tool_call_id":"late-call","at":now}),
        ack_id: Some(engram_core::types::outbox::tool_result_outbox_id(
            sid,
            "late-call",
        )),
    };
    assert!(ctx
        .meta
        .append_managed_harness_event(&completed)
        .await
        .is_err());
    let events = ctx
        .meta
        .list_session_events_since(sid, -1, 100)
        .await
        .unwrap();
    assert!(!events
        .iter()
        .any(|e| e.payload["tool_call_id"] == "late-call" || e.payload["run_id"] == "late-run"));
    assert!(ctx
        .meta
        .outbox_get(&pending.prompt_id)
        .await
        .unwrap()
        .unwrap()
        .acked_at
        .is_none());
    assert!(ctx
        .meta
        .managed_tool_target_gone(sid, "late-call")
        .await
        .unwrap());
    let interrupted = events.iter().find(|e| e.kind == "run_interrupted").unwrap();
    assert_eq!(interrupted.payload["type"], "harness_run_interrupted");
}
conformance!(
    t_managed_boot_ingestion_is_serialized_with_interruption,
    super::managed_boot_ingestion_is_serialized_with_interruption
);

fn operator_candidate() -> engram_core::types::managed_operator::OperatorCandidate {
    use engram_core::types::managed_operator::*;
    let d = engram_core::types::managed_create::digest(b"operator fixture");
    OperatorCandidate { version:1, deployment_identity:d.clone(),network_identity:d.clone(),trust_identity:d.clone(),ca_content_digests:[("fixture-root".into(),d.clone())].into(),zones:[("unused-zone".into(),OperatorZone { revision:"1".into(),worker_digest:d,authorities:vec!["api.example".into(),"unused.example:8443".into()],aliases:vec!["alias.example".into()],configuration:serde_json::json!({"id":"unused-zone","revision":"1","authorities":["api.example","unused.example:8443"],"aliases":["alias.example"],"mode":"public","cidrs":[],"denyCidrs":["127.0.0.0/8"]}) })].into() }
}
async fn operator_stage_retry_publish(ctx: &Ctx) {
    let candidate = operator_candidate();
    assert!(
        !ctx.meta
            .read_operator_publication()
            .await
            .unwrap()
            .admission_open
    );
    let staged = ctx
        .meta
        .stage_operator_publication(None, candidate.clone())
        .await
        .unwrap();
    assert!(!staged.admission_open);
    assert_eq!(
        staged,
        ctx.meta
            .stage_operator_publication(None, candidate.clone())
            .await
            .unwrap()
    );
    let mut wrong = candidate.clone();
    wrong.network_identity = engram_core::types::managed_create::digest(b"different network");
    assert!(ctx
        .meta
        .stage_operator_publication(None, wrong)
        .await
        .is_err());
    assert!(ctx
        .meta
        .stage_operator_publication(Some(1), candidate.clone())
        .await
        .is_err());
    assert_eq!(staged, ctx.meta.read_operator_publication().await.unwrap());
    let g = staged.pending.unwrap();
    assert_eq!(
        g.candidate.hosts().unwrap(),
        ["alias.example", "api.example", "unused.example"]
    );
    let published = ctx.meta.publish_operator_generation(&g).await.unwrap();
    assert!(published.admission_open);
    assert_eq!(
        published,
        ctx.meta
            .stage_operator_publication(None, candidate)
            .await
            .unwrap()
    );
    assert_eq!(
        published,
        ctx.meta.publish_operator_generation(&g).await.unwrap()
    );
}
conformance!(
    t_operator_stage_retry_publish,
    super::operator_stage_retry_publish
);

async fn operator_all_sessions_retired_and_dormant(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_create::digest, managed_operator::*};
    let (owned, row) = managed_boot_prepared_fixture(ctx).await;
    let held = managed_creation_ws(SessionId::new());
    ctx.meta
        .reserve_and_persist_create(held.clone(), &[], 0)
        .await
        .unwrap();
    let next = ctx
        .meta
        .stage_operator_publication(Some(1), operator_candidate())
        .await
        .unwrap();
    let g = next.pending.unwrap();
    assert!(
        !ctx.meta
            .read_operator_publication()
            .await
            .unwrap()
            .admission_open
    );
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
    assert!(ctx
        .meta
        .reserve_and_persist_create(managed_creation_ws(SessionId::new()), &[], 0)
        .await
        .is_err());
    // Lost reservation replies still reconcile while fresh admission is closed.
    ctx.meta
        .reserve_and_persist_create(held.clone(), &[], 0)
        .await
        .unwrap();
    let mut ids = vec![held.session_id, owned.session_id];
    ids.sort();
    assert_eq!(
        ctx.meta.list_operator_participants(None, 1).await.unwrap(),
        ids[..1]
    );
    assert_eq!(
        ctx.meta
            .list_operator_participants(Some(ids[0]), 1)
            .await
            .unwrap(),
        ids[1..]
    );
    assert_eq!(
        ctx.meta.list_operator_participants(None, 64).await.unwrap(),
        ids
    );
    let dormant = ctx
        .meta
        .retain_operator_participant(&g, held.session_id)
        .await
        .unwrap();
    assert!(dormant.dormant());
    assert!(dormant.policy.denies("unused.example"));
    assert!(dormant.policy.denies("tools.example"));
    ctx.meta
        .record_operator_readiness(&g, &dormant, OperatorReadiness::NeverAllocated)
        .await
        .unwrap();
    let p = ctx
        .meta
        .retain_operator_participant(&g, owned.session_id)
        .await
        .unwrap();
    assert!(ctx
        .meta
        .record_operator_readiness(&g, &p, OperatorReadiness::NeverAllocated)
        .await
        .is_err());
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
    // A permanent retirement can predate the candidate expansion. It proves
    // nonrunning only; the next-boot union is the newer durable policy above.
    let receipt = ManagedBootRetiredReceipt {
        prepared: row.prepared.unwrap(),
        retained_policy: row.request.bootstrap_policy.clone(),
        receipt_id: digest(b"retired source"),
    };
    // Even before the prepared reply is stored, the full registered source is immutable.
    let mut claimed = p.clone();
    claimed.boot.as_mut().unwrap().2 = None;
    let mut different_source = receipt.clone();
    different_source
        .prepared
        .request
        .sandbox_spec_json
        .push(' ');
    different_source.prepared.validate().unwrap();
    assert!(OperatorReadiness::Retired(Box::new(different_source))
        .validate(&g, &claimed)
        .is_err());
    let mut wrong = receipt.clone();
    wrong.prepared.host_incarnation = "other-incarnation".into();
    assert!(ctx
        .meta
        .record_operator_readiness(&g, &p, OperatorReadiness::Retired(Box::new(wrong)))
        .await
        .is_err());
    ctx.meta
        .record_operator_readiness(
            &g,
            &p,
            OperatorReadiness::Retired(Box::new(receipt.clone())),
        )
        .await
        .unwrap();
    // A boot transition after the observation invalidates the exact snapshot.
    ctx.meta
        .advance_managed_boot(
            &row.request.key,
            row.revision,
            ManagedBootAdvance::Retired(Box::new(receipt.clone())),
        )
        .await
        .unwrap();
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
    let fresh = ctx
        .meta
        .retain_operator_participant(&g, owned.session_id)
        .await
        .unwrap();
    ctx.meta
        .record_operator_readiness(&g, &fresh, OperatorReadiness::Retired(Box::new(receipt)))
        .await
        .unwrap();
    let published = ctx.meta.publish_operator_generation(&g).await.unwrap();
    assert!(published.admission_open);
    // Publication does not authorize the retired old-generation guest to restart.
    assert_eq!(
        ctx.meta.managed_boot_open(owned.session_id).await.unwrap(),
        Some(false)
    );
    assert!(ctx.meta.claim_managed_boot(row.request).await.is_err());
    let retained: serde_json::Value = serde_json::from_str(
        &ctx.meta
            .get_session_integration_policy(owned.session_id)
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert!(retained["managed_deny"]["hosts"]
        .as_array()
        .unwrap()
        .contains(&serde_json::json!("tools.example")));
}
conformance!(
    t_operator_all_sessions_retired_and_dormant,
    super::operator_all_sessions_retired_and_dormant
);

async fn operator_stage_races_registered_claim(ctx: &Ctx) {
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    let ws = managed_creation_ws(SessionId::new());
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    let host = HostId::new();
    ctx.meta
        .upsert_host(host_record(host, "claim-race", ctx.clock.now_utc()))
        .await
        .unwrap();
    let request = managed_boot_request(&ws, host);
    let (staged, claim) = tokio::join!(
        ctx.meta
            .stage_operator_publication(Some(1), operator_candidate()),
        ctx.meta.claim_managed_boot(request.clone())
    );
    let g = staged.unwrap().pending.unwrap();
    assert_eq!(
        ctx.meta.list_operator_participants(None, 64).await.unwrap(),
        vec![ws.session_id]
    );
    let p = ctx
        .meta
        .retain_operator_participant(&g, ws.session_id)
        .await
        .unwrap();
    assert_eq!(p.boot.is_some(), claim.is_ok());
    assert_eq!(p.dormant(), claim.is_err());
    assert!(ctx.meta.claim_managed_boot(request).await.is_err());
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
}
conformance!(
    t_operator_stage_races_registered_claim,
    super::operator_stage_races_registered_claim
);

async fn operator_stage_races_start_and_terminal_owner(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_create::digest, managed_operator::*};
    let row = managed_boot_finalized_fixture(ctx).await;
    let key = &row.request.key;
    let intent = ManagedBootStart {
        receipt: row.receipt.unwrap(),
        start_id: digest(b"operator race start"),
    };
    let (staged, issued) = tokio::join!(
        ctx.meta
            .stage_operator_publication(Some(1), operator_candidate()),
        ctx.meta.advance_managed_boot(
            key,
            row.revision,
            ManagedBootAdvance::IssueStart(intent.clone())
        )
    );
    let g = staged.unwrap().pending.unwrap();
    if let Ok(issued) = issued {
        assert!(ctx
            .meta
            .advance_managed_boot(key, issued.revision, ManagedBootAdvance::Started(intent))
            .await
            .is_err());
    }
    assert_eq!(
        ctx.meta
            .managed_boot_open(key.creation.session_id)
            .await
            .unwrap(),
        Some(false)
    );
    // A terminal SQL label cannot remove the physical owner from the scan.
    ctx.meta
        .transition_session(
            key.creation.session_id,
            SessionState::Failed,
            BindingDisposition::Detach,
        )
        .await
        .unwrap();
    assert_eq!(
        ctx.meta.list_operator_participants(None, 64).await.unwrap(),
        vec![key.creation.session_id]
    );
    let p = ctx
        .meta
        .retain_operator_participant(&g, key.creation.session_id)
        .await
        .unwrap();
    assert!(!p.dormant());
    assert!(ctx
        .meta
        .record_operator_readiness(&g, &p, OperatorReadiness::NeverAllocated)
        .await
        .is_err());
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
}
conformance!(
    t_operator_stage_races_start_and_terminal_owner,
    super::operator_stage_races_start_and_terminal_owner
);

async fn operator_stage_races_started(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_create::digest};
    let row = managed_boot_finalized_fixture(ctx).await;
    let key = &row.request.key;
    let start = ManagedBootStart {
        receipt: row.receipt.unwrap(),
        start_id: digest(b"delayed started"),
    };
    let issued = ctx
        .meta
        .advance_managed_boot(
            key,
            row.revision,
            ManagedBootAdvance::IssueStart(start.clone()),
        )
        .await
        .unwrap();
    let (stage, started) = tokio::join!(
        ctx.meta
            .stage_operator_publication(Some(1), operator_candidate()),
        ctx.meta.advance_managed_boot(
            key,
            issued.revision,
            ManagedBootAdvance::Started(start.clone())
        )
    );
    let g = stage.unwrap().pending.unwrap();
    let current = ctx.meta.read_managed_boot(key).await.unwrap();
    assert_eq!(
        current.phase,
        if started.is_ok() {
            ManagedBootPhase::Started
        } else {
            ManagedBootPhase::StartIssued
        }
    );
    assert_eq!(
        ctx.meta.list_operator_participants(None, 64).await.unwrap(),
        vec![key.creation.session_id]
    );
    assert_eq!(
        ctx.meta
            .managed_boot_open(key.creation.session_id)
            .await
            .unwrap(),
        Some(false)
    );
    assert!(ctx
        .meta
        .advance_managed_boot(key, current.revision, ManagedBootAdvance::Started(start))
        .await
        .is_err());
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
}
conformance!(
    t_operator_stage_races_started,
    super::operator_stage_races_started
);

async fn operator_readiness_invalidates_policy_and_recovers_restart(ctx: &Ctx) {
    use engram_core::types::{
        managed_boot::*, managed_create::digest, managed_deny::*, managed_operator::*,
    };
    let (_, row) = managed_boot_prepared_fixture(ctx).await;
    let mut candidate = engram_testkit::operator::candidate();
    candidate.network_identity = digest(b"same hosts new route");
    let g = ctx
        .meta
        .stage_operator_publication(Some(1), candidate.clone())
        .await
        .unwrap()
        .pending
        .unwrap();
    let sid = row.request.key.creation.session_id;
    let p = ctx.meta.retain_operator_participant(&g, sid).await.unwrap();
    assert_eq!(p.policy.revision, 2);
    assert_eq!(
        ctx.meta
            .retain_operator_participant(&g, sid)
            .await
            .unwrap()
            .policy,
        p.policy,
        "restart/retry keeps one durable required revision"
    );
    let retired = OperatorReadiness::Retired(Box::new(ManagedBootRetiredReceipt {
        prepared: row.prepared.unwrap(),
        retained_policy: row.request.bootstrap_policy,
        receipt_id: digest(b"permanent retirement"),
    }));
    ctx.meta
        .record_operator_readiness(&g, &p, retired.clone())
        .await
        .unwrap();
    let expanded =
        ManagedDenyPolicy::new(3, ["tools.example".into(), "orphan.example".into()]).unwrap();
    let raw = serde_json::json!({"managed_deny":expanded,"observes":[]}).to_string();
    tokio::time::timeout(
        Duration::from_secs(2),
        ctx.meta.bind_session_integration_policy(sid, &raw),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
    let fresh = ctx.meta.retain_operator_participant(&g, sid).await.unwrap();
    assert_eq!(fresh.policy, expanded);
    assert!(ctx
        .meta
        .record_operator_readiness(&g, &p, retired.clone())
        .await
        .is_err());
    ctx.meta
        .record_operator_readiness(&g, &fresh, retired)
        .await
        .unwrap();
    if let Some(db) = &ctx._pg {
        let reopened = engram_postgres::PostgresStore::connect(&db.url)
            .await
            .unwrap();
        assert_eq!(
            reopened.read_operator_publication().await.unwrap().pending,
            Some(g.clone())
        );
        assert!(
            reopened
                .publish_operator_generation(&g)
                .await
                .unwrap()
                .admission_open
        );
    } else {
        assert!(
            ctx.meta
                .publish_operator_generation(&g)
                .await
                .unwrap()
                .admission_open
        );
    }
    assert!(
        ctx.meta
            .stage_operator_publication(Some(1), candidate)
            .await
            .unwrap()
            .admission_open,
        "exact retry after restart returns original publication"
    );
}
conformance!(
    t_operator_readiness_invalidates_policy_and_recovers_restart,
    super::operator_readiness_invalidates_policy_and_recovers_restart
);

async fn operator_new_legacy_registration_requires_complete_published_set(ctx: &Ctx) {
    use engram_core::types::managed_deny::ManagedDenyPolicy;
    let candidate = operator_candidate();
    let staged = ctx
        .meta
        .stage_operator_publication(None, candidate.clone())
        .await
        .unwrap();
    ctx.meta
        .publish_operator_generation(&staged.pending.unwrap())
        .await
        .unwrap();
    let sid = ctx
        .meta
        .create_session(spec("test.invalid/operator:latest"))
        .await
        .unwrap();
    let incomplete = ManagedDenyPolicy::new(1, ["api.example".into()]).unwrap();
    assert!(ctx
        .meta
        .bind_session_integration_policy(
            sid,
            &serde_json::json!({"managed_deny":incomplete}).to_string()
        )
        .await
        .is_err());
    assert!(ctx
        .meta
        .list_operator_participants(None, 64)
        .await
        .unwrap()
        .is_empty());
    let complete = ManagedDenyPolicy::new(1, candidate.hosts().unwrap()).unwrap();
    let raw = serde_json::json!({"managed_deny":complete}).to_string();
    ctx.meta
        .bind_session_integration_policy(sid, &raw)
        .await
        .unwrap();
    let second = ctx
        .meta
        .create_session(spec("test.invalid/operator:latest"))
        .await
        .unwrap();
    ctx.meta
        .stage_operator_publication(Some(1), candidate)
        .await
        .unwrap();
    assert!(ctx
        .meta
        .bind_session_integration_policy(second, &raw)
        .await
        .is_err());
    assert_eq!(
        ctx.meta.list_operator_participants(None, 64).await.unwrap(),
        vec![sid]
    );
}
conformance!(
    t_operator_new_legacy_registration_requires_complete_published_set,
    super::operator_new_legacy_registration_requires_complete_published_set
);

async fn operator_placement_change_invalidates_readiness(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_create::digest, managed_operator::*};
    let (_, row) = managed_boot_prepared_fixture(ctx).await;
    let sid = row.request.key.creation.session_id;
    let g = ctx
        .meta
        .stage_operator_publication(Some(1), operator_candidate())
        .await
        .unwrap()
        .pending
        .unwrap();
    let p = ctx.meta.retain_operator_participant(&g, sid).await.unwrap();
    let proof = OperatorReadiness::Retired(Box::new(ManagedBootRetiredReceipt {
        prepared: row.prepared.unwrap(),
        retained_policy: row.request.bootstrap_policy,
        receipt_id: digest(b"permanent source"),
    }));
    ctx.meta
        .record_operator_readiness(&g, &p, proof.clone())
        .await
        .unwrap();
    ctx.meta
        .transition_session(sid, SessionState::Failed, BindingDisposition::Detach)
        .await
        .unwrap();
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
    assert!(ctx
        .meta
        .record_operator_readiness(&g, &p, proof.clone())
        .await
        .is_err());
    let next = ctx.meta.retain_operator_participant(&g, sid).await.unwrap();
    assert_eq!(next.target().unwrap(), p.target().unwrap());
    assert_ne!(next, p);
    ctx.meta
        .record_operator_readiness(&g, &next, proof)
        .await
        .unwrap();
    assert!(
        ctx.meta
            .publish_operator_generation(&g)
            .await
            .unwrap()
            .admission_open
    );
}
conformance!(
    t_operator_placement_change_invalidates_readiness,
    super::operator_placement_change_invalidates_readiness
);

async fn operator_captured_source_requires_exact_destroyed_owner(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_operator::*};
    let (_, row) = managed_boot_prepared_fixture(ctx).await;
    let sid = row.request.key.creation.session_id;
    let g = ctx
        .meta
        .stage_operator_publication(Some(1), operator_candidate())
        .await
        .unwrap()
        .pending
        .unwrap();
    let p = ctx.meta.retain_operator_participant(&g, sid).await.unwrap();
    let request = ManagedCaptureRequest {
        key: row.request.key.clone(),
        capture_id: SnapshotId::new(),
    };
    let mut authority = ManagedCaptureAuthority {
        version: 1,
        request: request.clone(),
        host_incarnation: row.prepared.unwrap().host_incarnation,
        disk_manifest: request.disk_manifest(),
        disk_sha256: "d".repeat(64),
        disk_size_bytes: 4096,
        image: row.request.cold.image,
        kernel_sha256: row.request.cold.kernel_sha256,
        aux_ro_drives: row.request.cold.aux_ro_drives,
        consistency: ManagedDiskConsistency::CrashConsistentDiskCutV1,
        source_state: ManagedCapturedSourceState::Destroyed,
        record_digest: String::new(),
    };
    authority.record_digest = authority.digest().unwrap();
    let mut wrong = authority.clone();
    wrong.host_incarnation = "other-owner".into();
    wrong.record_digest = wrong.digest().unwrap();
    assert!(ctx
        .meta
        .record_operator_readiness(&g, &p, OperatorReadiness::Captured(Box::new(wrong)))
        .await
        .is_err());
    ctx.meta
        .record_operator_readiness(&g, &p, OperatorReadiness::Captured(Box::new(authority)))
        .await
        .unwrap();
    assert!(
        ctx.meta
            .publish_operator_generation(&g)
            .await
            .unwrap()
            .admission_open
    );
    // Publication consumes destruction evidence; it does not invent a pinned recovery artifact.
    assert!(ctx.meta.reserve_managed_capture(&request).await.is_err());
}
conformance!(
    t_operator_captured_source_requires_exact_destroyed_owner,
    super::operator_captured_source_requires_exact_destroyed_owner
);

async fn operator_policy_only_lineage_blocks_stale_and_fresh_live_receipts(ctx: &Ctx) {
    use engram_core::types::{managed_deny::*, managed_operator::*};
    let sid = ctx
        .meta
        .create_session(spec("test.invalid/legacy:latest"))
        .await
        .unwrap();
    let hid = HostId::new();
    ctx.meta
        .upsert_host(host_record(hid, "legacy-host", ctx.clock.now_utc()))
        .await
        .unwrap();
    ctx.meta.assign_session_host(sid, Some(hid)).await.unwrap();
    let sandbox = engram_core::SandboxId::new();
    let epoch = ctx
        .meta
        .transition_session_created(sid, sandbox)
        .await
        .unwrap();
    ctx.meta
        .transition_session(sid, SessionState::Idle, BindingDisposition::Retain)
        .await
        .unwrap();
    let target = ManagedPolicyTarget {
        session_id: sid,
        host_id: hid,
        sandbox_id: sandbox,
        binding_epoch: epoch,
    };
    ctx.meta
        .retain_managed_deny(
            &target,
            &ManagedDenyPolicy::new(1, ["history.example".into()]).unwrap(),
        )
        .await
        .unwrap();
    let g = ctx
        .meta
        .stage_operator_publication(None, operator_candidate())
        .await
        .unwrap()
        .pending
        .unwrap();
    let p = ctx.meta.retain_operator_participant(&g, sid).await.unwrap();
    assert_eq!(p.status, "idle");
    assert!(p.boot.is_none());
    let receipt = ManagedAppliedState::new(
        ManagedPolicyContext {
            target: target.clone(),
            operator_generation: g.generation,
            operator_identity: g.identity.clone(),
            binding_hash: None,
        },
        p.policy.clone(),
        "host-incarnation".into(),
        "proxy-incarnation".into(),
        Some(ManagedNetworkProof {
            target,
            guest_ip: "192.0.2.2".parse().unwrap(),
            network_identity: engram_core::types::managed_create::digest(b"actual network proof"),
        }),
    )
    .unwrap();
    let original_policy = ctx.meta.get_session_integration_policy(sid).await.unwrap();
    for (host, proxy) in [
        ("host-incarnation", "proxy-incarnation"),
        ("next-host", "proxy-incarnation"),
        ("host-incarnation", "next-proxy"),
        ("next-host", "next-proxy"),
    ] {
        let live = ManagedAppliedState::new(
            receipt.context.clone(),
            receipt.policy.clone(),
            host.into(),
            proxy.into(),
            receipt.network_proof.clone(),
        )
        .unwrap();
        live.validate().unwrap();
        let saved = serde_json::json!({"Applied":live});
        // Neither an old receipt nor a fresh receipt has durable lifetime authority.
        assert!(serde_json::from_value::<OperatorReadiness>(saved.clone()).is_err());
        assert!(ctx
            .meta
            .record_operator_readiness(&g, &p, OperatorReadiness::NeverAllocated)
            .await
            .is_err());
        if let Some(db) = &ctx._pg {
            // Model an existing pending proof written by the earlier implementation.
            // Sim cannot construct the removed enum variant; both stores reject it
            // at their typed/JSON boundary and keep this participant unready.
            sqlx::query("UPDATE managed_operator_readiness SET proof=$3 WHERE generation=$1 AND session_id=$2")
                .bind(g.generation as i64).bind(sid.as_uuid()).bind(saved).execute(db.store.pool()).await.unwrap();
        }
        assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
        assert!(
            !ctx.meta
                .read_operator_publication()
                .await
                .unwrap()
                .admission_open
        );
        assert_eq!(
            ctx.meta.managed_policy_target(sid).await.unwrap(),
            receipt.context.target
        );
        assert_eq!(
            ctx.meta.get_session_integration_policy(sid).await.unwrap(),
            original_policy
        );
    }
    // Terminal labels do not remove unsupported lineage from the barrier.
    ctx.meta
        .transition_session(sid, SessionState::Completed, BindingDisposition::Detach)
        .await
        .unwrap();
    assert_eq!(
        ctx.meta.list_operator_participants(None, 64).await.unwrap(),
        vec![sid]
    );
    let terminal = ctx.meta.retain_operator_participant(&g, sid).await.unwrap();
    assert!(terminal.policy.denies("history.example"));
    assert!(terminal.policy.denies("unused.example"));
    assert!(!terminal.dormant());
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
}
conformance!(
    t_operator_policy_only_lineage_blocks_stale_and_fresh_live_receipts,
    super::operator_policy_only_lineage_blocks_stale_and_fresh_live_receipts
);

async fn operator_started_owner_progresses_after_permanent_retirement(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_create::digest, managed_operator::*};
    let row = managed_boot_finalized_fixture(ctx).await;
    let key = &row.request.key;
    let intent = ManagedBootStart {
        receipt: row.receipt.clone().unwrap(),
        start_id: digest(b"started owner"),
    };
    let issued = ctx
        .meta
        .advance_managed_boot(
            key,
            row.revision,
            ManagedBootAdvance::IssueStart(intent.clone()),
        )
        .await
        .unwrap();
    ctx.meta
        .advance_managed_boot(key, issued.revision, ManagedBootAdvance::Started(intent))
        .await
        .unwrap();
    let g = ctx
        .meta
        .stage_operator_publication(Some(1), operator_candidate())
        .await
        .unwrap()
        .pending
        .unwrap();
    let p = ctx
        .meta
        .retain_operator_participant(&g, key.creation.session_id)
        .await
        .unwrap();
    assert_eq!(p.status, "active");
    assert!(ctx.meta.publish_operator_generation(&g).await.is_err());
    let proof = OperatorReadiness::Retired(Box::new(ManagedBootRetiredReceipt {
        prepared: row.prepared.unwrap(),
        retained_policy: row.request.bootstrap_policy.clone(),
        receipt_id: digest(b"permanent started owner retirement"),
    }));
    ctx.meta
        .record_operator_readiness(&g, &p, proof)
        .await
        .unwrap();
    assert!(
        ctx.meta
            .publish_operator_generation(&g)
            .await
            .unwrap()
            .admission_open
    );
    assert_eq!(
        ctx.meta
            .managed_boot_open(key.creation.session_id)
            .await
            .unwrap(),
        Some(false)
    );
}
conformance!(
    t_operator_started_owner_progresses_after_permanent_retirement,
    super::operator_started_owner_progresses_after_permanent_retirement
);

async fn managed_bridge_identity_state(ctx: &Ctx) {
    use engram_core::types::managed_bridge::*;
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    let ws = managed_creation_ws(SessionId::new());
    let c = ws.managed_creation.clone().unwrap();
    let q = ManagedCreationQuery {
        identity: c.identity,
        native_version: c.native.version,
        native_digest: c.native.digest,
    };
    assert_eq!(
        ctx.meta
            .read_managed_creation_state(&q)
            .await
            .unwrap()
            .state,
        ManagedCreationPhase::Absent
    );
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .read_managed_creation_state(&q)
            .await
            .unwrap()
            .state,
        ManagedCreationPhase::Held
    );
    let mut wrong = q.clone();
    wrong.native_digest = engram_core::types::managed_create::digest(b"wrong");
    assert!(matches!(
        ctx.meta.read_managed_creation_state(&wrong).await,
        Err(MetaError::Conflict(_))
    ));
    ctx.meta
        .transition_session(
            ws.session_id,
            SessionState::Failed,
            engram_core::types::BindingDisposition::Detach,
        )
        .await
        .unwrap();
    let terminal = ctx.meta.read_managed_creation_state(&q).await.unwrap();
    assert_eq!(terminal.state, ManagedCreationPhase::Terminal);
    assert_eq!(terminal.terminal_reason.as_deref(), Some("failed"));
    let finalized = managed_boot_finalized_fixture(ctx).await;
    assert!(finalized.sealed_agent.is_some());
    let query = ManagedCreationQuery {
        identity: finalized.request.key.creation.clone(),
        native_version: 1,
        native_digest: finalized.request.key.native_digest.clone(),
    };
    let view = ctx.meta.read_managed_creation_state(&query).await.unwrap();
    assert!(view.boot.as_ref().unwrap().sealed_agent.is_none());
    assert_eq!(
        view.boot
            .as_ref()
            .unwrap()
            .finalization
            .as_ref()
            .unwrap()
            .combined_manifest_digest,
        finalized.finalization.unwrap().combined_manifest_digest
    );
    assert!(!serde_json::to_string(&view).unwrap().contains("ciphertext"));
}
conformance!(
    t_managed_bridge_identity_state,
    managed_bridge_identity_state
);

fn bridge_intent(
    ws: &engram_core::traits::SessionCreateWriteSet,
) -> engram_core::types::managed_bridge::ManagedBootIntent {
    use engram_core::types::{managed_bridge::*, managed_create::digest};
    let c = ws.managed_creation.as_ref().unwrap();
    let request = managed_boot_request(ws, HostId::new());
    let base = match request.cold.disk.source {
        engram_core::types::managed_cold::ManagedColdSource::FreshImage { base_manifest } => {
            base_manifest
        }
        _ => unreachable!(),
    };
    ManagedBootIntent {
        query: ManagedCreationQuery {
            identity: c.identity.clone(),
            native_version: c.native.version,
            native_digest: c.native.digest.clone(),
        },
        intent_id: uuid::Uuid::new_v4().to_string(),
        revision: 1,
        selection: ManagedBootSelection {
            launch: ManagedHarnessLaunch {
                descriptor: engram_core::types::harness::HarnessDescriptor {
                    name: "claude".into(),
                    ..Default::default()
                },
                workdir: None,
            },
            image: ws.spec.image.clone(),
            image_digest: digest(b"approved image"),
            base_manifest: base,
            aux_ro_drives: request.cold.aux_ro_drives,
            vcpus: 1,
            memory_mib: 128,
            disk_gib: 1,
        },
        sandbox_id: engram_core::SandboxId::new(),
        binding_epoch: 1,
        disk_manifest: engram_core::types::ManifestRef::new(),
        recovery: None,
        host_id: None,
        assets: None,
        completed: false,
    }
}
async fn managed_bridge_intent_cas_pins_and_gate(ctx: &Ctx) {
    use engram_core::types::managed_bridge::*;
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    let mut ws = managed_creation_ws(SessionId::new());
    let i = bridge_intent(&ws);
    ws.managed_boot_selection = Some(i.selection.clone());
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    let mut wrong_query = i.query.clone();
    wrong_query.native_digest = engram_core::types::managed_create::digest(b"other native");
    assert!(ctx
        .meta
        .read_managed_boot_selection(&wrong_query)
        .await
        .is_err());
    assert_eq!(
        ctx.meta
            .read_managed_boot_selection(&i.query)
            .await
            .unwrap(),
        i.selection
    );
    // Lost reserve reply uses the immutable selected inputs; a new catalog value cannot replace them.
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    let mut changed_selection = ws.clone();
    changed_selection
        .managed_boot_selection
        .as_mut()
        .unwrap()
        .base_manifest = engram_core::types::ManifestRef::new();
    assert!(ctx
        .meta
        .reserve_and_persist_create(changed_selection, &[], 0)
        .await
        .is_err());
    let mut changed = i.clone();
    changed.intent_id = uuid::Uuid::new_v4().to_string();
    changed.disk_manifest = engram_core::types::ManifestRef::new();
    changed.sandbox_id = engram_core::SandboxId::new();
    let (a, b) = tokio::join!(
        ctx.meta.begin_managed_boot_intent(i.clone()),
        ctx.meta.begin_managed_boot_intent(changed)
    );
    let a = a.unwrap();
    assert_eq!(a, b.unwrap());
    assert_eq!(
        ctx.meta
            .read_managed_boot_intent(&i.query, "initial")
            .await
            .unwrap(),
        Some(a.clone())
    );
    assert_eq!(
        ctx.meta.list_managed_boot_intents(None, 10).await.unwrap(),
        vec![a.clone()]
    );
    let refs = ctx.meta.list_managed_disk_manifests().await.unwrap();
    assert!(refs.contains(&a.selection.base_manifest));
    assert!(refs.contains(&a.disk_manifest));
    let pins = ctx.meta.bundle_pin_set().await.unwrap();
    for d in &a.selection.aux_ro_drives {
        assert!(pins
            .iter()
            .any(|p| p.drive_id == d.drive_id && Some(&p.sha256) == d.sha256.as_ref()));
    }
    assert_eq!(
        ctx.meta
            .read_managed_creation_state(&i.query)
            .await
            .unwrap()
            .state,
        ManagedCreationPhase::Preparing
    );
    assert!(ctx
        .meta
        .advance_managed_boot_intent(&a.intent_id, a.revision, ManagedIntentAdvance::Complete)
        .await
        .is_err());
    let host = HostId::new();
    let full = HostId::new();
    for (id, capacity) in [(full, 64), (host, 1024)] {
        ctx.meta
            .upsert_host(host_record(id, "bridge-candidate", ctx.clock.now_utc()))
            .await
            .unwrap();
        let mut heartbeat = heartbeat_fixture();
        heartbeat.utilization.allocatable_mib = capacity;
        ctx.meta.touch_host_heartbeat(id, heartbeat).await.unwrap();
    }
    assert!(
        ctx.meta
            .advance_managed_boot_intent(
                &a.intent_id,
                a.revision,
                ManagedIntentAdvance::SelectHost(full)
            )
            .await
            .is_err(),
        "full candidate must not become pinned"
    );
    let cordoned = HostId::new();
    ctx.meta
        .upsert_host(host_record(cordoned, "cordoned-host", ctx.clock.now_utc()))
        .await
        .unwrap();
    let mut heartbeat = heartbeat_fixture();
    heartbeat.utilization.allocatable_mib = 1024;
    ctx.meta
        .touch_host_heartbeat(cordoned, heartbeat)
        .await
        .unwrap();
    ctx.meta
        .set_host_cordon(
            cordoned,
            Some(engram_core::types::host::CordonOwner::Admin),
            Some("capacity fixture"),
        )
        .await
        .unwrap();
    assert!(
        ctx.meta
            .advance_managed_boot_intent(
                &a.intent_id,
                a.revision,
                ManagedIntentAdvance::SelectHost(cordoned)
            )
            .await
            .is_err(),
        "held creation must reject a cordoned host"
    );
    let mut heartbeat = heartbeat_fixture();
    heartbeat.utilization.allocatable_mib = 1024;
    ctx.meta
        .touch_host_heartbeat(host, heartbeat)
        .await
        .unwrap();
    let (x, y) = tokio::join!(
        ctx.meta.advance_managed_boot_intent(
            &a.intent_id,
            a.revision,
            ManagedIntentAdvance::SelectHost(host)
        ),
        ctx.meta.advance_managed_boot_intent(
            &a.intent_id,
            a.revision,
            ManagedIntentAdvance::SelectHost(host)
        )
    );
    assert_eq!(usize::from(x.is_ok()) + usize::from(y.is_ok()), 1);
    let mut next = ctx
        .meta
        .read_managed_boot_intent(&i.query, "initial")
        .await
        .unwrap()
        .unwrap();
    let req = next.assets_request().unwrap();
    let receipt = engram_core::types::managed_assets::ManagedColdAssetsReceipt {
        request: req.clone(),
        host_incarnation: "fixture-incarnation".into(),
        backend: engram_core::types::managed_assets::ManagedColdBackend::Firecracker,
        kernel_sha256: "c".repeat(64),
        disk_sha256: "d".repeat(64),
        disk_size_bytes: 4096,
    };
    let mut wrong = receipt.clone();
    wrong.request.disk_manifest = engram_core::types::ManifestRef::new();
    assert!(ctx
        .meta
        .advance_managed_boot_intent(
            &next.intent_id,
            next.revision,
            ManagedIntentAdvance::Assets(Box::new(wrong))
        )
        .await
        .is_err());
    next = ctx
        .meta
        .advance_managed_boot_intent(
            &next.intent_id,
            next.revision,
            ManagedIntentAdvance::Assets(Box::new(receipt.clone())),
        )
        .await
        .unwrap();
    ctx.meta
        .set_host_cordon(
            host,
            Some(engram_core::types::host::CordonOwner::Admin),
            Some("fixture"),
        )
        .await
        .unwrap();
    let mut heartbeat = heartbeat_fixture();
    heartbeat.utilization.allocatable_mib = 1024;
    ctx.meta
        .touch_host_heartbeat(full, heartbeat)
        .await
        .unwrap();
    let stale = next.clone();
    next = ctx
        .meta
        .advance_managed_boot_intent(
            &next.intent_id,
            next.revision,
            ManagedIntentAdvance::SelectHost(full),
        )
        .await
        .unwrap();
    assert_eq!(next.sandbox_id, a.sandbox_id);
    assert_eq!(next.disk_manifest, a.disk_manifest);
    assert!(next.assets.is_none());
    assert!(ctx
        .meta
        .advance_managed_boot_intent(
            &next.intent_id,
            stale.revision,
            ManagedIntentAdvance::Assets(Box::new(receipt.clone()))
        )
        .await
        .is_err());
    assert!(ctx
        .meta
        .advance_managed_boot_intent(
            &next.intent_id,
            next.revision,
            ManagedIntentAdvance::Assets(Box::new(receipt))
        )
        .await
        .is_err());
    // Actual publication stage closes the shared gate before any further intent CAS.
    let p = ctx.meta.read_operator_publication().await.unwrap();
    let g = p.published.unwrap();
    ctx.meta
        .stage_operator_publication(Some(g.generation), operator_candidate())
        .await
        .unwrap();
    assert!(ctx
        .meta
        .advance_managed_boot_intent(
            &next.intent_id,
            next.revision,
            ManagedIntentAdvance::Complete
        )
        .await
        .is_err());
    let mut another = bridge_intent(&ws);
    another.query = i.query.clone();
    assert!(ctx.meta.begin_managed_boot_intent(another).await.is_err());
}
conformance!(
    t_managed_bridge_intent_cas_pins_and_gate,
    managed_bridge_intent_cas_pins_and_gate
);

async fn managed_bridge_detached_retired_source_can_capture(ctx: &Ctx) {
    use engram_core::types::{managed_boot::*, managed_create::digest};
    let (_, row) = managed_boot_prepared_fixture(ctx).await;
    let key = &row.request.key;
    let receipt = ManagedBootRetiredReceipt {
        prepared: row.prepared.clone().unwrap(),
        retained_policy: row.request.bootstrap_policy.clone(),
        receipt_id: digest(b"retained source"),
    };
    ctx.meta
        .advance_managed_boot(
            key,
            row.revision,
            ManagedBootAdvance::Retired(Box::new(receipt)),
        )
        .await
        .unwrap();
    ctx.meta
        .transition_session(
            key.creation.session_id,
            SessionState::Idle,
            BindingDisposition::Detach,
        )
        .await
        .unwrap();
    let retained = ctx
        .meta
        .read_managed_boot(key)
        .await
        .expect("permanent exact source retirement survives detach");
    assert_eq!(retained.phase, ManagedBootPhase::Interrupted);
    assert_eq!(
        ctx.meta
            .managed_boot_open(key.creation.session_id)
            .await
            .unwrap(),
        Some(false)
    );
    let request = ManagedCaptureRequest {
        key: key.clone(),
        capture_id: SnapshotId::new(),
    };
    assert!(ctx
        .meta
        .reserve_managed_capture(&request)
        .await
        .unwrap()
        .is_none());
    let mut authority = ManagedCaptureAuthority {
        version: 1,
        request: request.clone(),
        host_incarnation: row.prepared.unwrap().host_incarnation,
        disk_manifest: request.disk_manifest(),
        disk_sha256: "d".repeat(64),
        disk_size_bytes: 4096,
        image: row.request.cold.image.clone(),
        kernel_sha256: row.request.cold.kernel_sha256.clone(),
        aux_ro_drives: row.request.cold.aux_ro_drives.clone(),
        consistency: ManagedDiskConsistency::CrashConsistentDiskCutV1,
        source_state: ManagedCapturedSourceState::Destroyed,
        record_digest: String::new(),
    };
    authority.record_digest = authority.digest().unwrap();
    ctx.meta.record_managed_capture(&authority).await.unwrap();
    assert_eq!(
        ctx.meta.reserve_managed_capture(&request).await.unwrap(),
        Some(authority.clone())
    );
    let mut next = row.request.clone();
    next.key.context.target.binding_epoch = 2;
    next.key.context.target.sandbox_id = engram_core::SandboxId::new();
    next.key.boot_attempt.push_str("-recovered");
    next.cold.boot_attempt = next.key.boot_attempt.clone();
    next.cold.sandbox_id = next.key.context.target.sandbox_id;
    next.cold.disk.manifest = authority.disk_manifest;
    next.cold.disk.sha256 = authority.disk_sha256.clone();
    next.cold.disk.source = engram_core::types::managed_cold::ManagedColdSource::Capture {
        capture_id: request.capture_id,
        session_id: key.creation.session_id,
        sandbox_id: key.context.target.sandbox_id,
        binding_epoch: 1,
        record_digest: authority.record_digest.clone(),
    };
    let mut spec: engram_core::types::sandbox::SandboxSpec =
        serde_json::from_str(&next.sandbox_spec_json).unwrap();
    spec.rootfs_manifest = Some(authority.disk_manifest);
    next.sandbox_spec_json = serde_json::to_string(&spec).unwrap();
    next.capture_authority = Some(authority.clone());
    ctx.meta.claim_managed_boot(next.clone()).await.unwrap();
    assert!(
        ctx.meta.read_managed_boot(key).await.is_err(),
        "retained old proof cannot become current target authority"
    );
    assert_eq!(
        ctx.meta.reserve_managed_capture(&request).await.unwrap(),
        Some(authority)
    );
    assert_eq!(
        ctx.meta.read_managed_boot(&next.key).await.unwrap().phase,
        ManagedBootPhase::Claimed
    );
    let (_, unknown) = managed_boot_prepared_fixture(ctx).await;
    ctx.meta
        .advance_managed_boot(
            &unknown.request.key,
            unknown.revision,
            ManagedBootAdvance::Interrupt,
        )
        .await
        .unwrap();
    ctx.meta
        .transition_session(
            unknown.request.key.creation.session_id,
            SessionState::Idle,
            BindingDisposition::Detach,
        )
        .await
        .unwrap();
    assert!(
        ctx.meta
            .read_managed_boot(&unknown.request.key)
            .await
            .is_err(),
        "interruption alone is not permanent source proof"
    );
}
conformance!(
    t_managed_bridge_detached_retired_source_can_capture,
    managed_bridge_detached_retired_source_can_capture
);

async fn managed_bridge_claim_reconcile_and_recovery(ctx: &Ctx) {
    use engram_core::types::{
        managed_assets::*, managed_boot::*, managed_bridge::*, managed_cold::ManagedColdSource,
        managed_create::digest,
    };
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    let mut ws = managed_creation_ws(SessionId::new());
    let mut i = bridge_intent(&ws);
    ws.managed_boot_selection = Some(i.selection.clone());
    ctx.meta
        .reserve_and_persist_create(ws.clone(), &[], 0)
        .await
        .unwrap();
    let host = HostId::new();
    ctx.meta
        .upsert_host(host_record(host, "bridge-host", ctx.clock.now_utc()))
        .await
        .unwrap();
    let mut request = managed_boot_request(&ws, host);
    assert!(
        ctx.meta.claim_managed_boot(request.clone()).await.is_err(),
        "selected creation cannot bypass durable intent"
    );
    i = ctx.meta.begin_managed_boot_intent(i).await.unwrap();
    i = ctx
        .meta
        .advance_managed_boot_intent(
            &i.intent_id,
            i.revision,
            ManagedIntentAdvance::SelectHost(host),
        )
        .await
        .unwrap();
    let assets = ManagedColdAssetsReceipt {
        request: i.assets_request().unwrap(),
        host_incarnation: "asset-owner".into(),
        backend: ManagedColdBackend::Firecracker,
        kernel_sha256: "c".repeat(64),
        disk_sha256: "d".repeat(64),
        disk_size_bytes: 4096,
    };
    i = ctx
        .meta
        .advance_managed_boot_intent(
            &i.intent_id,
            i.revision,
            ManagedIntentAdvance::Assets(Box::new(assets.clone())),
        )
        .await
        .unwrap();
    request.key.boot_attempt = i.intent_id.clone();
    request.key.context.target.sandbox_id = i.sandbox_id;
    request.cold.boot_attempt = i.intent_id.clone();
    request.cold.sandbox_id = i.sandbox_id;
    request.cold.disk.manifest = i.disk_manifest;
    request.cold.disk.sha256 = assets.disk_sha256;
    request.cold.disk.source = ManagedColdSource::FreshImage {
        base_manifest: i.selection.base_manifest,
    };
    let mut spec: engram_core::types::sandbox::SandboxSpec =
        serde_json::from_str(&request.sandbox_spec_json).unwrap();
    spec.rootfs_manifest = Some(i.disk_manifest);
    spec.memory.max_mib = i.selection.memory_mib;
    request.sandbox_spec_json = serde_json::to_string(&spec).unwrap();
    let mut wrong = request.clone();
    wrong.cold.disk.sha256 = "e".repeat(64);
    assert!(ctx.meta.claim_managed_boot(wrong).await.is_err());
    let row = ctx.meta.claim_managed_boot(request.clone()).await.unwrap();
    let alternative = HostId::new();
    ctx.meta
        .upsert_host(host_record(
            alternative,
            "alternative-host",
            ctx.clock.now_utc(),
        ))
        .await
        .unwrap();
    assert!(
        ctx.meta
            .advance_managed_boot_intent(
                &i.intent_id,
                i.revision,
                ManagedIntentAdvance::SelectHost(alternative)
            )
            .await
            .is_err(),
        "claim fences relocation before completion"
    );
    // Commit succeeded but the caller lost its reply: exact retry returns the same owner.
    assert_eq!(
        serde_json::to_value(ctx.meta.claim_managed_boot(request.clone()).await.unwrap()).unwrap(),
        serde_json::to_value(&row).unwrap()
    );
    let prepared = ManagedBootPreparedReceipt {
        request: request.clone(),
        host_incarnation: "asset-owner".into(),
        network_identity: digest(b"network"),
        guest_ip: "192.0.2.2".parse().unwrap(),
        receipt_id: digest(b"prepared"),
    };
    let mut wrong = prepared.clone();
    wrong.host_incarnation = "restarted-host".into();
    assert!(ctx
        .meta
        .advance_managed_boot(
            &request.key,
            row.revision,
            ManagedBootAdvance::Prepared(Box::new(wrong))
        )
        .await
        .is_err());
    let row = ctx
        .meta
        .advance_managed_boot(
            &request.key,
            row.revision,
            ManagedBootAdvance::Prepared(Box::new(prepared)),
        )
        .await
        .unwrap();
    i = ctx
        .meta
        .advance_managed_boot_intent(&i.intent_id, i.revision, ManagedIntentAdvance::Complete)
        .await
        .unwrap();
    assert!(i.completed);
    assert!(ctx
        .meta
        .list_managed_boot_intents(None, 10)
        .await
        .unwrap()
        .is_empty());
    let capture_id = SnapshotId::new();
    let mut recovery = ManagedBootIntent {
        query: i.query.clone(),
        intent_id: uuid::Uuid::new_v4().to_string(),
        revision: 1,
        selection: i.selection.clone(),
        sandbox_id: engram_core::SandboxId::new(),
        binding_epoch: 2,
        disk_manifest: engram_core::types::ManifestRef {
            manifest_id: capture_id.as_uuid(),
            version: 1,
        },
        recovery: Some(ManagedRecoveryIntent {
            recovery_id: "recovery-one".into(),
            source: request.key.clone(),
            capture_id,
        }),
        host_id: None,
        assets: None,
        completed: false,
    };
    let mut substituted = recovery.clone();
    substituted
        .selection
        .launch
        .descriptor
        .args
        .push("changed-argument".into());
    assert!(ctx
        .meta
        .begin_managed_boot_intent(substituted)
        .await
        .is_err());
    recovery = ctx.meta.begin_managed_boot_intent(recovery).await.unwrap();
    assert_eq!(
        ctx.meta
            .read_managed_creation_state(&i.query)
            .await
            .unwrap()
            .state,
        ManagedCreationPhase::Recovering
    );
    let mut retry = recovery.clone();
    retry.intent_id = uuid::Uuid::new_v4().to_string();
    retry.sandbox_id = engram_core::SandboxId::new();
    assert_eq!(
        ctx.meta.begin_managed_boot_intent(retry).await.unwrap(),
        recovery
    );
    let mut competing = recovery.clone();
    competing.intent_id = uuid::Uuid::new_v4().to_string();
    competing.recovery.as_mut().unwrap().recovery_id = "other-recovery".into();
    assert!(matches!(
        ctx.meta.begin_managed_boot_intent(competing).await,
        Err(engram_core::MetaError::Conflict(_))
    ));
    assert!(ctx
        .meta
        .list_managed_disk_manifests()
        .await
        .unwrap()
        .contains(&recovery.disk_manifest));
    assert_eq!(
        serde_json::to_value(ctx.meta.read_managed_boot(&request.key).await.unwrap()).unwrap(),
        serde_json::to_value(&row).unwrap(),
        "intent does not itself interrupt a guest"
    );
    ctx.meta
        .advance_managed_boot(&request.key, row.revision, ManagedBootAdvance::Interrupt)
        .await
        .unwrap();
    ctx.meta
        .reserve_managed_capture(&ManagedCaptureRequest {
            key: request.key.clone(),
            capture_id,
        })
        .await
        .unwrap();
    ctx.meta
        .transition_session(
            ws.session_id,
            SessionState::Failed,
            BindingDisposition::Detach,
        )
        .await
        .unwrap();
    assert!(ctx
        .meta
        .advance_managed_boot_intent(
            &recovery.intent_id,
            recovery.revision,
            ManagedIntentAdvance::SelectHost(host)
        )
        .await
        .is_err());
    assert_eq!(
        ctx.meta
            .read_managed_creation_state(&i.query)
            .await
            .unwrap()
            .state,
        ManagedCreationPhase::Terminal
    );
    let history = managed_history(ctx, ws.session_id).await;
    ctx.meta
        .set_host_status(host, HostStatus::Dead)
        .await
        .unwrap();
    assert_eq!(
        ctx.meta.delete_host(host).await.unwrap(),
        engram_core::types::host::DeleteHostOutcome::Deleted
    );
    assert!(ctx.meta.get_host(host).await.unwrap().is_none());
    assert!(matches!(
        ctx.meta.claim_managed_boot(request.clone()).await,
        Err(MetaError::NotFound)
    ));
    assert_eq!(managed_history(ctx, ws.session_id).await, history);
    assert_eq!(
        ctx.meta.managed_sandbox_open(i.sandbox_id).await.unwrap(),
        Some(false)
    );
    let mut held = managed_creation_ws(SessionId::new());
    held.spec.image = ws.spec.image.clone();
    ctx.meta
        .reserve_and_persist_create(held.clone(), &[], 0)
        .await
        .unwrap();
    assert!(ctx
        .meta
        .claim_managed_boot(managed_boot_request(&held, host))
        .await
        .is_err());
    assert!(ctx
        .meta
        .get_managed_boot(&held.managed_creation.unwrap().identity)
        .await
        .unwrap()
        .is_none());
}
conformance!(
    t_managed_bridge_claim_reconcile_and_recovery,
    managed_bridge_claim_reconcile_and_recovery
);

async fn managed_history(ctx: &Ctx, sid: SessionId) -> serde_json::Value {
    if let Some(sim) = &ctx.sim {
        sim.with_db(|db| serde_json::json!({
            "boot": db.managed_boots.get(&sid),
            "captures": db.managed_captures.values().filter(|(r, _)| r.key.creation.session_id == sid).collect::<Vec<_>>(),
            "intents": db.managed_boot_intents.values().filter(|i| i.query.identity.session_id == sid).collect::<Vec<_>>(),
            "selection": db.managed_boot_selections.get(&sid),
        }))
    } else {
        sqlx::query_scalar("SELECT jsonb_build_object('boot',(SELECT record FROM session_managed_boots WHERE session_id=$1),'captures',(SELECT jsonb_agg(jsonb_build_array(request,authority) ORDER BY capture_id) FROM session_managed_captures WHERE session_id=$1),'intents',(SELECT jsonb_agg(record ORDER BY intent_id) FROM session_managed_boot_intents WHERE session_id=$1),'selection',(SELECT selection FROM session_managed_boot_selections WHERE session_id=$1))")
            .bind(sid.as_uuid()).fetch_one(ctx._pg.as_ref().unwrap().store.pool()).await.unwrap()
    }
}

async fn wait_for_placement_lock(db: &engram_testkit::pg::TestDb, advisory: bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let waiting: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND CASE WHEN $1 THEN wait_event='advisory' ELSE query LIKE '%hosts%' END)")
                .bind(advisory).fetch_one(db.store.pool()).await.unwrap();
            if waiting { return; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("placement did not reach its lock barrier");
}

async fn managed_placement_and_policy_child(ctx: &Ctx, claim: bool) {
    use engram_core::types::managed_bridge::*;
    engram_testkit::operator::publish_empty(ctx.meta.as_ref()).await;
    let host = HostId::new();
    ctx.meta
        .upsert_host(host_record(
            host,
            &format!("placement-{claim}"),
            ctx.clock.now_utc(),
        ))
        .await
        .unwrap();
    let mut heartbeat = heartbeat_fixture();
    heartbeat.utilization.allocatable_mib = 1024;
    ctx.meta
        .touch_host_heartbeat(host, heartbeat)
        .await
        .unwrap();
    let mut parent = managed_creation_ws(SessionId::new());
    let intent = bridge_intent(&parent);
    if !claim {
        parent.managed_boot_selection = Some(intent.selection.clone());
    }
    ctx.meta
        .reserve_and_persist_create(parent.clone(), &[], 0)
        .await
        .unwrap();
    if !claim {
        ctx.meta
            .begin_managed_boot_intent(intent.clone())
            .await
            .unwrap();
    }
    let request = managed_boot_request(&parent, host);
    managed_operator_gate_fixture(ctx, &request.key, true).await;
    let mut child = managed_creation_ws(SessionId::new());
    child.managed_creation = None;
    child.mcp_policy.as_mut().unwrap().parent_session_id = Some(parent.session_id);
    let child_id = child.session_id;
    let mut barrier = None;
    if let Some(db) = &ctx._pg {
        // The child holds its host row before it can lock the policy parent.
        let trigger = format!("CREATE OR REPLACE FUNCTION wait_policy_child() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='{}'::uuid THEN PERFORM pg_advisory_xact_lock(80402); END IF; RETURN NEW; END; $$", child_id);
        sqlx::query(&trigger)
            .execute(db.store.pool())
            .await
            .unwrap();
        sqlx::query("CREATE TRIGGER wait_policy_child BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION wait_policy_child()")
            .execute(db.store.pool()).await.unwrap();
        let mut tx = db.store.pool().begin().await.unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(80402)")
            .execute(&mut *tx)
            .await
            .unwrap();
        barrier = Some(tx);
    }
    let child_meta = ctx.meta.clone();
    let child_task = tokio::spawn(async move {
        child_meta
            .reserve_and_persist_create(child, &[host], 0)
            .await
    });
    if let Some(db) = &ctx._pg {
        wait_for_placement_lock(db, true).await;
    }
    let retry = request.clone();
    let parent_meta = ctx.meta.clone();
    let parent_task = tokio::spawn(async move {
        if claim {
            parent_meta.claim_managed_boot(request).await.map(|_| ())
        } else {
            parent_meta
                .advance_managed_boot_intent(
                    &intent.intent_id,
                    intent.revision,
                    ManagedIntentAdvance::SelectHost(host),
                )
                .await
                .map(|_| ())
        }
    });
    if let Some(db) = &ctx._pg {
        wait_for_placement_lock(db, false).await;
    }
    if let Some(tx) = barrier {
        tx.commit().await.unwrap();
    }
    let (child_result, parent_result) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(child_task, parent_task)
    })
    .await
    .expect("placement operations did not complete");
    assert!(
        child_result.as_ref().unwrap().is_ok(),
        "policy child creation failed: {child_result:?}"
    );
    assert!(
        parent_result.as_ref().unwrap().is_ok(),
        "managed placement failed: {parent_result:?}"
    );
    assert_eq!(
        ctx.meta.get_session(child_id).await.unwrap().host_id,
        Some(host)
    );
    if claim {
        assert_eq!(
            ctx.meta.per_host_reserved().await.unwrap()[&host].mem_mib,
            1024
        );
        assert!(
            ctx.meta.claim_managed_boot(retry).await.is_ok(),
            "an exact retry needs no extra capacity"
        );
    }
    if let Some(db) = &ctx._pg {
        sqlx::query("DROP TRIGGER wait_policy_child ON sessions")
            .execute(db.store.pool())
            .await
            .unwrap();
    }
}
async fn managed_placement_and_policy_child_do_not_deadlock(ctx: &Ctx) {
    managed_placement_and_policy_child(ctx, false).await;
}
async fn managed_claim_and_policy_child_do_not_deadlock(ctx: &Ctx) {
    managed_placement_and_policy_child(ctx, true).await;
}

conformance!(
    t_managed_placement_and_policy_child_do_not_deadlock,
    managed_placement_and_policy_child_do_not_deadlock
);

conformance!(
    t_managed_claim_and_policy_child_do_not_deadlock,
    managed_claim_and_policy_child_do_not_deadlock
);

async fn teleport_and_ordinary_policy_child(ctx: &Ctx, commit: bool) {
    use engram_core::traits::CreateDisposition;
    use engram_core::types::teleport::*;

    let source = HostId::new();
    let dest = HostId::new();
    for host in [source, dest] {
        ctx.meta
            .upsert_host(host_record(host, "policy-teleport", ctx.clock.now_utc()))
            .await
            .unwrap();
        let mut heartbeat = heartbeat_fixture();
        heartbeat.utilization.allocatable_mib = 4096;
        ctx.meta
            .touch_host_heartbeat(host, heartbeat)
            .await
            .unwrap();
    }
    let mut parent = managed_creation_ws(SessionId::new());
    parent.managed_creation = None;
    assert_eq!(
        ctx.meta
            .reserve_and_persist_create(parent.clone(), &[source], 0)
            .await
            .unwrap(),
        CreateDisposition::Placed(source)
    );
    assert_eq!(
        ctx.meta.managed_boot_open(parent.session_id).await.unwrap(),
        None
    );
    let policy = ctx
        .meta
        .read_mcp_write_policy(parent.session_id)
        .await
        .unwrap();
    assert_eq!(
        policy.write_eligibility,
        engram_core::types::mcp_policy::WriteEligibility::ReadOnly
    );
    ctx.meta
        .transition_session_created(parent.session_id, engram_core::SandboxId::new())
        .await
        .unwrap();
    ctx.meta
        .transition_session(
            parent.session_id,
            SessionState::Active,
            BindingDisposition::Retain,
        )
        .await
        .unwrap();
    let mut child = managed_creation_ws(SessionId::new());
    child.managed_creation = None;
    child.mcp_policy.as_mut().unwrap().parent_session_id = Some(parent.session_id);
    let child_id = child.session_id;
    let request = TeleportAdmitRequest {
        id: engram_core::TeleportId::new(),
        session_id: parent.session_id,
        reason: TeleportReason::Ui,
        epoch: 0,
        candidates: vec![source, dest],
        pinned_dest: Some(dest),
        mem_budget_mib: parent.mem_budget_mib,
        cpu_budget_vcpus: i64::from(parent.cpu_budget_vcpus),
        max_open_per_dest: 1,
        kind: TeleportKind::Live,
    };
    if commit {
        admit_teleport(ctx, request.clone()).await;
        for (from, to, patch) in [
            (
                TeleportPhase::Admitted,
                TeleportPhase::Captured,
                TeleportPatch::default(),
            ),
            (
                TeleportPhase::Captured,
                TeleportPhase::Restored,
                TeleportPatch {
                    dest_sandbox_id: Some(engram_core::SandboxId::new()),
                    ..Default::default()
                },
            ),
        ] {
            assert!(ctx
                .meta
                .teleport_advance(request.id, from, to, patch, 0)
                .await
                .unwrap());
        }
    }
    let mut barrier = None;
    if let Some(db) = &ctx._pg {
        // Pause the real create method after it locks H, before policy ancestry P.
        let trigger = format!("CREATE FUNCTION wait_teleport_policy_child() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='{}'::uuid THEN PERFORM pg_advisory_xact_lock(80403); END IF; RETURN NEW; END; $$", child_id);
        sqlx::query(&trigger)
            .execute(db.store.pool())
            .await
            .unwrap();
        sqlx::query("CREATE TRIGGER wait_teleport_policy_child BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION wait_teleport_policy_child()")
            .execute(db.store.pool()).await.unwrap();
        let mut tx = db.store.pool().begin().await.unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(80403)")
            .execute(&mut *tx)
            .await
            .unwrap();
        barrier = Some(tx);
    }
    let child_meta = ctx.meta.clone();
    let child_task = tokio::spawn(async move {
        child_meta
            .reserve_and_persist_create(child, &[dest], 0)
            .await
    });
    if let Some(db) = &ctx._pg {
        wait_for_placement_lock(db, true).await;
    }
    let parent_meta = ctx.meta.clone();
    let mut parent_task = tokio::spawn(async move {
        if commit {
            assert!(parent_meta.teleport_commit(request.id, 0).await?.is_some());
            Ok(None)
        } else {
            parent_meta.teleport_admit(request).await.map(Some)
        }
    });
    let completed_parent = if commit {
        // FK checks can finish while a placement writer still holds the host.
        Some(
            tokio::time::timeout(Duration::from_secs(5), &mut parent_task)
                .await
                .expect("teleport commit blocked behind child placement"),
        )
    } else {
        if let Some(db) = &ctx._pg {
            wait_for_placement_lock(db, false).await;
        }
        None
    };
    if let Some(tx) = barrier {
        tx.commit().await.unwrap();
    }
    let child_result = tokio::time::timeout(Duration::from_secs(5), child_task)
        .await
        .expect("policy child did not complete");
    let parent_result = match completed_parent {
        Some(result) => result,
        None => tokio::time::timeout(Duration::from_secs(5), parent_task)
            .await
            .expect("teleport admission did not complete"),
    };
    assert_eq!(
        child_result.unwrap().unwrap(),
        CreateDisposition::Placed(dest)
    );
    let parent_result = parent_result
        .unwrap()
        .expect("ordinary policy-parent teleport failed");
    if let Some(parent_result) = parent_result {
        let TeleportAdmitOutcome::Admitted(row) = parent_result else {
            panic!("teleport refused: {parent_result:?}")
        };
        assert_eq!(row.source_host_id, source);
        assert_eq!(row.dest_host_id, dest);
    } else {
        assert_eq!(
            ctx.meta
                .get_session(parent.session_id)
                .await
                .unwrap()
                .host_id,
            Some(dest)
        );
    }
    assert_eq!(
        ctx.meta.get_session(child_id).await.unwrap().host_id,
        Some(dest)
    );
    assert_eq!(
        ctx.meta.per_host_reserved().await.unwrap()[&dest].mem_mib,
        1024
    );
    if let Some(db) = &ctx._pg {
        sqlx::query("DROP TRIGGER wait_teleport_policy_child ON sessions")
            .execute(db.store.pool())
            .await
            .unwrap();
        sqlx::query("DROP FUNCTION wait_teleport_policy_child()")
            .execute(db.store.pool())
            .await
            .unwrap();
    }
}

async fn teleport_and_ordinary_policy_child_do_not_deadlock(ctx: &Ctx) {
    teleport_and_ordinary_policy_child(ctx, false).await;
}
async fn teleport_commit_and_ordinary_policy_child_do_not_deadlock(ctx: &Ctx) {
    teleport_and_ordinary_policy_child(ctx, true).await;
}

async fn teleport_destination_refusals_preserve_session_precedence(ctx: &Ctx) {
    use engram_core::types::teleport::*;
    let mut request = teleport_admission_fixture(ctx).await;
    let dest = request.candidates[1];
    request.pinned_dest = Some(HostId::new());
    assert!(matches!(
        ctx.meta.teleport_admit(request.clone()).await.unwrap(),
        TeleportAdmitOutcome::NoFit
    ));
    let mut missing_session = request.clone();
    missing_session.session_id = SessionId::new();
    assert!(matches!(
        ctx.meta.teleport_admit(missing_session).await.unwrap(),
        TeleportAdmitOutcome::Fenced
    ));
    let mut stale = request.clone();
    stale.epoch += 1;
    assert!(matches!(
        ctx.meta.teleport_admit(stale).await.unwrap(),
        TeleportAdmitOutcome::Fenced
    ));
    assert!(ctx
        .meta
        .request_host_retirement(
            dest,
            engram_core::types::host::CordonOwner::Operator,
            "retire",
            ctx.clock.now_utc()
        )
        .await
        .unwrap());
    ctx.clock.advance(Duration::from_secs(1));
    ctx.meta
        .touch_host_heartbeat(dest, heartbeat_fixture())
        .await
        .unwrap();
    assert_eq!(
        ctx.meta
            .grant_host_retirement(dest, ctx.clock.now_utc())
            .await
            .unwrap(),
        engram_core::types::host::RetirementGrant::Granted
    );
    request.pinned_dest = Some(dest);
    assert!(matches!(
        ctx.meta.teleport_admit(request.clone()).await.unwrap(),
        TeleportAdmitOutcome::NoFit
    ));
    ctx.meta
        .transition_session(
            request.session_id,
            SessionState::Evicting,
            BindingDisposition::Retain,
        )
        .await
        .unwrap();
    assert!(matches!(
        ctx.meta.teleport_admit(request.clone()).await.unwrap(),
        TeleportAdmitOutcome::SessionNotActive(SessionState::Evicting)
    ));
    request.epoch += 1;
    assert!(matches!(
        ctx.meta.teleport_admit(request).await.unwrap(),
        TeleportAdmitOutcome::Fenced
    ));
    let mut open = teleport_admission_fixture(ctx).await;
    admit_teleport(ctx, open.clone()).await;
    open.pinned_dest = Some(HostId::new());
    assert!(matches!(
        ctx.meta.teleport_admit(open).await,
        Err(MetaError::Conflict(_))
    ));
}

conformance!(
    t_teleport_and_ordinary_policy_child_do_not_deadlock,
    teleport_and_ordinary_policy_child_do_not_deadlock
);
conformance!(
    t_teleport_destination_refusals_preserve_session_precedence,
    teleport_destination_refusals_preserve_session_precedence
);

conformance!(
    t_teleport_commit_and_ordinary_policy_child_do_not_deadlock,
    teleport_commit_and_ordinary_policy_child_do_not_deadlock
);

/// The idle scan's `quiet_since`: a trailing run of one re-announced
/// harness state counts from the run's first event, any other newest
/// event counts from itself, and a session with no events counts from
/// its creation. Only Active, bound sessions are listed.
async fn idle_scan_quiet_since(ctx: &Ctx) {
    let meta = &ctx.meta;
    let id = meta.create_session(spec("conf:idle-scan")).await.unwrap();
    meta.transition_session_created(id, engram_core::SandboxId::new())
        .await
        .unwrap();
    meta.transition_session(id, SessionState::Active, BindingDisposition::Retain)
        .await
        .unwrap();
    let candidate = || async {
        let all = meta.list_idle_scan_candidates(300, 28_800).await.unwrap();
        let mine: Vec<_> = all.into_iter().filter(|c| c.session_id == id).collect();
        assert_eq!(mine.len(), 1, "an Active, bound session is listed once");
        let c = mine.into_iter().next().unwrap();
        (c.quiet_since, c.last_event_kind)
    };
    let created_at = meta.get_session(id).await.unwrap().created_at;
    assert_eq!(candidate().await, (created_at, None));

    let append = |kind: &'static str| async move {
        ctx.clock.advance(Duration::from_secs(60));
        meta.append_session_event(id, kind, serde_json::json!({}))
            .await
            .unwrap();
        ctx.clock.now_utc()
    };
    let completed = append("run_completed").await;
    assert_eq!(candidate().await, (completed, Some("run_completed".into())));

    let first_idle = append("harness_idle").await;
    for _ in 0..3 {
        append("harness_idle").await;
    }
    assert_eq!(candidate().await, (first_idle, Some("harness_idle".into())));

    let busy = append("harness_busy").await;
    assert_eq!(candidate().await, (busy, Some("harness_busy".into())));
    let idle_again = append("harness_idle").await;
    append("harness_idle").await;
    assert_eq!(candidate().await, (idle_again, Some("harness_idle".into())));

    append("agent_message").await;
    let newest = append("agent_message").await;
    assert_eq!(candidate().await, (newest, Some("agent_message".into())));

    meta.transition_session(id, SessionState::Evicting, BindingDisposition::Retain)
        .await
        .unwrap();
    assert!(meta
        .list_idle_scan_candidates(300, 28_800)
        .await
        .unwrap()
        .iter()
        .all(|c| c.session_id != id));
}
conformance!(t_idle_scan_quiet_since, super::idle_scan_quiet_since);
