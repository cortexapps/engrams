//! The chunk-GC sweep (ADR 0016 Phase C).
//!
//! One tick, under the single-writer sweep lease:
//!
//! 1. Claim the lease and read the shard cursor
//!    (`claim_chunk_gc_sweep`). A replica that loses the claim skips the
//!    tick: two pods that advance one cursor would skip shards.
//! 2. **Mark pass**: collect the pin set for as many shards from the
//!    cursor as fit `pin_set_budget_bytes`, then walk those hash-prefix
//!    shards (`chunks/sha256/<2 hex>/`), `shard_concurrency` at a time,
//!    and record each unpinned chunk as a candidate. The pass stops at a
//!    shard boundary when `mark_budget` expires, and the next tick
//!    resumes at the cursor.
//! 3. Checkpoint the cursor under the lease
//!    (`checkpoint_chunk_gc_sweep`), which also renews it, so a sweep
//!    that dies in its promote pass still advances the walk.
//! 4. **Promote pass**: delete the candidates past `grace_period` in the
//!    shards the mark pass covered, after a check against the live pin
//!    set, until the backlog clears or `promote_budget` expires.
//! 5. Persist the cursor and release the lease.
//!
//! The two passes are independent. The mark pass walks storage, and the
//! promote pass needs only the rows that an earlier tick wrote, so a
//! failure of one pass degrades the tick and does not stop the other.
//!
//! Sharding bounds the work of a tick. It stays correct because the pin
//! set holds every pinned hash of each shard it covers: only the key
//! space is partitioned.
//!
//! Each GC sweep is its own task ([`spawn_gc_loops`]), so a long chunk
//! sweep cannot delay the bundle and snapshot-blob sweeps.

use std::sync::Arc;
use std::time::Duration;

use engram_chunk_store::{
    shard_order, ChunkHash, ChunkStore, CollectSpec, Convergence, GcError, PinSet, SHARD_SPACE,
};
use engram_core::traits::{BlobStorage, MetadataStore};

use crate::state::SharedState;

/// Consecutive shards whose whole promote batch fails before the promote
/// pass stops. One is a shard's objects; two is storage.
const MAX_FAILED_SHARDS_IN_A_ROW: usize = 2;

/// Blob-storage prefix the chunk sweep walks.
const CHUNK_PREFIX: &str = "chunks/sha256/";

/// Sweep configuration, shared by the chunk, bundle and snapshot-blob
/// sweeps. [`ChunkGcConfig::from_env`] names the variable for each field.
#[derive(Clone, Debug)]
pub struct ChunkGcConfig {
    /// Whether the background loops run. The admin endpoints work in
    /// both cases.
    pub enabled: bool,
    /// Interval between background sweeps.
    pub interval: Duration,
    /// How long a candidate stays in its table before the promote pass
    /// deletes it from BlobStorage.
    pub grace_period: Duration,
    /// Fetch rounds a pin-set collect or refresh runs while the ref set
    /// keeps moving, and the restart limit of the bundle and
    /// snapshot-blob sweeps.
    pub max_restart_attempts: u32,
    /// Keys per `list_prefix_page` call in the mark pass. 1000 is the
    /// per-page maximum of GCS and S3.
    pub list_page_size: usize,
    /// Concurrent manifest fetches inside a pin-set collect. A collect
    /// reads every pinned manifest, so this sets how long it takes.
    pub pin_set_concurrency: usize,
    /// Upper limit for the pin set's estimated table bytes. The pin set
    /// covers shards from the cursor onward until its tables reach this
    /// size, so the coordinator heap does not grow with the fleet: a tick
    /// covers fewer shards instead.
    pub pin_set_budget_bytes: usize,
    /// Shards the mark pass walks at the same time. Listing dominates the
    /// mark pass, and the shards are independent.
    pub shard_concurrency: usize,
    /// Candidate rows per multi-row upsert statement in the mark pass.
    pub upsert_batch_size: usize,
    /// Time budget for one mark pass's walk, from the end of its pin-set
    /// collect. When it expires the pass stops at a shard boundary, so a
    /// sweep always ends and always moves the cursor.
    pub mark_budget: Duration,
    /// Time budget for one promote pass. A time budget, not a row limit,
    /// so a backlog drains as fast as storage deletes.
    pub promote_budget: Duration,
    /// Candidates the promote pass reads from PG per page.
    pub promote_batch_size: i64,
    /// BlobStorage deletes in flight in the promote pass.
    pub promote_concurrency: usize,
}

impl Default for ChunkGcConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            interval: Duration::from_secs(3600),
            grace_period: Duration::from_secs(86400),
            max_restart_attempts: 3,
            pin_set_concurrency: 64,
            list_page_size: 1000,
            pin_set_budget_bytes: 512 << 20,
            shard_concurrency: 16,
            upsert_batch_size: 1000,
            mark_budget: Duration::from_secs(300),
            promote_budget: Duration::from_secs(900),
            promote_batch_size: 10_000,
            promote_concurrency: 64,
        }
    }
}

impl ChunkGcConfig {
    /// The defaults, with an override from each `ENGRAM_CHUNK_GC_*`
    /// variable that is set and parses.
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_ENABLED") {
            cfg.enabled = !matches!(v.to_ascii_lowercase().as_str(), "0" | "false" | "off" | "");
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_INTERVAL_SECS") {
            if let Ok(secs) = v.parse::<u64>() {
                cfg.interval = Duration::from_secs(secs);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_GRACE_SECS") {
            if let Ok(secs) = v.parse::<u64>() {
                cfg.grace_period = Duration::from_secs(secs);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_PIN_SET_CONCURRENCY") {
            if let Ok(n) = v.parse::<usize>() {
                cfg.pin_set_concurrency = n.max(1);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_LIST_PAGE_SIZE") {
            if let Ok(n) = v.parse::<usize>() {
                cfg.list_page_size = n.clamp(1, 1000);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_PIN_SET_BUDGET_MIB") {
            if let Ok(n) = v.parse::<usize>() {
                cfg.pin_set_budget_bytes = n.saturating_mul(1 << 20);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_SHARD_CONCURRENCY") {
            if let Ok(n) = v.parse::<usize>() {
                cfg.shard_concurrency = n.clamp(1, SHARD_SPACE);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_UPSERT_BATCH") {
            if let Ok(n) = v.parse::<usize>() {
                cfg.upsert_batch_size = n.max(1);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_MARK_BUDGET_SECS") {
            if let Ok(n) = v.parse::<u64>() {
                cfg.mark_budget = Duration::from_secs(n);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_PROMOTE_BUDGET_SECS") {
            if let Ok(n) = v.parse::<u64>() {
                cfg.promote_budget = Duration::from_secs(n);
            }
        }
        if let Ok(v) = std::env::var("ENGRAM_CHUNK_GC_PROMOTE_CONCURRENCY") {
            if let Ok(n) = v.parse::<usize>() {
                cfg.promote_concurrency = n.max(1);
            }
        }
        cfg
    }
}

/// Whether [`run_one_sweep`] writes anything.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SweepMode {
    /// List + classify only. No candidate upserts, no deletes.
    /// Used by `POST /api/admin/chunk-gc/dry-run`.
    DryRun,
    /// Full pipeline: upsert unpinned chunks into
    /// `chunk_gc_candidates`, then run the promote pass.
    Full,
}

/// Outcome of a single sweep. Returned by the admin endpoints +
/// logged at the end of each background-loop tick.
/// Outcome of one chunk sweep. The admin endpoints return it and the
/// background tick logs it.
#[derive(Clone, Debug, Default)]
pub struct SweepReport {
    /// Keys the mark pass listed under `chunks/sha256/`.
    pub listed_chunks: usize,
    /// Listed keys that do not parse as a chunk hash.
    pub malformed_keys: usize,
    /// Keys in the mark pass's pin set.
    pub pin_set_size: usize,
    /// Shards the mark pass's pin set covered: how far this tick could
    /// reach within `pin_set_budget_bytes`.
    pub pin_set_shards: usize,
    /// Estimated table bytes of the mark pass's pin set.
    pub pin_set_bytes: usize,
    /// Unpinned chunks the mark pass saw. `Full` mode recorded each as a
    /// candidate; `DryRun` only counted them.
    pub candidates_marked: usize,
    /// Whether `chunk_generation` moved during the mark pass. Harmless:
    /// the mark pass only adds candidate rows, and the promote pass
    /// checks the live pin set before it deletes. Shows pin churn.
    pub generation_moved: bool,
    /// Expired candidates the promote pass deleted from BlobStorage and
    /// from the candidate table. 0 in `DryRun`.
    pub promoted_deletes: usize,
    /// Expired candidates the promote pass found pinned again. It kept
    /// the blob and cleared the candidate row. `first_seen_at` never
    /// resets, so a chunk that was marked and then referenced again (an
    /// image refresh that pins a shared base chunk again, for example)
    /// keeps its expired row until this check clears it.
    pub promote_repinned_skips: usize,
    /// BlobStorage deletes that failed in the promote pass. The candidate
    /// row stays, and a later sweep tries again.
    pub promote_delete_errors: usize,
    /// Shard the next tick resumes at. The caller persists it as the
    /// cursor.
    pub next_shard: u32,
    /// Shards this mark pass walked.
    pub shards_scanned: usize,
    /// Whether this mark pass walked past the last shard.
    pub full_cycle_completed: bool,
    /// Set when the promote pass failed. The mark pass's counters and
    /// cursor still stand.
    pub promote_error: Option<String>,
    /// Set when the mark pass failed. The promote pass still ran, on the
    /// candidates of earlier sweeps. `listed_chunks` and
    /// `candidates_marked` then cover only the shards walked before the
    /// failure.
    pub mark_error: Option<String>,
}

/// One sweep over the shared state's services, outside the sweep lease.
/// The admin endpoints call this; the scheduled tick is
/// [`chunk_gc_run_once`], and tests call [`run_one_sweep_inner`] with
/// their own service handles.
pub async fn run_one_sweep(
    state: &SharedState,
    cfg: &ChunkGcConfig,
    mode: SweepMode,
    start_shard: u32,
) -> SweepReport {
    sweep(&SweepCtx::of(state, cfg, mode), start_shard, None).await
}

/// One sweep over the given services, outside the sweep lease. Tests call
/// it with their own service handles.
///
/// The promote pass reads `clock` after the mark pass, so with zero grace
/// a candidate that this sweep marked is already expired.
///
/// `start_shard` is the shard the mark pass starts at. The caller owns
/// the cursor and the lease.
pub async fn run_one_sweep_inner(
    meta: Arc<dyn MetadataStore>,
    blob: Arc<dyn BlobStorage>,
    chunk_store: &ChunkStore,
    cfg: &ChunkGcConfig,
    mode: SweepMode,
    clock: &Arc<dyn engram_core::traits::Clock>,
    start_shard: u32,
) -> SweepReport {
    let ctx = SweepCtx {
        meta: meta.as_ref(),
        blob: blob.as_ref(),
        chunk_store,
        cfg,
        mode,
        clock,
    };
    sweep(&ctx, start_shard, None).await
}

/// One sweep. With `lease_holder`, the cursor is checkpointed under that
/// claim as soon as the mark pass ends, so a sweep that dies in its
/// promote pass still advances the walk.
async fn sweep(ctx: &SweepCtx<'_>, start_shard: u32, lease_holder: Option<&str>) -> SweepReport {
    let SweepCtx {
        meta,
        blob,
        chunk_store,
        cfg,
        mode,
        clock,
    } = *ctx;
    let mut report = SweepReport {
        next_shard: start_shard,
        ..Default::default()
    };

    // The promote pass drains the shards the mark pass's pin set covered.
    // When the mark pass fails before it knows them, the promote pass
    // tries every shard from the cursor, under the same memory budget.
    let mut promote_shards = shard_order(start_shard as u8);
    let mut pins = None;
    if let Err(e) = run_mark_pass(
        ctx,
        start_shard,
        &mut promote_shards,
        &mut pins,
        &mut report,
    )
    .await
    {
        tracing::warn!(
            error = %e,
            "chunk-gc mark pass failed; promote pass still runs on existing candidates"
        );
        report.mark_error = Some(e.to_string());
    }
    if let Some(claimant) = lease_holder {
        if let Err(e) = meta
            .checkpoint_chunk_gc_sweep(claimant, report.next_shard)
            .await
        {
            tracing::warn!(error = %e, "chunk-gc: could not checkpoint the shard cursor");
        }
    }

    // A promote failure goes into the report, like a mark failure, so the
    // caller still reads the cursor the mark pass advanced.
    if mode == SweepMode::Full {
        match promote_expired(meta, blob, chunk_store, cfg, clock, &promote_shards, pins).await {
            Ok((deletes, repinned, errors)) => {
                report.promoted_deletes = deletes;
                report.promote_repinned_skips = repinned;
                report.promote_delete_errors = errors;
            }
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    "chunk-gc promote pass failed; the mark pass's cursor progress still stands"
                );
                report.promote_error = Some(e.to_string());
            }
        }
    }

    report
}

/// The immutable inputs a sweep, its mark pass and its shard walks
/// share, so each takes one borrow instead of a long positional list.
struct SweepCtx<'a> {
    meta: &'a dyn MetadataStore,
    blob: &'a dyn BlobStorage,
    chunk_store: &'a ChunkStore,
    cfg: &'a ChunkGcConfig,
    mode: SweepMode,
    clock: &'a Arc<dyn engram_core::traits::Clock>,
}

impl<'a> SweepCtx<'a> {
    fn of(state: &'a SharedState, cfg: &'a ChunkGcConfig, mode: SweepMode) -> Self {
        Self {
            meta: state.services.meta.as_ref(),
            blob: state.services.blob.as_ref(),
            chunk_store: &state.services.chunk_store,
            cfg,
            mode,
            clock: &state.services.clock,
        }
    }
}

/// A pin set and the `chunk_generation` read before its last ref read.
struct Pins {
    set: PinSet,
    generation: u64,
}

/// Mark pass: classify the stored chunks of the covered shards against
/// the live pin set and record the unpinned ones as candidates. It writes
/// only to `chunk_gc_candidates`, never to BlobStorage.
///
/// `shards` holds every shard from the cursor on entry; the pass cuts it
/// to the shards its pin set covers, and leaves that set in `pins`, for
/// the promote pass.
async fn run_mark_pass(
    ctx: &SweepCtx<'_>,
    start_shard: u32,
    shards: &mut Vec<u8>,
    pins: &mut Option<Pins>,
    report: &mut SweepReport,
) -> Result<(), GcError> {
    let SweepCtx {
        meta,
        chunk_store,
        cfg,
        clock,
        ..
    } = *ctx;
    let gen_before = meta.chunk_generation().await?;
    let pin_set = &pins
        .insert(Pins {
            set: collect_pin_set(meta, chunk_store, cfg, shards).await?,
            generation: gen_before,
        })
        .set;
    shards.truncate(pin_set.covered_shards().len());
    report.pin_set_size = pin_set.len();
    report.pin_set_shards = shards.len();
    report.pin_set_bytes = pin_set.estimated_bytes();

    // The budget is for the walk, so it starts after the collect, and it
    // is checked after each group: every pass walks at least one group,
    // so the cursor always moves. Monotonic time, because a fake clock
    // can advance a `Duration` but cannot make an `Instant`.
    let deadline = clock.now_mono() + cfg.mark_budget;

    // The walk visits covered shards only, and the pin set holds every
    // pinned hash of a covered shard, so "not in the set" means unpinned.
    let mut scanned = 0usize;
    for group in shards.chunks(cfg.shard_concurrency.max(1)) {
        let scans =
            futures::future::join_all(group.iter().map(|&sh| walk_shard(ctx, pin_set, sh))).await;

        // Count what completed before an error returns, so the cursor and
        // the counters show the progress of a group with a failed shard.
        let mut failure = None;
        for scan in scans {
            match scan {
                Ok(s) => {
                    report.listed_chunks += s.listed;
                    report.malformed_keys += s.malformed;
                    report.candidates_marked += s.marked;
                }
                Err(e) => failure = Some(e),
            }
        }
        scanned += group.len();
        report.shards_scanned = scanned;
        report.next_shard = (start_shard + scanned as u32) % SHARD_SPACE as u32;
        if let Some(e) = failure {
            return Err(e);
        }
        if scanned < shards.len() && clock.now_mono() >= deadline {
            tracing::info!(
                scanned,
                next_shard = report.next_shard,
                budget_secs = cfg.mark_budget.as_secs(),
                "chunk-gc mark: budget spent; cursor persists and the next tick resumes"
            );
            break;
        }
    }
    // A full cycle is when the walk passes the last shard.
    report.full_cycle_completed = start_shard as usize % SHARD_SPACE + scanned >= SHARD_SPACE;

    // A generation that moved needs no restart: a chunk pinned during
    // the walk is marked here and kept by the promote pass's pin check.
    let gen_after = meta.chunk_generation().await?;
    if gen_after != gen_before {
        report.generation_moved = true;
        tracing::debug!(
            gen_before,
            gen_after,
            "chunk-gc mark pass raced a pin change; promote-time re-verification covers it"
        );
    }

    Ok(())
}

/// What one shard walk saw.
#[derive(Debug, Default)]
struct ShardScan {
    listed: usize,
    malformed: usize,
    marked: usize,
}

/// Walk one hash-prefix shard and record its unpinned chunks, one upsert
/// statement per `upsert_batch_size` candidates.
async fn walk_shard(ctx: &SweepCtx<'_>, pin_set: &PinSet, shard: u8) -> Result<ShardScan, GcError> {
    let SweepCtx {
        meta,
        blob,
        cfg,
        mode,
        ..
    } = *ctx;
    let prefix = format!("{CHUNK_PREFIX}{shard:02x}/");
    let mut out = ShardScan::default();
    let mut cursor: Option<String> = None;
    let mut batch: Vec<[u8; 32]> = Vec::with_capacity(cfg.upsert_batch_size);

    loop {
        let page = blob
            .list_prefix_page(&prefix, cursor.as_deref(), cfg.list_page_size)
            .await
            .map_err(|e| GcError::ChunkStore(engram_chunk_store::ChunkStoreError::Blob(e)))?;

        for key in &page.keys {
            let Some(hash) = ChunkHash::from_storage_key(key) else {
                out.malformed += 1;
                continue;
            };
            if pin_set.may_be_pinned(&hash) {
                continue;
            }
            out.marked += 1;
            if mode == SweepMode::Full {
                batch.push(*hash.as_bytes());
                if batch.len() >= cfg.upsert_batch_size {
                    meta.upsert_chunk_gc_candidates(&batch).await?;
                    batch.clear();
                }
            }
        }
        out.listed += page.keys.len();

        match page.next {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }

    if mode == SweepMode::Full && !batch.is_empty() {
        meta.upsert_chunk_gc_candidates(&batch).await?;
    }
    Ok(out)
}

/// Promote-pass: delete candidates older than `grace_period` from
/// BlobStorage + the candidate table — AFTER re-verifying the live pin
/// set, so a candidate that was re-pinned since it was marked is skipped
/// and cleared, never deleted.
///
/// Drains in `cfg.promote_batch_size` pages until the backlog is empty or
/// `cfg.promote_budget` expires. Returns
/// `(deleted, repinned_skipped, errors)`.
async fn promote_expired(
    meta: &dyn MetadataStore,
    blob: &dyn BlobStorage,
    chunk_store: &ChunkStore,
    cfg: &ChunkGcConfig,
    clock: &Arc<dyn engram_core::traits::Clock>,
    shards: &[u8],
    pins: Option<Pins>,
) -> Result<(usize, usize, usize), GcError> {
    let now = clock.now_utc();
    // Monotonic, like the mark pass: a fake clock can drive an elapsed
    // Duration but cannot mint an opaque Instant (ADR 0098 D1).
    let deadline = clock.now_mono() + cfg.promote_budget;
    let cutoff = now
        - chrono::Duration::from_std(cfg.grace_period)
            .unwrap_or_else(|_| chrono::Duration::seconds(86_400));

    let mut deleted = 0usize;
    let mut repinned = 0usize;
    let mut errors = 0usize;
    let mut processed = 0usize;

    // The mark pass's set when there is one, so only ONE pin set is ever
    // resident and the promote pass does not read every manifest again.
    //
    // Reused across batches only while `chunk_generation` is unchanged.
    // The generation moves in the same transaction as every flush /
    // enable_image / record_snapshot, so an unchanged generation is proof
    // that no manifest — and therefore no pin — has moved since the
    // set's last ref read. When it moves, refresh the set BEFORE the next
    // batch. A refresh fetches only the manifest versions it has not
    // folded in, so it costs seconds where a full collect cost minutes.
    //
    // This re-check is load-bearing, not an optimisation. The drain runs
    // up to `promote_budget` (900s by default) across every shard in the
    // tick, and the generation ticks ~2.3x/min in prod. Holding one
    // snapshot for that whole window would delete a chunk that got
    // re-pinned mid-drain — the content-addressed "image refresh
    // re-pins a shared base-memory chunk" case — and 404 the manifest
    // that now references it.
    //
    // Read the generation BEFORE each collect or refresh. A publish that
    // commits after the last ref read then shows as a moved generation at
    // the next batch. Read after it, its generation would be taken as
    // current while its pins are missing from the set.
    let mut pins = match pins {
        Some(pins) => pins,
        None => {
            let generation = meta.chunk_generation().await?;
            Pins {
                set: collect_pin_set(meta, chunk_store, cfg, shards).await?,
                generation,
            }
        }
    };
    let mut pin_refreshes = 0usize;
    let mut failed_shards_in_a_row = 0usize;

    'shards: for &shard in shards {
        let (mut lo, hi) = engram_chunk_store::shard_hash_bounds(shard);
        loop {
            if clock.now_mono() >= deadline {
                tracing::info!(
                    processed,
                    budget_secs = cfg.promote_budget.as_secs(),
                    "chunk-gc promote: budget spent; backlog continues next tick"
                );
                break 'shards;
            }
            let expired = meta
                .list_expired_gc_candidates_in_range(cutoff, &lo, &hi, cfg.promote_batch_size)
                .await?;
            let Some(last) = expired.last() else {
                break;
            };
            // The smallest key above `last`: the next page starts there.
            lo = [last.as_slice(), &[0]].concat();
            let batch_len = expired.len();

            let gen_now = meta.chunk_generation().await?;
            if gen_now != pins.generation {
                pins.generation = gen_now;
                refresh_pin_set(meta, chunk_store, cfg, &mut pins.set).await?;
                pin_refreshes += 1;
            }
            // A pin set that grew past the budget covers fewer shards. An
            // uncovered shard reads as all-pinned, which would clear its
            // candidate rows without deleting their blobs, so stop here.
            if !pins.set.covers(shard) {
                tracing::info!(
                    shard,
                    "chunk-gc promote: the re-collected pin set no longer covers this shard; \
                     the backlog continues next tick"
                );
                break 'shards;
            }

            let (batch_deleted, batch_repinned, batch_errors, resolved) =
                promote_batch(blob, &pins.set, expired, cfg.promote_concurrency).await;
            meta.delete_gc_candidates(&resolved).await?;

            deleted += batch_deleted;
            repinned += batch_repinned;
            errors += batch_errors;
            processed += batch_len;

            // A shard whose whole batch fails is skipped, so it cannot hold
            // back the shards after it on every tick. Two such shards in a
            // row mean storage is failing, not one shard's objects.
            if resolved.is_empty() {
                failed_shards_in_a_row += 1;
                if failed_shards_in_a_row >= MAX_FAILED_SHARDS_IN_A_ROW {
                    tracing::warn!(
                        batch_errors,
                        shard,
                        "chunk-gc promote: whole batches failed to delete in consecutive \
                         shards; stopping drain this sweep"
                    );
                    break 'shards;
                }
                tracing::warn!(
                    batch_errors,
                    shard,
                    "chunk-gc promote: whole batch failed to delete; skipping this shard"
                );
                continue 'shards;
            }
            failed_shards_in_a_row = 0;
            if (batch_len as i64) < cfg.promote_batch_size {
                break;
            }
        }
    }

    if pin_refreshes > 0 {
        tracing::debug!(
            pin_refreshes,
            "chunk-gc promote: refreshed the pin set on generation bumps"
        );
    }
    if repinned > 0 {
        tracing::info!(
            repinned,
            "chunk-gc promote: skipped + cleared re-pinned candidates \
             (live chunks the stale rows would have wrongly deleted)"
        );
    }

    Ok((deleted, repinned, errors))
}

/// Collect the pin set for `shards`, most wanted first, within
/// `cfg.pin_set_budget_bytes`. A collect that did not converge still
/// returns a valid set (see [`PinSet::refresh`]), so the sweep goes on.
async fn collect_pin_set(
    meta: &dyn MetadataStore,
    chunk_store: &ChunkStore,
    cfg: &ChunkGcConfig,
    shards: &[u8],
) -> Result<PinSet, GcError> {
    let collected = PinSet::collect(
        meta,
        chunk_store,
        &CollectSpec {
            shards: shards.to_vec(),
            budget_bytes: cfg.pin_set_budget_bytes,
            concurrency: cfg.pin_set_concurrency,
            max_rounds: cfg.max_restart_attempts as usize,
        },
    )
    .await?;
    note_convergence(collected.convergence);
    Ok(collected.pin_set)
}

/// Fold the manifest versions published since `set`'s last ref read into
/// it. See [`PinSet::refresh`].
async fn refresh_pin_set(
    meta: &dyn MetadataStore,
    chunk_store: &ChunkStore,
    cfg: &ChunkGcConfig,
    set: &mut PinSet,
) -> Result<(), GcError> {
    let convergence = set
        .refresh(
            meta,
            chunk_store,
            cfg.pin_set_concurrency,
            cfg.max_restart_attempts as usize,
        )
        .await?;
    note_convergence(convergence);
    Ok(())
}

fn note_convergence(convergence: Convergence) {
    if !convergence.converged {
        ::metrics::counter!(
            crate::metrics::GC_PIN_SET_UNCONVERGED_TOTAL,
            "sweep" => "chunk",
        )
        .increment(1);
        tracing::info!(
            rounds = convergence.rounds,
            "chunk-gc: ref set still moving at the round cap; the pin set is a valid superset \
             as of the last read, so the drain proceeds"
        );
    }
}

/// Delete one batch of expired candidates, up to `concurrency` deletes in
/// flight. Returns `(deleted, repinned_skipped, errors, resolved_hashes)`
/// where `resolved` is every candidate whose row can now be cleared —
/// blobs actually deleted plus re-pinned rescues.
async fn promote_batch(
    blob: &dyn BlobStorage,
    pin_set: &PinSet,
    expired: Vec<[u8; 32]>,
    concurrency: usize,
) -> (usize, usize, usize, Vec<[u8; 32]>) {
    use futures::stream::{FuturesUnordered, StreamExt};

    let mut resolved: Vec<[u8; 32]> = Vec::with_capacity(expired.len());
    let mut deleted = 0usize;
    let mut repinned = 0usize;
    let mut errors = 0usize;

    // Rescues need no I/O — settle them first so only real deletes occupy
    // a concurrency slot.
    let mut to_delete: Vec<[u8; 32]> = Vec::with_capacity(expired.len());
    for hash_bytes in expired {
        if pin_set.may_be_pinned(&ChunkHash::from_bytes(hash_bytes)) {
            // Re-pinned since it was marked — rescue: drop the stale
            // candidate row, keep the blob.
            repinned += 1;
            resolved.push(hash_bytes);
        } else {
            to_delete.push(hash_bytes);
        }
    }

    let mut pending = FuturesUnordered::new();
    let mut queue = to_delete.into_iter();
    let settle = |r: (Result<(), engram_core::BlobError>, [u8; 32]),
                  resolved: &mut Vec<[u8; 32]>,
                  deleted: &mut usize,
                  errors: &mut usize| {
        let (outcome, hash_bytes) = r;
        match outcome {
            Ok(()) => {
                resolved.push(hash_bytes);
                *deleted += 1;
            }
            Err(e) => {
                tracing::warn!(
                    chunk_hash = %ChunkHash::from_bytes(hash_bytes).to_hex(),
                    error = %e,
                    "chunk-gc promote: BlobStorage delete failed; candidate row stays for retry"
                );
                *errors += 1;
            }
        }
    };

    for _ in 0..concurrency.max(1) {
        let Some(hash_bytes) = queue.next() else {
            break;
        };
        pending.push(delete_one(blob, hash_bytes));
    }
    while let Some(done) = pending.next().await {
        settle(done, &mut resolved, &mut deleted, &mut errors);
        if let Some(hash_bytes) = queue.next() {
            pending.push(delete_one(blob, hash_bytes));
        }
    }

    (deleted, repinned, errors, resolved)
}

/// One promote delete, carrying its hash through so the caller can settle
/// the result without tracking join order.
async fn delete_one(
    blob: &dyn BlobStorage,
    hash_bytes: [u8; 32],
) -> (Result<(), engram_core::BlobError>, [u8; 32]) {
    let key = ChunkHash::from_bytes(hash_bytes).storage_key();
    (blob.delete(&key).await, hash_bytes)
}

/// What one sweep did, in the shape the metrics use. The three sweeps
/// have different report types and share this one.
pub(crate) struct SweepMetrics {
    /// `chunk` / `bundle` / `snapshot_blob`.
    pub sweep: &'static str,
    /// `success` / `mark_failed` / `failed`.
    pub outcome: &'static str,
    pub listed: usize,
    pub pinned: usize,
    pub promoted: usize,
    pub repinned_skips: usize,
    pub promote_errors: usize,
    pub elapsed: Duration,
}

/// The `outcome` label for a chunk sweep. The two passes fail
/// independently, so a sweep with one failed pass is neither `success`
/// nor `failed`: it did real work and it has a gap.
pub(crate) fn chunk_sweep_outcome(report: &SweepReport) -> &'static str {
    match (report.mark_error.is_some(), report.promote_error.is_some()) {
        (false, false) => "success",
        (true, false) => "mark_failed",
        (false, true) => "promote_failed",
        (true, true) => "failed",
    }
}

/// Emit one sweep's metrics. `engram_gc_sweep_total{sweep,outcome}` is
/// the liveness signal to alert on.
pub(crate) fn record_sweep_metrics(m: &SweepMetrics) {
    ::metrics::counter!(
        crate::metrics::GC_SWEEP_TOTAL,
        "sweep" => m.sweep,
        "outcome" => m.outcome,
    )
    .increment(1);
    ::metrics::histogram!(crate::metrics::GC_SWEEP_SECONDS, "sweep" => m.sweep)
        .record(m.elapsed.as_secs_f64());
    ::metrics::counter!(crate::metrics::GC_PROMOTED_TOTAL, "sweep" => m.sweep)
        .increment(m.promoted as u64);
    ::metrics::counter!(crate::metrics::GC_PROMOTE_ERRORS_TOTAL, "sweep" => m.sweep)
        .increment(m.promote_errors as u64);
    ::metrics::counter!(crate::metrics::GC_REPINNED_SKIPS_TOTAL, "sweep" => m.sweep)
        .increment(m.repinned_skips as u64);
    // Only meaningful when the mark pass completed; a failed mark leaves
    // both at whatever it walked before erroring.
    if m.outcome == "success" {
        ::metrics::gauge!(crate::metrics::GC_LISTED_KEYS, "sweep" => m.sweep).set(m.listed as f64);
        ::metrics::gauge!(crate::metrics::GC_PINNED_KEYS, "sweep" => m.sweep).set(m.pinned as f64);
    }
}

/// Spawn the three GC drivers as independent tasks, so a long chunk
/// sweep cannot delay the bundle and snapshot-blob sweeps. Each driver is
/// a timer loop around its `run_once` step (ADR 0098 D2).
pub fn spawn_gc_loops(state: SharedState, cfg: ChunkGcConfig) -> Vec<tokio::task::JoinHandle<()>> {
    if !cfg.enabled {
        tracing::info!("chunk-gc disabled by config; no sweep loop will run");
        return Vec::new();
    }
    vec![
        tokio::spawn(chunk_gc_loop(state.clone(), cfg.clone())),
        tokio::spawn(bundle_gc_loop(state.clone(), cfg.clone())),
        tokio::spawn(snapshot_blob_gc_loop(state, cfg)),
    ]
}

/// The chunk sweep's timer loop.
async fn chunk_gc_loop(state: SharedState, cfg: ChunkGcConfig) {
    // The claimant is the pod's HOSTNAME, like the dead-host detector's.
    let claimant = std::env::var("HOSTNAME").unwrap_or_else(|_| "coord".into());
    tracing::info!(
        interval_secs = cfg.interval.as_secs(),
        grace_secs = cfg.grace_period.as_secs(),
        mark_budget_secs = cfg.mark_budget.as_secs(),
        promote_budget_secs = cfg.promote_budget.as_secs(),
        shard_concurrency = cfg.shard_concurrency,
        "chunk-gc sweep loop starting"
    );
    let mut ticker = engram_core::periodic(cfg.interval);
    // Skip the immediate tick, so the coordinator finishes its boot
    // before the first sweep.
    ticker.tick().await;
    loop {
        ticker.tick().await;
        chunk_gc_run_once(&state, &cfg, &claimant).await;
    }
}

/// One chunk-gc tick, under the single-writer lease. Both coordinator
/// replicas run this loop, and the lease makes one of them skip the tick:
/// two pods that advance one cursor would skip shards.
///
/// `stale_after` is the interval plus both budgets: a healthy holder is
/// never taken over during its sweep, and a holder that died is replaced
/// after one missed tick.
pub async fn chunk_gc_run_once(state: &SharedState, cfg: &ChunkGcConfig, claimant: &str) {
    let stale_after = cfg.interval + cfg.mark_budget + cfg.promote_budget;
    let start_shard = match state
        .services
        .meta
        .claim_chunk_gc_sweep(claimant, stale_after)
        .await
    {
        Ok(Some(shard)) => shard,
        Ok(None) => {
            tracing::debug!("chunk-gc: another replica holds the sweep lease; skipping this tick");
            return;
        }
        Err(e) => {
            tracing::warn!(error = %e, "chunk-gc: could not claim the sweep lease; skipping tick");
            return;
        }
    };

    let started = state.services.clock.now_utc();
    let ctx = SweepCtx::of(state, cfg, SweepMode::Full);
    let report = sweep(&ctx, start_shard, Some(claimant)).await;
    let elapsed = (state.services.clock.now_utc() - started)
        .to_std()
        .unwrap_or_default();

    // A sweep always returns a report, so this always persists the cursor
    // the mark pass reached. It also frees the lease.
    if let Err(e) = state
        .services
        .meta
        .release_chunk_gc_sweep(claimant, report.next_shard)
        .await
    {
        tracing::warn!(error = %e, "chunk-gc: could not release the sweep lease");
    }

    record_sweep_metrics(&SweepMetrics {
        sweep: "chunk",
        outcome: chunk_sweep_outcome(&report),
        listed: report.listed_chunks,
        pinned: report.pin_set_size,
        promoted: report.promoted_deletes,
        repinned_skips: report.promote_repinned_skips,
        promote_errors: report.promote_delete_errors,
        elapsed,
    });
    record_backlog_gauge(state).await;
    tracing::info!(
        listed = report.listed_chunks,
        malformed = report.malformed_keys,
        pinned = report.pin_set_size,
        pin_set_shards = report.pin_set_shards,
        pin_set_bytes = report.pin_set_bytes,
        candidates = report.candidates_marked,
        shards_scanned = report.shards_scanned,
        next_shard = report.next_shard,
        full_cycle = report.full_cycle_completed,
        promoted = report.promoted_deletes,
        repinned_skips = report.promote_repinned_skips,
        promote_errors = report.promote_delete_errors,
        generation_moved = report.generation_moved,
        mark_error = report.mark_error.as_deref().unwrap_or(""),
        promote_error = report.promote_error.as_deref().unwrap_or(""),
        "chunk-gc sweep done"
    );
}

/// The "is GC keeping up" gauge. An estimate past the cap, because an
/// exact count of a large backlog is a long scan.
async fn record_backlog_gauge(state: &SharedState) {
    match state
        .services
        .meta
        .count_gc_candidates(engram_core::traits::GC_CANDIDATE_EXACT_CAP)
        .await
    {
        Ok(backlog) => {
            ::metrics::gauge!(crate::metrics::GC_CANDIDATE_BACKLOG, "sweep" => "chunk")
                .set(backlog.count as f64);
        }
        Err(e) => {
            tracing::warn!(error = %e, "chunk-gc: could not read the candidate backlog");
        }
    }
}

/// The bundle-generation sweep's loop (ADR 0035 §5).
async fn bundle_gc_loop(state: SharedState, cfg: ChunkGcConfig) {
    let mut ticker = engram_core::periodic(cfg.interval);
    ticker.tick().await;
    loop {
        ticker.tick().await;
        let started = state.services.clock.now_utc();
        let result = crate::bundle_gc::run_one_bundle_sweep(
            state.services.meta.clone(),
            state.services.blob.clone(),
            &cfg,
            SweepMode::Full,
            &state.services.clock,
        )
        .await;
        let elapsed = (state.services.clock.now_utc() - started)
            .to_std()
            .unwrap_or_default();
        let r = result.as_ref().ok();
        record_sweep_metrics(&SweepMetrics {
            sweep: "bundle",
            outcome: if result.is_ok() { "success" } else { "failed" },
            listed: r.map(|r| r.listed).unwrap_or(0),
            pinned: r.map(|r| r.pin_set_size).unwrap_or(0),
            promoted: r.map(|r| r.promoted_deletes).unwrap_or(0),
            repinned_skips: 0,
            promote_errors: r.map(|r| r.promote_delete_errors).unwrap_or(0),
            elapsed,
        });
        match result {
            Ok(report) => {
                tracing::info!(
                    listed = report.listed,
                    pinned = report.pin_set_size,
                    candidates = report.candidates_marked,
                    promoted = report.promoted_deletes,
                    promote_errors = report.promote_delete_errors,
                    restart_count = report.restart_count,
                    "bundle-gc sweep done"
                );
            }
            Err(e) => {
                tracing::warn!(error = %e, "bundle-gc sweep failed; will retry on next interval");
            }
        }
    }
}

/// The loop of the portable snapshot-blob sweep (`snapshots/<id>/`,
/// ADR 0028 addendum).
async fn snapshot_blob_gc_loop(state: SharedState, cfg: ChunkGcConfig) {
    let mut ticker = engram_core::periodic(cfg.interval);
    ticker.tick().await;
    loop {
        ticker.tick().await;
        let started = state.services.clock.now_utc();
        let result = crate::snapshot_blob_gc::run_one_snapshot_blob_sweep(
            state.services.meta.clone(),
            state.services.blob.clone(),
            &cfg,
            SweepMode::Full,
            &state.services.clock,
        )
        .await;
        let elapsed = (state.services.clock.now_utc() - started)
            .to_std()
            .unwrap_or_default();
        let r = result.as_ref().ok();
        record_sweep_metrics(&SweepMetrics {
            sweep: "snapshot_blob",
            outcome: if result.is_ok() { "success" } else { "failed" },
            listed: r.map(|r| r.listed).unwrap_or(0),
            pinned: r.map(|r| r.pin_set_size).unwrap_or(0),
            promoted: r.map(|r| r.promoted_deletes).unwrap_or(0),
            repinned_skips: r.map(|r| r.promote_repinned_skips).unwrap_or(0),
            promote_errors: r.map(|r| r.promote_delete_errors).unwrap_or(0),
            elapsed,
        });
        match result {
            Ok(report) => {
                tracing::info!(
                    listed = report.listed,
                    malformed = report.malformed,
                    pinned = report.pin_set_size,
                    candidates = report.candidates_marked,
                    promoted = report.promoted_deletes,
                    repinned_skips = report.promote_repinned_skips,
                    promote_errors = report.promote_delete_errors,
                    restart_count = report.restart_count,
                    "snapshot-blob-gc sweep done"
                );
            }
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    "snapshot-blob-gc sweep failed; will retry on next interval"
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_default_has_gc_on() {
        let cfg = ChunkGcConfig::default();
        assert!(cfg.enabled, "GC defaults ON in active-development posture");
        assert_eq!(cfg.interval, Duration::from_secs(3600));
        assert_eq!(cfg.grace_period, Duration::from_secs(86_400));
        assert_eq!(cfg.max_restart_attempts, 3);
    }

    #[test]
    fn from_env_off_keywords_disable() {
        for v in ["0", "false", "off", ""] {
            // SAFETY: serial test on a process-global env var.
            std::env::set_var("ENGRAM_CHUNK_GC_ENABLED", v);
            let cfg = ChunkGcConfig::from_env();
            assert!(!cfg.enabled, "value {v:?} should disable GC");
        }
        std::env::remove_var("ENGRAM_CHUNK_GC_ENABLED");
    }

    #[test]
    fn from_env_on_or_unset_enables() {
        std::env::remove_var("ENGRAM_CHUNK_GC_ENABLED");
        let cfg = ChunkGcConfig::from_env();
        assert!(cfg.enabled, "unset env var should keep default ON");

        std::env::set_var("ENGRAM_CHUNK_GC_ENABLED", "1");
        let cfg = ChunkGcConfig::from_env();
        assert!(cfg.enabled);
        std::env::remove_var("ENGRAM_CHUNK_GC_ENABLED");
    }

    #[test]
    fn outcome_distinguishes_which_pass_failed() {
        let healthy = SweepReport {
            listed_chunks: 10,
            candidates_marked: 2,
            ..Default::default()
        };
        assert_eq!(chunk_sweep_outcome(&healthy), "success");

        // The mark pass is dead, but the promote pass still deletes.
        let mark_dead = SweepReport {
            promoted_deletes: 9000,
            mark_error: Some("attempt deadline 300s exceeded".into()),
            ..Default::default()
        };
        assert_eq!(chunk_sweep_outcome(&mark_dead), "mark_failed");

        // The mark pass advances the cursor, and the promote pass is
        // broken. This must not report success.
        let promote_dead = SweepReport {
            candidates_marked: 5000,
            next_shard: 32,
            promote_error: Some("list_expired_gc_candidates: pool timed out".into()),
            ..Default::default()
        };
        assert_eq!(chunk_sweep_outcome(&promote_dead), "promote_failed");

        let both_dead = SweepReport {
            mark_error: Some("boom".into()),
            promote_error: Some("boom".into()),
            ..Default::default()
        };
        assert_eq!(chunk_sweep_outcome(&both_dead), "failed");
    }

    #[test]
    fn list_page_size_is_clamped_to_the_backend_ceiling() {
        // GCS and S3 both cap a page at 1000; a larger request would
        // silently return 1000 anyway, and 0 would never advance.
        for (set, want) in [("0", 1), ("50", 50), ("100000", 1000)] {
            std::env::set_var("ENGRAM_CHUNK_GC_LIST_PAGE_SIZE", set);
            assert_eq!(ChunkGcConfig::from_env().list_page_size, want);
        }
        std::env::remove_var("ENGRAM_CHUNK_GC_LIST_PAGE_SIZE");
    }

    #[test]
    fn from_env_interval_override() {
        std::env::set_var("ENGRAM_CHUNK_GC_INTERVAL_SECS", "120");
        let cfg = ChunkGcConfig::from_env();
        assert_eq!(cfg.interval, Duration::from_secs(120));
        std::env::remove_var("ENGRAM_CHUNK_GC_INTERVAL_SECS");
    }
}
