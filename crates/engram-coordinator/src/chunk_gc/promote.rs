//! The promote pass of the chunk sweep: delete the expired candidates
//! that are still unpinned.

use std::sync::Arc;

use engram_chunk_store::{ChunkHash, ChunkStore, GcError, PinSet};
use engram_core::traits::{BlobStorage, MetadataStore};

use super::{collect_pin_set, refresh_pin_set, ChunkGcConfig, Pins};

/// Consecutive shards whose whole promote batch fails before the promote
/// pass stops. One is a shard's objects; two is storage.
const MAX_FAILED_SHARDS_IN_A_ROW: usize = 2;

/// Promote-pass: delete candidates older than `grace_period` from
/// BlobStorage + the candidate table — AFTER re-verifying the live pin
/// set, so a candidate that was re-pinned since it was marked is skipped
/// and cleared, never deleted.
///
/// Drains in `cfg.promote_batch_size` pages until the backlog is empty or
/// `cfg.promote_budget` expires. Returns
/// `(deleted, repinned_skipped, errors)`.
pub(super) async fn promote_expired(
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
