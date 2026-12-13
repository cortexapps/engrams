//! The promote pass of the chunk sweep: delete the expired candidates
//! that are still unpinned.
//!
//! The pass drains `promote_shard_concurrency` shards at the same time,
//! each in its own task. One drain pages through one shard's expired
//! candidates in key order, and for each page it checks the pin set,
//! deletes the unpinned blobs, and deletes the rows it resolved. A shard
//! is a key prefix, and an object store limits the request rate of a key
//! range, so more drains spread the deletes over more ranges.
//!
//! The drains share four things, all in [`Pass`]:
//!
//! - one pin set ([`SharedPins`]), so memory stays at one set;
//! - one limit on the BlobStorage deletes in flight;
//! - one deadline, `promote_budget` after the pass starts;
//! - one [`Breaker`], which stops the pass when storage refuses deletes.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use engram_chunk_store::{shard_hash_bounds, ChunkHash, GcError};
use engram_core::BlobError;
use futures::stream::{self, StreamExt};
use parking_lot::Mutex;
use tokio::sync::{RwLock, RwLockReadGuard, Semaphore};
use tracing::Instrument;

use super::{Pins, SweepCtx};

/// Shards whose whole batch fails, with no successful batch between
/// them, before the pass stops. One is a shard's objects; two is storage.
const MAX_FAILED_SHARDS_IN_A_ROW: usize = 2;

/// Why a promote pass ended. Ordered: when drains end for different
/// reasons, the pass reports the greatest.
#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
pub enum PromoteEnd {
    /// Every shard ran out of expired candidates, or was skipped because
    /// none of its deletes worked.
    #[default]
    Drained,
    /// The pin set grew past its memory budget and no longer covers a
    /// shard. The drains of the covered shards went on.
    Uncovered,
    /// `promote_budget` expired.
    Budget,
    /// Whole batches failed in consecutive shards: storage refuses
    /// deletes.
    StorageFailing,
    /// A metadata or pin-set read failed.
    Error,
}

impl PromoteEnd {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Drained => "drained",
            Self::Uncovered => "uncovered",
            Self::Budget => "budget",
            Self::StorageFailing => "storage_failing",
            Self::Error => "error",
        }
    }

    /// Whether every drain stops at its next batch boundary.
    fn halts_the_pass(self) -> bool {
        self >= Self::Budget
    }
}

/// What a promote pass did. The counters are valid when `error` is set
/// too: they count the work before the failure.
#[derive(Debug, Default)]
pub(super) struct PromoteReport {
    pub deleted: usize,
    pub repinned: usize,
    pub delete_errors: usize,
    /// Shards with no expired candidate left.
    pub shards_drained: usize,
    pub pin_refreshes: usize,
    pub elapsed: Duration,
    pub end: PromoteEnd,
    pub error: Option<GcError>,
}

/// Counters of one shard drain, and of the pass.
#[derive(Clone, Copy, Debug, Default)]
struct Tally {
    deleted: usize,
    repinned: usize,
    delete_errors: usize,
}

impl Tally {
    fn add(&mut self, other: Tally) {
        self.deleted += other.deleted;
        self.repinned += other.repinned;
        self.delete_errors += other.delete_errors;
    }
}

/// `count` per second of `elapsed`, for a log line or a gauge.
pub(super) fn per_second(count: usize, elapsed: Duration) -> f64 {
    if elapsed.is_zero() {
        0.0
    } else {
        count as f64 / elapsed.as_secs_f64()
    }
}

/// Delete the candidates older than `grace_period` in `shards`, in order,
/// until the backlog is empty or `promote_budget` expires. A candidate
/// that is pinned again keeps its blob and loses its row.
///
/// `pins` is the mark pass's set when there is one, so the pass does not
/// read every manifest again.
pub(super) async fn promote_expired(
    ctx: &SweepCtx,
    shards: Vec<u8>,
    pins: Option<Pins>,
) -> PromoteReport {
    let SweepCtx { cfg, clock, .. } = ctx;
    let started = clock.now_mono();
    let cutoff = clock.now_utc()
        - chrono::Duration::from_std(cfg.grace_period)
            .unwrap_or_else(|_| chrono::Duration::seconds(86_400));

    let pins = match pins {
        Some(pins) => pins,
        None => match Pins::collect(ctx, &shards).await {
            Ok(pins) => pins,
            Err(e) => {
                return PromoteReport {
                    elapsed: clock.now_mono().saturating_sub(started),
                    end: PromoteEnd::Error,
                    error: Some(e),
                    ..Default::default()
                }
            }
        },
    };

    let drains = cfg.promote_shard_concurrency.clamp(1, shards.len().max(1));
    let pass = Arc::new(Pass {
        ctx: ctx.clone(),
        shards,
        next_shard: AtomicUsize::new(0),
        cutoff,
        // Monotonic time: a fake clock can advance a `Duration`.
        deadline: started + cfg.promote_budget,
        pins: SharedPins {
            pins: RwLock::new(pins),
            refreshes: AtomicUsize::new(0),
        },
        deletes: Semaphore::new(cfg.promote_concurrency.max(1)),
        breaker: Breaker::default(),
        outcome: Mutex::default(),
    });

    // A task for each drain, so the drains use more than one core. The
    // set aborts its tasks when the sweep's future is dropped.
    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..drains {
        tasks.spawn(pass.clone().drain_shards().in_current_span());
    }
    while let Some(joined) = tasks.join_next().await {
        // A drain task ends early only when it panics, or when the
        // runtime shuts down and cancels it.
        if let Err(Ok(panic)) = joined.map_err(tokio::task::JoinError::try_into_panic) {
            std::panic::resume_unwind(panic);
        }
    }

    let Outcome {
        tally,
        shards_drained,
        end,
        error,
    } = std::mem::take(&mut *pass.outcome.lock());
    PromoteReport {
        deleted: tally.deleted,
        repinned: tally.repinned,
        delete_errors: tally.delete_errors,
        shards_drained,
        pin_refreshes: pass.pins.refreshes.load(Ordering::Relaxed),
        elapsed: clock.now_mono().saturating_sub(started),
        end,
        error,
    }
}

/// The state the shard drains of one promote pass share.
struct Pass {
    ctx: SweepCtx,
    shards: Vec<u8>,
    /// Index in `shards` of the next shard to drain.
    next_shard: AtomicUsize,
    /// Candidates first seen before this are expired.
    cutoff: DateTime<Utc>,
    /// On the clock's monotonic scale.
    deadline: Duration,
    pins: SharedPins,
    /// One permit for each BlobStorage delete in flight, over all drains.
    deletes: Semaphore,
    breaker: Breaker,
    outcome: Mutex<Outcome>,
}

/// What the drains of a pass did so far.
#[derive(Default)]
struct Outcome {
    tally: Tally,
    shards_drained: usize,
    end: PromoteEnd,
    /// The first error.
    error: Option<GcError>,
}

/// How one shard drain ended.
enum ShardEnd {
    /// No expired candidate is left.
    Drained,
    /// A batch deleted nothing. The shard's rows stay for a later sweep.
    Skipped,
    /// The pass stopped.
    Stopped,
}

impl ShardEnd {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Drained => "drained",
            Self::Skipped => "skipped",
            Self::Stopped => "stopped",
        }
    }
}

impl Pass {
    /// One drain: take the next shard and drain it, until the shards run
    /// out or the pass stops.
    async fn drain_shards(self: Arc<Self>) {
        while let Some(shard) = self.take_shard() {
            if let Err(e) = self.drain_shard(shard).await {
                tracing::warn!(shard, error = %e, "chunk-gc promote: shard drain failed");
                let mut outcome = self.outcome.lock();
                outcome.end = outcome.end.max(PromoteEnd::Error);
                outcome.error.get_or_insert(e);
            }
        }
    }

    fn take_shard(&self) -> Option<u8> {
        if self.stopped() {
            return None;
        }
        self.shards
            .get(self.next_shard.fetch_add(1, Ordering::Relaxed))
            .copied()
    }

    fn stopped(&self) -> bool {
        self.outcome.lock().end.halts_the_pass()
    }

    fn end_with(&self, end: PromoteEnd) {
        let mut outcome = self.outcome.lock();
        outcome.end = outcome.end.max(end);
    }

    /// Drain one shard, a page of `promote_batch_size` candidates at a
    /// time, in key order.
    async fn drain_shard(&self, shard: u8) -> Result<(), GcError> {
        let SweepCtx {
            meta, cfg, clock, ..
        } = &self.ctx;
        let started = clock.now_mono();
        let (mut lo, hi) = shard_hash_bounds(shard);
        let mut tally = Tally::default();

        let end = loop {
            if self.stopped() {
                break ShardEnd::Stopped;
            }
            if clock.now_mono() >= self.deadline {
                self.end_with(PromoteEnd::Budget);
                break ShardEnd::Stopped;
            }
            let expired = meta
                .list_expired_gc_candidates_in_range(self.cutoff, &lo, &hi, cfg.promote_batch_size)
                .await?;
            let Some(last) = expired.last() else {
                break ShardEnd::Drained;
            };
            // The smallest key above `last`: the next page starts there.
            lo = [last.as_slice(), &[0]].concat();
            let last_page = (expired.len() as i64) < cfg.promote_batch_size;

            let Some(batch) = self.pins.classify(&self.ctx, shard, expired).await? else {
                // An uncovered shard reads as all pinned, which would
                // clear its rows and keep its blobs. The pin set drops
                // shards from the end, so every later shard is uncovered
                // too: hand out no more.
                self.next_shard.store(self.shards.len(), Ordering::Relaxed);
                self.end_with(PromoteEnd::Uncovered);
                tracing::info!(
                    shard,
                    "chunk-gc promote: the pin set no longer covers this shard; its backlog \
                     continues in a later sweep"
                );
                break ShardEnd::Stopped;
            };
            let deletes = self.delete_blobs(shard, batch.unpinned).await;

            let batch_tally = Tally {
                deleted: deletes.deleted.len(),
                repinned: batch.repinned.len(),
                delete_errors: deletes.failed,
            };
            let mut resolved = batch.repinned;
            resolved.extend(deletes.deleted);
            // The counters first: the blobs are deleted even when the row
            // delete fails.
            self.outcome.lock().tally.add(batch_tally);
            tally.add(batch_tally);
            meta.delete_gc_candidates(&resolved).await?;

            if batch_tally.deleted > 0 {
                self.breaker.batch_deleted();
            } else if batch_tally.delete_errors > 0 {
                // No delete in the batch worked. The next page of this
                // shard would fail the same way, so leave the shard.
                if self.breaker.shard_failed() {
                    self.end_with(PromoteEnd::StorageFailing);
                    tracing::warn!(
                        shard,
                        "chunk-gc promote: whole batches failed to delete in consecutive \
                         shards; stopping the pass"
                    );
                }
                break ShardEnd::Skipped;
            }
            if last_page {
                break ShardEnd::Drained;
            }
        };

        if matches!(end, ShardEnd::Drained) {
            self.outcome.lock().shards_drained += 1;
        }
        // A shard with no backlog is not worth a line: a pass can cover
        // every shard.
        if tally.deleted + tally.repinned + tally.delete_errors > 0 {
            let elapsed = clock.now_mono().saturating_sub(started);
            tracing::info!(
                shard,
                end = end.as_str(),
                deleted = tally.deleted,
                repinned = tally.repinned,
                delete_errors = tally.delete_errors,
                elapsed_secs = elapsed.as_secs_f64(),
                deletes_per_sec = per_second(tally.deleted, elapsed),
                "chunk-gc promote: shard drain ended"
            );
        }
        Ok(())
    }

    /// Delete the blobs of `hashes`. Each delete holds a permit of the
    /// pass-wide limit while it is in flight.
    async fn delete_blobs(&self, shard: u8, hashes: Vec<[u8; 32]>) -> BlobDeletes {
        let blob = &self.ctx.blob;
        // A drain never has more in flight than the pass may have.
        let width = self.ctx.cfg.promote_concurrency.max(1);
        let mut results = stream::iter(hashes)
            .map(|hash| async move {
                let _permit = self
                    .deletes
                    .acquire()
                    .await
                    .expect("the delete semaphore is never closed");
                let key = ChunkHash::from_bytes(hash).storage_key();
                (blob.delete(&key).await, hash)
            })
            .buffer_unordered(width);

        let mut out = BlobDeletes::default();
        let mut first_error: Option<(BlobError, [u8; 32])> = None;
        while let Some((result, hash)) = results.next().await {
            match result {
                Ok(()) => out.deleted.push(hash),
                Err(e) => {
                    out.failed += 1;
                    first_error.get_or_insert((e, hash));
                }
            }
        }
        // One line for the batch: a store that refuses deletes fails
        // thousands of them a second.
        if let Some((error, hash)) = first_error {
            tracing::warn!(
                shard,
                failed = out.failed,
                deleted = out.deleted.len(),
                chunk_hash = %ChunkHash::from_bytes(hash).to_hex(),
                error = %error,
                "chunk-gc promote: BlobStorage deletes failed; the candidate rows stay for a \
                 later sweep"
            );
        }
        out
    }
}

/// The result of one batch's blob deletes.
#[derive(Default)]
struct BlobDeletes {
    /// Hashes whose blob is gone.
    deleted: Vec<[u8; 32]>,
    failed: usize,
}

/// One page of expired candidates, split by the pin set.
struct Classified {
    /// Pinned again since the mark pass: keep the blob, clear the row.
    repinned: Vec<[u8; 32]>,
    /// Still unpinned: delete the blob, then the row.
    unpinned: Vec<[u8; 32]>,
}

/// The one pin set of a promote pass, shared by its shard drains.
struct SharedPins {
    pins: RwLock<Pins>,
    refreshes: AtomicUsize,
}

impl SharedPins {
    /// Split a page of `shard`'s expired candidates into pinned-again and
    /// unpinned. `None` when the set does not cover `shard`.
    ///
    /// This is the safety order of a batch: read the generation, get a
    /// set at least that new, classify against it, and only then delete.
    /// A chunk whose pin committed before the generation read is in the
    /// set, so it is classified as pinned and kept.
    async fn classify(
        &self,
        ctx: &SweepCtx,
        shard: u8,
        expired: Vec<[u8; 32]>,
    ) -> Result<Option<Classified>, GcError> {
        let pins = self.at_current_generation(ctx).await?;
        if !pins.set.covers(shard) {
            return Ok(None);
        }
        let (repinned, unpinned) = expired
            .into_iter()
            .partition(|hash| pins.set.may_be_pinned(&ChunkHash::from_bytes(*hash)));
        Ok(Some(Classified { repinned, unpinned }))
    }

    /// The pin set, at least as new as the `chunk_generation` this call
    /// reads first.
    ///
    /// A refresh is single-flight. It runs under the write lock, so the
    /// other drains wait for it at their next page and then find the set
    /// new enough. A drain that gets the write lock compares the
    /// generations again, because another drain can refresh between this
    /// drain's check under the read lock and its write lock.
    ///
    /// The read lock is held only to classify one page, which does no
    /// I/O, so a refresh never waits for a batch's deletes.
    async fn at_current_generation(
        &self,
        ctx: &SweepCtx,
    ) -> Result<RwLockReadGuard<'_, Pins>, GcError> {
        let seen = ctx.meta.chunk_generation().await?;
        {
            let pins = self.pins.read().await;
            if pins.generation >= seen {
                return Ok(pins);
            }
        }
        let mut pins = self.pins.write().await;
        if pins.generation < seen {
            // The refresh reads the generation again, so it also serves a
            // drain that sees a generation newer than `seen`.
            pins.refresh(ctx).await?;
            self.refreshes.fetch_add(1, Ordering::Relaxed);
        }
        Ok(pins.downgrade())
    }
}

/// Stops the pass when storage refuses deletes, and not only one shard's
/// objects: [`MAX_FAILED_SHARDS_IN_A_ROW`] shards whose whole batch
/// failed, with no batch of any drain that deleted a blob between them.
#[derive(Default)]
struct Breaker {
    failed_shards_in_a_row: AtomicUsize,
}

impl Breaker {
    /// A batch deleted at least one blob.
    fn batch_deleted(&self) {
        self.failed_shards_in_a_row.store(0, Ordering::Relaxed);
    }

    /// A shard's batch had failures and deleted nothing. Returns whether
    /// the pass must stop.
    fn shard_failed(&self) -> bool {
        self.failed_shards_in_a_row.fetch_add(1, Ordering::Relaxed) + 1
            >= MAX_FAILED_SHARDS_IN_A_ROW
    }
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::Arc;

    use async_trait::async_trait;
    use engram_chunk_store::{ChunkRef, ChunkStore, Manifest, ManifestKind, ManifestRef};
    use engram_core::traits::{
        BlobObjectMeta, BlobStorage, ByteStream, Clock, ListPage, MetadataStore,
        GC_CANDIDATE_EXACT_CAP,
    };
    use engram_core::types::{SnapshotId, SnapshotRecord};
    use engram_sim::{ManualClock, MemBlobStorage, SimEntropy, SimMetadataStore};

    use super::*;
    use crate::chunk_gc::{run_one_sweep_inner, ChunkGcConfig, SweepMode};

    type Hook = Pin<Box<dyn Future<Output = ()> + Send>>;

    /// In-memory blob storage that scripts and measures deletes.
    #[derive(Default)]
    struct ScriptedBlob {
        inner: MemBlobStorage,
        /// Runs once, inside the first delete call. Every delete waits
        /// for it, so no delete ends before the hook does.
        on_first_delete: tokio::sync::Mutex<Option<Hook>>,
        /// Deletes of keys under these prefixes fail.
        refused: Mutex<Vec<String>>,
        delete_calls: AtomicUsize,
        in_flight: AtomicUsize,
        max_in_flight: AtomicUsize,
    }

    #[async_trait]
    impl BlobStorage for ScriptedBlob {
        async fn put_streaming(&self, key: &str, body: ByteStream) -> Result<u64, BlobError> {
            self.inner.put_streaming(key, body).await
        }
        async fn get_streaming(&self, key: &str) -> Result<ByteStream, BlobError> {
            // A read takes a few polls, so a pin-set refresh is in flight
            // while the other drains run.
            for _ in 0..3 {
                tokio::task::yield_now().await;
            }
            self.inner.get_streaming(key).await
        }
        async fn head(&self, key: &str) -> Result<BlobObjectMeta, BlobError> {
            self.inner.head(key).await
        }
        async fn delete(&self, key: &str) -> Result<(), BlobError> {
            self.delete_calls.fetch_add(1, Ordering::SeqCst);
            {
                let mut hook = self.on_first_delete.lock().await;
                if let Some(hook) = hook.take() {
                    hook.await;
                }
            }
            if self.refused.lock().iter().any(|p| key.starts_with(p)) {
                return Err(BlobError::Sdk("the store refused the delete".into()));
            }
            let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_in_flight.fetch_max(now, Ordering::SeqCst);
            // Stay in flight for a poll, so concurrent deletes overlap.
            tokio::task::yield_now().await;
            let result = self.inner.delete(key).await;
            self.in_flight.fetch_sub(1, Ordering::SeqCst);
            result
        }
        async fn list_prefix(&self, prefix: &str) -> Result<Vec<String>, BlobError> {
            self.inner.list_prefix(prefix).await
        }
        async fn list_prefix_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> Result<ListPage, BlobError> {
            self.inner.list_prefix_page(prefix, cursor, limit).await
        }
    }

    /// A promote pass's world: the sim metadata store on a manual clock,
    /// and scripted in-memory blob storage.
    struct Rig {
        manual: Arc<ManualClock>,
        clock: Arc<dyn Clock>,
        meta: Arc<SimMetadataStore>,
        blob: Arc<ScriptedBlob>,
        chunk_store: ChunkStore,
    }

    impl Rig {
        fn new() -> Self {
            let manual = ManualClock::new();
            let clock: Arc<dyn Clock> = manual.clone();
            let meta = SimMetadataStore::new(clock.clone(), Arc::new(SimEntropy::seeded(7)));
            let blob = Arc::new(ScriptedBlob::default());
            Self {
                manual,
                clock,
                meta,
                chunk_store: ChunkStore::new(blob.clone()),
                blob,
            }
        }

        /// Zero grace, pages of 2, and `drains` shard drains.
        fn cfg(drains: usize) -> ChunkGcConfig {
            ChunkGcConfig {
                grace_period: Duration::ZERO,
                promote_batch_size: 2,
                promote_concurrency: 8,
                promote_shard_concurrency: drains,
                ..Default::default()
            }
        }

        async fn promote(&self, cfg: &ChunkGcConfig, shards: &[u8]) -> PromoteReport {
            let ctx = SweepCtx {
                meta: self.meta.clone(),
                blob: self.blob.clone(),
                chunk_store: self.chunk_store.clone(),
                cfg: cfg.clone(),
                mode: SweepMode::Full,
                clock: self.clock.clone(),
            };
            promote_expired(&ctx, shards.to_vec(), None).await
        }

        /// Store a blob for each hash and record each as a candidate that
        /// is expired under zero grace.
        async fn expired_candidates(&self, hashes: &[ChunkHash]) {
            for hash in hashes {
                self.blob
                    .put(&hash.storage_key(), bytes::Bytes::from_static(b"chunk"))
                    .await
                    .expect("put chunk");
            }
            let raw: Vec<[u8; 32]> = hashes.iter().map(|h| *h.as_bytes()).collect();
            self.meta
                .upsert_chunk_gc_candidates(&raw)
                .await
                .expect("upsert candidates");
            self.manual.advance(Duration::from_secs(1));
        }

        /// A recoverable snapshot whose disk manifest references `hashes`.
        /// The manifest is stored; the snapshot pins once it is recorded.
        async fn snapshot_pinning(&self, hashes: &[ChunkHash]) -> SnapshotRecord {
            let chunk_size = ManifestKind::Disk.default_chunk_size();
            let mut manifest =
                Manifest::empty(ManifestKind::Disk, hashes.len() as u64 * chunk_size);
            manifest.chunks = hashes
                .iter()
                .enumerate()
                .map(|(i, hash)| ChunkRef {
                    offset: i as u64 * chunk_size,
                    hash: *hash,
                })
                .collect();
            let disk = ManifestRef::new();
            self.chunk_store
                .put_manifest(disk, &manifest)
                .await
                .expect("put manifest");
            let now = self.clock.now_utc();
            SnapshotRecord {
                id: SnapshotId::new(),
                session_id: None,
                host_id: None,
                image_version: "disk-only".into(),
                size_bytes: 0,
                created_at: now,
                last_accessed_at: now,
                swap_manifest: None,
                disk_manifest: Some(disk),
                memory_manifest: None,
                recoverable: true,
                aux_bundles: vec![],
                events_cursor: None,
                fc_snapshot_version: None,
            }
        }

        async fn stored(&self, hash: &ChunkHash) -> bool {
            self.blob.exists(&hash.storage_key()).await.expect("exists")
        }

        async fn candidate_rows(&self) -> u64 {
            self.meta
                .count_gc_candidates(GC_CANDIDATE_EXACT_CAP)
                .await
                .expect("count candidates")
                .count
        }
    }

    /// Chunk `n` of `shard`. Chunks of a shard sort by `n`.
    fn chunk(shard: u8, n: u8) -> ChunkHash {
        let mut bytes = [0u8; 32];
        bytes[0] = shard;
        bytes[1] = n;
        ChunkHash::from_bytes(bytes)
    }

    fn chunks(shard: u8, count: u8) -> Vec<ChunkHash> {
        (0..count).map(|n| chunk(shard, n)).collect()
    }

    /// Two drains, two pages each. A snapshot that pins one chunk of each
    /// shard's second page commits while the first pages delete. Each
    /// drain must keep its pinned chunk, and the two drains refresh the
    /// one shared set once between them.
    #[tokio::test]
    async fn a_chunk_pinned_again_between_batches_is_kept_by_every_drain() {
        pinned_again_between_batches().await;
    }

    /// The same race with the drain tasks on several threads, where two
    /// drains can see the new generation at the same instant.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_chunk_pinned_again_is_kept_by_drains_on_parallel_threads() {
        for _ in 0..20 {
            pinned_again_between_batches().await;
        }
    }

    async fn pinned_again_between_batches() {
        let rig = Rig::new();
        let (a, b) = (chunks(0x10, 4), chunks(0x20, 4));
        rig.expired_candidates(&a).await;
        rig.expired_candidates(&b).await;

        let (kept_a, kept_b) = (a[2], b[3]);
        let late = rig.snapshot_pinning(&[kept_a, kept_b]).await;
        let meta = rig.meta.clone();
        *rig.blob.on_first_delete.lock().await = Some(Box::pin(async move {
            meta.record_snapshot(late).await.expect("record snapshot");
        }));

        let report = rig.promote(&Rig::cfg(2), &[0x10, 0x20]).await;

        assert!(report.error.is_none(), "{:?}", report.error);
        for kept in [kept_a, kept_b] {
            assert!(
                rig.stored(&kept).await,
                "a chunk pinned again before its batch must not be deleted"
            );
        }
        for gone in a
            .iter()
            .chain(&b)
            .filter(|h| **h != kept_a && **h != kept_b)
        {
            assert!(!rig.stored(gone).await, "an unpinned candidate is deleted");
        }
        assert_eq!(report.repinned, 2);
        assert_eq!(report.deleted, 6);
        assert_eq!(rig.candidate_rows().await, 0, "every row is resolved");
        assert_eq!(
            report.pin_refreshes, 1,
            "the generation moved once, so the drains share one refresh"
        );
        assert_eq!(report.end, PromoteEnd::Drained);
        assert_eq!(report.shards_drained, 2);
    }

    /// The limit on deletes in flight is for the pass, not for a drain:
    /// four drains with five deletes each never have more than
    /// `promote_concurrency` in flight between them.
    #[tokio::test]
    async fn deletes_in_flight_stay_within_promote_concurrency() {
        let rig = Rig::new();
        let shards = [0x01, 0x02, 0x03, 0x04];
        for shard in shards {
            rig.expired_candidates(&chunks(shard, 5)).await;
        }
        let cfg = ChunkGcConfig {
            promote_batch_size: 5,
            promote_concurrency: 3,
            ..Rig::cfg(4)
        };

        let report = rig.promote(&cfg, &shards).await;

        assert_eq!(report.deleted, 20);
        assert_eq!(
            rig.blob.max_in_flight.load(Ordering::SeqCst),
            3,
            "the drains fill the limit and never pass it"
        );
    }

    /// Storage that refuses every delete stops all the drains after two
    /// shards, and the rows and blobs stay for a later sweep.
    #[tokio::test]
    async fn storage_that_refuses_deletes_stops_every_drain() {
        let rig = Rig::new();
        let shards = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06];
        for shard in shards {
            rig.expired_candidates(&chunks(shard, 1)).await;
        }
        rig.blob.refused.lock().push("chunks/".into());

        let report = rig.promote(&Rig::cfg(2), &shards).await;

        assert_eq!(report.end, PromoteEnd::StorageFailing);
        assert_eq!(report.deleted, 0);
        let calls = rig.blob.delete_calls.load(Ordering::SeqCst);
        assert!(
            (2..=3).contains(&calls),
            "two failed shards stop the pass; a drain already in its batch may add one: {calls}"
        );
        assert_eq!(report.delete_errors, calls);
        assert_eq!(
            rig.candidate_rows().await,
            6,
            "a failed delete keeps its row"
        );
    }

    /// One shard whose deletes fail is skipped. The drains of the other
    /// shards go on, and their batches reset the breaker.
    #[tokio::test]
    async fn one_failing_shard_does_not_stop_the_other_drains() {
        let rig = Rig::new();
        let shards = [0x01, 0x02, 0x03, 0x04];
        for shard in shards {
            rig.expired_candidates(&chunks(shard, 2)).await;
        }
        rig.blob.refused.lock().push("chunks/sha256/01/".into());

        let report = rig.promote(&Rig::cfg(2), &shards).await;

        assert_eq!(report.end, PromoteEnd::Drained);
        assert_eq!(report.deleted, 6);
        assert_eq!(report.delete_errors, 2);
        assert_eq!(report.shards_drained, 3);
        assert_eq!(rig.candidate_rows().await, 2);
        assert!(rig.stored(&chunk(0x01, 0)).await);
    }

    #[test]
    fn the_breaker_trips_on_failed_shards_with_no_delete_between_them() {
        let breaker = Breaker::default();
        assert!(!breaker.shard_failed());
        breaker.batch_deleted();
        assert!(!breaker.shard_failed(), "a batch that deleted resets it");
        assert!(breaker.shard_failed());
    }

    /// The deadline is one for the pass: when the budget expires, every
    /// drain stops at its next batch boundary.
    #[tokio::test]
    async fn a_spent_budget_stops_every_drain() {
        let rig = Rig::new();
        let shards = [0x10, 0x20];
        for shard in shards {
            rig.expired_candidates(&chunks(shard, 4)).await;
        }
        let cfg = ChunkGcConfig {
            promote_budget: Duration::from_secs(10),
            ..Rig::cfg(2)
        };
        let manual = rig.manual.clone();
        *rig.blob.on_first_delete.lock().await = Some(Box::pin(async move {
            manual.advance(Duration::from_secs(11));
        }));

        let report = rig.promote(&cfg, &shards).await;

        assert_eq!(report.end, PromoteEnd::Budget);
        assert!(
            (2..=4).contains(&report.deleted),
            "each drain ends the batch it started and starts no other: {}",
            report.deleted
        );
        assert_eq!(rig.candidate_rows().await as usize, 8 - report.deleted);
        assert!(report.elapsed >= Duration::from_secs(11));
    }

    /// A shard the pin set does not cover is not drained: its candidates
    /// read as pinned, and clearing their rows would strand the blobs.
    #[tokio::test]
    async fn an_uncovered_shard_keeps_its_rows_and_blobs() {
        let rig = Rig::new();
        rig.expired_candidates(&chunks(0x10, 2)).await;
        rig.expired_candidates(&chunks(0x20, 2)).await;
        // A pin in each shard, and no memory for two shards: the collect
        // keeps the first shard and drops the second.
        let pinned = rig
            .snapshot_pinning(&[chunk(0x10, 9), chunk(0x20, 9)])
            .await;
        rig.meta.record_snapshot(pinned).await.expect("record");
        let cfg = ChunkGcConfig {
            pin_set_budget_bytes: 0,
            ..Rig::cfg(2)
        };

        let report = rig.promote(&cfg, &[0x10, 0x20]).await;

        assert_eq!(report.end, PromoteEnd::Uncovered);
        assert_eq!(report.deleted, 2, "the covered shard is drained");
        assert_eq!(report.repinned, 0, "an uncovered candidate is not a rescue");
        for kept in chunks(0x20, 2) {
            assert!(rig.stored(&kept).await);
        }
        assert_eq!(rig.candidate_rows().await, 2);
    }

    /// A whole sweep against the sim: the mark pass records the orphans,
    /// and the next sweep's promote pass deletes them across shards and
    /// keeps the pinned chunk.
    #[tokio::test]
    async fn a_sweep_marks_then_promotes_across_shards() {
        let rig = Rig::new();
        let orphans: Vec<ChunkHash> = (0..6u8)
            .flat_map(|shard| [chunk(shard, 0), chunk(shard, 1), chunk(shard, 2)])
            .collect();
        let pinned = chunk(0x03, 9);
        for hash in orphans.iter().chain([&pinned]) {
            rig.blob
                .put(&hash.storage_key(), bytes::Bytes::from_static(b"chunk"))
                .await
                .expect("put chunk");
        }
        let snapshot = rig.snapshot_pinning(&[pinned]).await;
        rig.meta.record_snapshot(snapshot).await.expect("record");
        let cfg = Rig::cfg(4);
        let sweep = || {
            run_one_sweep_inner(
                rig.meta.clone(),
                rig.blob.clone(),
                &rig.chunk_store,
                &cfg,
                SweepMode::Full,
                &rig.clock,
                0,
            )
        };

        let marked = sweep().await;
        assert_eq!(marked.candidates_marked, orphans.len());
        assert_eq!(marked.promoted_deletes, 0, "a new candidate is not expired");

        rig.manual.advance(Duration::from_secs(1));
        let promoted = sweep().await;

        assert_eq!(promoted.promoted_deletes, orphans.len());
        assert_eq!(promoted.promote_delete_errors, 0);
        assert_eq!(promoted.promote_end, PromoteEnd::Drained);
        assert_eq!(promoted.promote_shards_drained, promoted.pin_set_shards);
        assert!(promoted.promote_error.is_none());
        assert!(rig.stored(&pinned).await, "the pinned chunk stays");
        for orphan in &orphans {
            assert!(!rig.stored(orphan).await);
        }
        assert_eq!(rig.candidate_rows().await, 0);
    }
}
