//! ADR 0016 Phase C: chunk-GC pin-set collection.
//!
//! [`PinSet`] is the union of every chunk hash currently referenced
//! by a live row in the metadata store. Eight pin-set sources:
//!
//! 1. `enabled_images.disk_manifest_*` — every chunked-disk enabled
//!    image pins its base manifest's chunks.
//! 2. `snapshots.disk_manifest_*` WHERE `recoverable=true` — every
//!    recoverable snapshot pins its captured disk manifest.
//! 3. `snapshots.memory_manifest_*` WHERE `recoverable=true` —
//!    memory-side mirror.
//! 4. `enabled_images.base_snapshot_memory_manifest_*` (ADR 0022) —
//!    the per-template base memfile's backing chunks. Pinned for the
//!    template's enabled lifetime, independent of the base snapshot
//!    row's `recoverable` flag (the memfile is a shared inode every
//!    same-template `session.create` sibling `MAP_PRIVATE`s).
//! 5. `enabled_images.base_snapshot_disk_manifest_*` (ADR 0022) —
//!    the disk companion to #4: the rootfs a base `session.create`
//!    restores from, also recoverable-flag-independent.
//! 6. `cold_bases.{disk,memory}_manifest` (ADR 0084 §B6) — a cold
//!    base's chunks have NO other root: it never gets its own
//!    `snapshots` row (only the warm overlay it seeds does), so
//!    without this a live `cold_bases` row's chunks would be reaped
//!    right out from under it.
//! 7. `snapshots.swap_manifest_*` WHERE `recoverable=true` pins swap chunks.
//! 8. Managed boot selections, intents, boot records, and capture reservations
//!    pin disk chunks independently of snapshot rows.
//!
//! Sources 4 & 5 frequently dedup against #2/#3 (the base snapshot is
//! usually still `recoverable`); their distinct value is keeping the
//! memfile + rootfs pinned even if that flag is ever cleared while an
//! enabled template still has live sharers.
//!
//! The root and swap snapshot refs share one query. We dedup at the
//! `ManifestRef` level (a manifest referenced by two sources is
//! fetched once), fetch each manifest from the chunk store with a
//! bounded fan-out, and fold its chunk hashes into a [`PinSet`].
//!
//! Failure surface: a `MetaError` from any list query, or a
//! `ChunkStoreError` from any manifest fetch, fails the whole
//! collection. A partial pin set is dangerous — the sweep would
//! mark currently-live chunks as candidates. The sweep retries on the
//! next interval tick.

use std::collections::HashSet;
use std::sync::Arc;

use engram_core::error::MetaError;
use engram_core::traits::MetadataStore;
use engram_core::types::manifest::ManifestRef;
use futures::stream::{FuturesUnordered, StreamExt};
use tokio::sync::Semaphore;

use crate::error::ChunkStoreError;
use crate::manifest::ChunkHash;
use crate::store::ChunkStore;

/// Hash-prefix shards the chunk space splits into — one per value of a
/// hash's first byte. Mirrors the coordinator's sweep sharding.
pub const SHARD_SPACE: usize = 256;

/// Table bytes per bucket of a shard set: the 8-byte key and the
/// 1-byte control word of the std `HashSet`.
const BYTES_PER_BUCKET: usize = std::mem::size_of::<u64>() + 1;

/// Inclusive-exclusive `content_hash` bounds for one shard, for a PK
/// range scan on `chunk_gc_candidates`.
pub fn shard_hash_bounds(shard: u8) -> (Vec<u8>, Vec<u8>) {
    let mut lo = vec![0u8; 32];
    lo[0] = shard;
    let mut hi = vec![0u8; 32];
    if shard == u8::MAX {
        // Past the last shard: an all-0xFF..FF+1 bound is unrepresentable
        // in 32 bytes, so use a 33-byte value that sorts after every hash.
        hi = vec![0xFFu8; 33];
    } else {
        hi[0] = shard + 1;
    }
    (lo, hi)
}

/// Every shard, starting at `start` and wrapping past 255: the order a
/// sweep that resumes at `start` covers them in.
pub fn shard_order(start: u8) -> Vec<u8> {
    (0..SHARD_SPACE)
        .map(|i| start.wrapping_add(i as u8))
        .collect()
}

/// What [`PinSet::collect`] gathers.
#[derive(Clone, Debug)]
pub struct CollectSpec {
    /// The shards to cover, most wanted first. The memory budget drops
    /// shards from the END, so the covered shards are always a prefix
    /// of this list.
    pub shards: Vec<u8>,
    /// Upper limit for the estimated table bytes of the pin set,
    /// including the peak while a table resizes (old and new tables are
    /// both alive). One shard is always kept, even when it alone is
    /// larger: a sweep that covers nothing never makes progress.
    pub budget_bytes: usize,
    /// Concurrent manifest fetches.
    pub concurrency: usize,
    /// Fetch rounds before the collect stops waiting for the ref set to
    /// go quiet.
    pub max_rounds: usize,
}

/// Outcome of [`PinSet::collect`].
#[derive(Debug)]
pub struct PinSetCollection {
    /// A superset of the live pin set as of the final ref read, for the
    /// shards it covers.
    pub pin_set: PinSet,
    pub convergence: Convergence,
}

/// How a collect or a refresh ended.
#[derive(Clone, Copy, Debug)]
pub struct Convergence {
    /// Fetch rounds it took. `1` means nothing was published while the
    /// manifests were being read — the common case. `0` is a refresh
    /// that found no new ref.
    pub rounds: usize,
    /// Whether the ref set went quiet before `max_rounds`. `false` still
    /// yields a usable set (see [`PinSet::refresh`]); it signals publish
    /// pressure, not an error.
    pub converged: bool,
}

/// Errors from [`PinSet::collect`].
#[derive(Debug)]
pub enum GcError {
    /// One of the pin-source list queries failed. Partial pin set is
    /// not safe to expose — caller retries.
    Meta(MetaError),
    /// A manifest fetch from the chunk store failed. Partial pin
    /// set is not safe — caller retries.
    ChunkStore(ChunkStoreError),
}

impl std::fmt::Display for GcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Meta(e) => write!(f, "metadata store: {e}"),
            Self::ChunkStore(e) => write!(f, "chunk store: {e}"),
        }
    }
}

impl std::error::Error for GcError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Meta(e) => Some(e),
            Self::ChunkStore(e) => Some(e),
        }
    }
}

impl From<MetaError> for GcError {
    fn from(e: MetaError) -> Self {
        Self::Meta(e)
    }
}

impl From<ChunkStoreError> for GcError {
    fn from(e: ChunkStoreError) -> Self {
        Self::ChunkStore(e)
    }
}

/// The chunk hashes pinned by live PG rows, for a set of shards.
///
/// Each shard has its own set, keyed by 8 bytes of the hash (bytes 1..9;
/// byte 0 is the shard). That is 9 table bytes per bucket instead of 33
/// for the full hash, and a resize only ever copies one shard's table.
///
/// The short key makes the set a SUPERSET of the pinned hashes: an
/// unpinned hash whose key matches a pinned one reads as pinned. That
/// is the safe direction for the sweep — the chunk is kept, never
/// deleted — and for sha256 hashes it happens with probability about
/// `entries / 2^64` per lookup.
///
/// A hash in a shard the set does not cover also reads as pinned, so a
/// caller that tests outside the covered shards keeps data instead of
/// deleting it. Callers walk [`Self::covered_shards`] only.
#[derive(Debug, Default)]
pub struct PinSet {
    /// One set per shard, indexed by the shard byte. `None` = not covered.
    by_shard: Vec<Option<HashSet<u64>>>,
    /// The covered shards, in the order the spec gave them.
    covered: Vec<u8>,
    /// Estimated table bytes of every covered set.
    bytes: usize,
    /// See [`CollectSpec::budget_bytes`].
    budget_bytes: usize,
    /// The refs already folded in. A manifest version is written once,
    /// so a ref's chunks never change and a refresh skips it.
    fetched: HashSet<ManifestRef>,
}

/// Estimated heap bytes of one table. The std `HashSet` allocates a
/// power-of-two bucket count and fills it to 7/8 before it grows.
fn table_bytes(set: &HashSet<u64>) -> usize {
    match set.capacity() {
        0 => 0,
        cap if cap < 8 => (cap + 1).next_power_of_two() * BYTES_PER_BUCKET,
        cap => (cap * 8 / 7).next_power_of_two() * BYTES_PER_BUCKET,
    }
}

/// Estimated heap bytes of `set`'s table after its next growth: double
/// the buckets, or 4 buckets for an empty set.
fn grown_table_bytes(set: &HashSet<u64>) -> usize {
    match table_bytes(set) {
        0 => 4 * BYTES_PER_BUCKET,
        bytes => bytes * 2,
    }
}

impl PinSet {
    fn covering(shards: &[u8], budget_bytes: usize) -> Self {
        let mut by_shard: Vec<Option<HashSet<u64>>> = vec![None; SHARD_SPACE];
        let mut covered = Vec::with_capacity(shards.len());
        for &shard in shards {
            let slot = &mut by_shard[shard as usize];
            if slot.is_none() {
                *slot = Some(HashSet::new());
                covered.push(shard);
            }
        }
        Self {
            by_shard,
            covered,
            bytes: 0,
            budget_bytes,
            fetched: HashSet::new(),
        }
    }

    fn key(hash: &ChunkHash) -> u64 {
        let b = hash.as_bytes();
        u64::from_le_bytes([b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8]])
    }

    fn shard_set(&self, hash: &ChunkHash) -> Option<&HashSet<u64>> {
        self.by_shard
            .get(hash.as_bytes()[0] as usize)
            .and_then(Option::as_ref)
    }

    /// Whether `hash` may be pinned. `false` is exact: the hash is in a
    /// covered shard and no pinned hash shares its key. See the type docs
    /// for when `true` is not.
    pub fn may_be_pinned(&self, hash: &ChunkHash) -> bool {
        self.shard_set(hash)
            .is_none_or(|set| set.contains(&Self::key(hash)))
    }

    /// Whether this set holds every pinned hash of `shard`.
    pub fn covers(&self, shard: u8) -> bool {
        self.by_shard
            .get(shard as usize)
            .is_some_and(Option::is_some)
    }

    /// The covered shards, in the order the [`CollectSpec`] gave them.
    pub fn covered_shards(&self) -> &[u8] {
        &self.covered
    }

    /// Distinct keys held, over every covered shard.
    pub fn len(&self) -> usize {
        self.by_shard.iter().flatten().map(HashSet::len).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Estimated heap bytes of the tables.
    pub fn estimated_bytes(&self) -> usize {
        self.bytes
    }

    /// Add `hash` if its shard is covered.
    ///
    /// The budget is checked BEFORE a table grows, against the resize
    /// peak: every table plus the new one, while the old one is still
    /// alive. Shards are dropped from the end until the growth fits. A
    /// check after the fact is too late, because hashes spread evenly and
    /// every shard's table fills and doubles at about the same time.
    fn insert(&mut self, hash: &ChunkHash) {
        let shard = hash.as_bytes()[0];
        let key = Self::key(hash);
        let Some(Some(set)) = self.by_shard.get(shard as usize) else {
            return;
        };
        if set.contains(&key) {
            return;
        }
        if set.len() == set.capacity() {
            let grown = grown_table_bytes(set);
            while self.covered.len() > 1 && self.bytes + grown > self.budget_bytes {
                if self.drop_last_shard() == Some(shard) {
                    return;
                }
            }
        }
        if let Some(Some(set)) = self.by_shard.get_mut(shard as usize) {
            let before = table_bytes(set);
            set.insert(key);
            self.bytes = self.bytes - before + table_bytes(set);
        }
    }

    /// Stop covering the last covered shard and free its table.
    fn drop_last_shard(&mut self) -> Option<u8> {
        let shard = self.covered.pop()?;
        if let Some(set) = self.by_shard[shard as usize].take() {
            self.bytes -= table_bytes(&set);
        }
        Some(shard)
    }

    /// Collect the pin set for `spec.shards`, within `spec.budget_bytes`.
    ///
    /// Memory is the budget, not the fleet: when the tables grow past
    /// it, the collect drops the last covered shard and its table, and
    /// goes on with the rest. A shard is only ever kept if it saw every
    /// manifest, so each covered shard is complete.
    pub async fn collect(
        meta: &dyn MetadataStore,
        chunk_store: &ChunkStore,
        spec: &CollectSpec,
    ) -> Result<PinSetCollection, GcError> {
        let mut pin_set = Self::covering(&spec.shards, spec.budget_bytes);
        let convergence = pin_set
            .refresh(meta, chunk_store, spec.concurrency, spec.max_rounds)
            .await?;
        Ok(PinSetCollection {
            pin_set,
            convergence,
        })
    }

    /// Fold in every ref in the current ref set that this set has not
    /// folded in yet. On a fresh set that is the whole collect; after a
    /// publish it is the new manifest versions only, so a refresh costs
    /// the manifests that changed instead of every pinned manifest. A
    /// ref that left the ref set stays folded in: the set is a superset.
    ///
    /// It CONVERGES ON THE REF SET rather than on `chunk_generation`. A
    /// fetch is not atomic: it runs the pin-source list queries and then
    /// fans out manifest fetches over a wall-clock window, so a manifest
    /// published mid-fetch can be missed. `chunk_generation` ticks on
    /// EVERY flush / enable_image / record_snapshot, most of which do not
    /// change the ref set. A `ManifestRef` is `(manifest_id, version)`,
    /// so a new manifest VERSION is a new ref: re-reading the ref set
    /// detects exactly the publishes that can change the pin set.
    ///
    /// The result is a SUPERSET of the true pin set as of the final ref
    /// read. A superset is the safe direction for both sweep passes: the
    /// mark pass marks fewer chunks and the promote pass deletes fewer.
    ///
    /// Hitting `max_rounds` is NOT a failure and never justifies skipping
    /// a drain: every ref seen up to that point has been fetched, so the
    /// set is still valid as of the last read. It only means the fleet is
    /// publishing manifests faster than the fetch converges.
    ///
    /// The residual race — a manifest published after the final ref read
    /// but before a delete — is inherent to any lock-free design and is
    /// what the promote pass's per-candidate re-check exists to narrow.
    ///
    /// On an error the set may hold part of a round; do not use it.
    pub async fn refresh(
        &mut self,
        meta: &dyn MetadataStore,
        chunk_store: &ChunkStore,
        concurrency: usize,
        max_rounds: usize,
    ) -> Result<Convergence, GcError> {
        let max_rounds = max_rounds.max(1);
        let mut rounds = 0usize;
        loop {
            let refs = collect_manifest_refs(meta).await?;
            let new: Vec<ManifestRef> = refs.difference(&self.fetched).copied().collect();
            if new.is_empty() {
                return Ok(Convergence {
                    rounds,
                    converged: true,
                });
            }
            self.fetch_into(chunk_store, &new, concurrency).await?;
            self.fetched.extend(new);
            rounds += 1;
            if rounds >= max_rounds {
                return Ok(Convergence {
                    rounds,
                    converged: false,
                });
            }
        }
    }

    /// Fetch `refs` with a bounded fan-out and fold their hashes in.
    async fn fetch_into(
        &mut self,
        chunk_store: &ChunkStore,
        refs: &[ManifestRef],
        concurrency: usize,
    ) -> Result<(), GcError> {
        let semaphore = Arc::new(Semaphore::new(concurrency.max(1)));
        let mut fetches = FuturesUnordered::new();
        for r in refs.iter().copied() {
            let permit_sem = semaphore.clone();
            fetches.push(async move {
                let _permit = permit_sem
                    .acquire_owned()
                    .await
                    .expect("PinSet semaphore must not be closed");
                chunk_store.get_manifest(r).await
            });
        }
        while let Some(result) = fetches.next().await {
            for chunk_ref in result?.chunks {
                self.insert(&chunk_ref.hash);
            }
        }
        Ok(())
    }
}

/// Run the pin-source list queries and dedup their results at the
/// `ManifestRef` level. Returned set is the input to the manifest-
/// fetch fan-out.
async fn collect_manifest_refs(meta: &dyn MetadataStore) -> Result<HashSet<ManifestRef>, GcError> {
    let mut refs: HashSet<ManifestRef> = HashSet::new();
    for r in meta.list_enabled_image_disk_manifest_ids().await? {
        refs.insert(r);
    }
    for (disk, swap) in meta.list_recoverable_snapshot_disk_manifests().await? {
        refs.extend(disk);
        refs.extend(swap);
    }
    for r in meta.list_recoverable_snapshot_memory_manifests().await? {
        refs.insert(r);
    }
    // ADR 0022 Option A: sources #4 + #5 — the per-template base memfile
    // (memory) and its rootfs (disk) companion, pinned for the enabled
    // lifetime independent of the base snapshot row's `recoverable` flag.
    for r in meta
        .list_enabled_image_base_snapshot_memory_manifests()
        .await?
    {
        refs.insert(r);
    }
    for r in meta
        .list_enabled_image_base_snapshot_disk_manifests()
        .await?
    {
        refs.insert(r);
    }
    refs.extend(meta.list_managed_disk_manifests().await?);
    // ADR 0084 §B6: source #6 — cold bases have no root of their own
    // besides this (no `snapshots` row); never a second GC.
    for r in meta.cold_base_manifest_refs().await? {
        refs.insert(r);
    }
    Ok(refs)
}

#[cfg(test)]
mod tests {
    // tests drive a live system; wall clock/OS entropy here is input, not a
    // decision source (ADR 0098 D1)
    #![allow(clippy::disallowed_methods)]

    use std::sync::Arc;

    use async_trait::async_trait;
    use engram_core::traits::{BlobStorage, MetadataStore};
    use engram_core::types::manifest::ManifestRef;
    use engram_core::types::session::{SessionSpec, SessionState};
    use engram_core::types::Session;
    use engram_core::{HostId, MetaError, SandboxId, SessionId};
    use engram_storage_local::LocalBlobStorage;
    use uuid::Uuid;

    use super::*;
    use crate::manifest::ManifestKind;

    /// Minimal MetadataStore mock that overrides only the pin-set
    /// source methods. Other methods fall through to the
    /// trait defaults (Ok(...) / NotFound).
    #[derive(Default)]
    struct PinSetMockMeta {
        enabled: Vec<ManifestRef>,
        snap_disk: Vec<ManifestRef>,
        snap_swap: Vec<ManifestRef>,
        snap_mem: Vec<ManifestRef>,
        managed_disk: Vec<ManifestRef>,
        // ADR 0022 sources #4 + #5.
        enabled_base_mem: Vec<ManifestRef>,
        enabled_base_disk: Vec<ManifestRef>,
        /// Snapshot disk refs revealed on LATER reads, modelling snapshots
        /// recorded while a collect is in flight. Read `k` (0-indexed)
        /// returns `snap_disk` plus `staged[0..k]`, so read 0 sees none of
        /// them and each subsequent read reveals one more.
        staged: Vec<ManifestRef>,
        reads: std::sync::atomic::AtomicUsize,
    }

    #[async_trait]
    impl MetadataStore for PinSetMockMeta {
        // Required trait methods we don't exercise — minimal stubs.
        async fn create_session(&self, _spec: SessionSpec) -> Result<SessionId, MetaError> {
            Err(MetaError::NotFound)
        }
        async fn transition_session_created(
            &self,
            _session_id: SessionId,
            _sandbox_id: SandboxId,
        ) -> Result<u64, MetaError> {
            Err(MetaError::NotFound)
        }
        async fn reserve_and_persist_create(
            &self,
            _ws: engram_core::traits::SessionCreateWriteSet,
            _candidates: &[HostId],
            _affinity_len: usize,
        ) -> Result<engram_core::traits::CreateDisposition, MetaError> {
            Err(MetaError::NotFound)
        }
        async fn get_session(&self, _id: SessionId) -> Result<Session, MetaError> {
            Err(MetaError::NotFound)
        }
        async fn list_active_sessions_with_labels(
            &self,
            _: &engram_core::types::SessionLabels,
        ) -> Result<Vec<Session>, MetaError> {
            Ok(Vec::new())
        }
        async fn transition_session(
            &self,
            _id: SessionId,
            _target: SessionState,
            _: engram_core::types::BindingDisposition,
        ) -> Result<SessionState, MetaError> {
            Err(MetaError::NotFound)
        }
        async fn assign_session_host(
            &self,
            _id: SessionId,
            _host_id: Option<HostId>,
        ) -> Result<(), MetaError> {
            Ok(())
        }
        async fn upsert_host(
            &self,
            _host: engram_core::types::HostRecord,
        ) -> Result<(), MetaError> {
            Ok(())
        }
        async fn list_active_hosts(
            &self,
        ) -> Result<Vec<engram_core::types::HostRecord>, MetaError> {
            Ok(Vec::new())
        }
        async fn set_host_status(
            &self,
            _id: HostId,
            _status: engram_core::types::HostStatus,
        ) -> Result<(), MetaError> {
            Ok(())
        }
        async fn touch_host_heartbeat(
            &self,
            _: HostId,
            _: engram_core::types::host::HostHeartbeat,
        ) -> Result<engram_core::types::host::HeartbeatAck, MetaError> {
            Ok(engram_core::types::host::HeartbeatAck::Accepted)
        }
        async fn set_host_cordon(
            &self,
            _: HostId,
            _: Option<engram_core::types::host::CordonOwner>,
            _: Option<&str>,
        ) -> Result<(), MetaError> {
            Ok(())
        }
        async fn mark_host_dead_if_lease_expired(
            &self,
            _host_id: HostId,
        ) -> Result<Vec<(SessionId, SessionState)>, MetaError> {
            Ok(Vec::new())
        }
        async fn record_snapshot(
            &self,
            _snap: engram_core::types::SnapshotRecord,
        ) -> Result<bool, MetaError> {
            Ok(true)
        }
        async fn list_snapshots_for_session(
            &self,
            _sid: SessionId,
        ) -> Result<Vec<engram_core::types::SnapshotRecord>, MetaError> {
            Ok(Vec::new())
        }
        async fn latest_snapshot_for_session(
            &self,
            _sid: SessionId,
        ) -> Result<Option<engram_core::types::SnapshotRecord>, MetaError> {
            Ok(None)
        }
        async fn append_session_event(
            &self,
            _session_id: SessionId,
            _kind: &str,
            _payload: serde_json::Value,
        ) -> Result<i64, MetaError> {
            Ok(0)
        }
        async fn list_session_events_window(
            &self,
            _session_id: SessionId,
            _cursor: engram_core::types::EventCursor,
            _limit: i64,
            _kinds: &[String],
            _tool_names: &[String],
        ) -> Result<Vec<engram_core::types::PersistedEvent>, MetaError> {
            Ok(Vec::new())
        }
        async fn insert_artifact(
            &self,
            _id: uuid::Uuid,
            _session_id: SessionId,
            _blob_key: &str,
            _media_type: &str,
            _size_bytes: i64,
            _caption: Option<&str>,
            _file_name: Option<&str>,
        ) -> Result<(), MetaError> {
            Ok(())
        }
        async fn get_artifact(
            &self,
            _session_id: SessionId,
            _id: uuid::Uuid,
        ) -> Result<Option<engram_core::types::ArtifactRow>, MetaError> {
            Ok(None)
        }
        async fn artifact_usage(&self, _session_id: SessionId) -> Result<(i64, i64), MetaError> {
            Ok((0, 0))
        }
        async fn upsert_registry_credential(
            &self,
            _cred: engram_core::types::RegistryCredential,
        ) -> Result<(), MetaError> {
            Ok(())
        }
        async fn list_registry_credentials(
            &self,
        ) -> Result<Vec<engram_core::types::RegistryCredential>, MetaError> {
            Ok(Vec::new())
        }
        async fn registry_credential_for_host(
            &self,
            _host: &str,
        ) -> Result<Option<engram_core::types::RegistryCredential>, MetaError> {
            Ok(None)
        }
        async fn delete_registry_credential(&self, _host: &str) -> Result<(), MetaError> {
            Ok(())
        }
        // ADR 0021 P1.5a: the four harness-pack trait methods were retired with the registry.
        async fn upsert_enabled_image(
            &self,
            _image: engram_core::types::EnabledImage,
        ) -> Result<(), MetaError> {
            Ok(())
        }
        async fn list_enabled_images(
            &self,
        ) -> Result<Vec<engram_core::types::EnabledImage>, MetaError> {
            Ok(Vec::new())
        }
        async fn get_enabled_image(
            &self,
            _uri: &str,
        ) -> Result<Option<engram_core::types::EnabledImage>, MetaError> {
            Ok(None)
        }
        async fn get_enabled_image_any(
            &self,
            _uri: &str,
        ) -> Result<Option<engram_core::types::EnabledImage>, MetaError> {
            Ok(None)
        }
        async fn soft_delete_enabled_image(
            &self,
            _uri: &str,
        ) -> Result<engram_core::traits::DisableEnabledImageOutcome, MetaError> {
            Ok(engram_core::traits::DisableEnabledImageOutcome::Disabled)
        }
        async fn delete_enabled_image(&self, _uri: &str) -> Result<(), MetaError> {
            Ok(())
        }
        async fn get_session_secrets(
            &self,
            _session_id: SessionId,
        ) -> Result<Option<engram_core::types::SessionSecrets>, MetaError> {
            Ok(None)
        }
        async fn delete_session_secrets(&self, _session_id: SessionId) -> Result<(), MetaError> {
            Ok(())
        }
        async fn get_session_capabilities(
            &self,
            _: engram_core::SessionId,
        ) -> Result<Vec<engram_core::types::capability::Capability>, engram_core::MetaError>
        {
            Ok(Vec::new())
        }
        async fn get_session_credential_values(
            &self,
            _: engram_core::SessionId,
        ) -> Result<Option<engram_core::types::SessionSecrets>, engram_core::MetaError> {
            unreachable!("chunk GC never resolves inject entries")
        }
        async fn get_session_integration_policy(
            &self,
            _: engram_core::SessionId,
        ) -> Result<Option<String>, engram_core::MetaError> {
            Ok(None)
        }

        // The methods PinSet::collect actually drives.
        async fn list_enabled_image_disk_manifest_ids(
            &self,
        ) -> Result<Vec<ManifestRef>, MetaError> {
            Ok(self.enabled.clone())
        }
        async fn list_recoverable_snapshot_disk_manifests(
            &self,
        ) -> Result<Vec<(Option<ManifestRef>, Option<ManifestRef>)>, MetaError> {
            let k = self
                .reads
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            Ok(self
                .snap_disk
                .iter()
                .chain(self.staged.iter().take(k))
                .map(|r| (Some(*r), None))
                .chain(self.snap_swap.iter().map(|r| (None, Some(*r))))
                .collect())
        }
        async fn list_managed_disk_manifests(&self) -> Result<Vec<ManifestRef>, MetaError> {
            Ok(self.managed_disk.clone())
        }
        async fn list_recoverable_snapshot_memory_manifests(
            &self,
        ) -> Result<Vec<ManifestRef>, MetaError> {
            Ok(self.snap_mem.clone())
        }
        async fn list_enabled_image_base_snapshot_memory_manifests(
            &self,
        ) -> Result<Vec<ManifestRef>, MetaError> {
            Ok(self.enabled_base_mem.clone())
        }
        async fn list_enabled_image_base_snapshot_disk_manifests(
            &self,
        ) -> Result<Vec<ManifestRef>, MetaError> {
            Ok(self.enabled_base_disk.clone())
        }
    }

    /// Write a manifest containing `chunks_bytes` (each entry =
    /// one chunk's contents) into a fresh ChunkStore and return
    /// the resulting ManifestRef. Each entry's bytes are content-
    /// addressed by sha256, so identical content across calls yields
    /// the same `ChunkHash` (used to exercise pin-set dedup).
    async fn seed_manifest(
        store: &ChunkStore,
        chunks_bytes: &[&[u8]],
        kind: ManifestKind,
    ) -> ManifestRef {
        let chunk_size_bytes = kind.default_chunk_size();
        // total_bytes must be > the largest offset in the manifest,
        // per `Manifest::validate`. Offsets are i * chunk_size for
        // i in 0..N, so total_bytes = N * chunk_size is the minimum.
        let total_bytes = (chunks_bytes.len() as u64) * chunk_size_bytes;
        let mut manifest = crate::manifest::Manifest::empty(kind, total_bytes);
        for (i, bytes) in chunks_bytes.iter().enumerate() {
            let hash = store.put_chunk(bytes).await.expect("put chunk");
            manifest.chunks.push(crate::manifest::ChunkRef {
                offset: (i as u64) * chunk_size_bytes,
                hash,
            });
        }
        let r = ManifestRef::new();
        store
            .put_manifest(r, &manifest)
            .await
            .expect("put manifest");
        r
    }

    /// Every shard, no budget: the whole pin set.
    fn spec(concurrency: usize, max_rounds: usize) -> CollectSpec {
        CollectSpec {
            shards: shard_order(0),
            budget_bytes: usize::MAX,
            concurrency,
            max_rounds,
        }
    }

    async fn collect_all(meta: &dyn MetadataStore, store: &ChunkStore) -> Result<PinSet, GcError> {
        PinSet::collect(meta, store, &spec(16, 3))
            .await
            .map(|c| c.pin_set)
    }

    fn fresh_store() -> (ChunkStore, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let blob: Arc<dyn BlobStorage> = Arc::new(LocalBlobStorage::new(dir.path().to_path_buf()));
        let store = ChunkStore::new(blob);
        (store, dir)
    }

    #[tokio::test]
    async fn snapshot_swap_pins_chunks_but_unreferenced_swap_is_collectable() {
        let (store, _dir) = fresh_store();
        let swap = seed_manifest(&store, &[b"swap-live"], ManifestKind::Disk).await;
        seed_manifest(&store, &[b"swap-orphan"], ManifestKind::Disk).await;
        let meta = PinSetMockMeta {
            snap_swap: vec![swap],
            ..Default::default()
        };
        let pins = collect_all(&meta, &store).await.unwrap();
        assert!(pins.may_be_pinned(&crate::manifest::ChunkHash::of(b"swap-live")));
        assert!(!pins.may_be_pinned(&crate::manifest::ChunkHash::of(b"swap-orphan")));
    }

    #[tokio::test]
    async fn empty_meta_yields_empty_pin_set() {
        let (store, _dir) = fresh_store();
        let meta = PinSetMockMeta::default();
        let pin_set = collect_all(&meta, &store).await.expect("collect");
        assert!(pin_set.is_empty(), "empty meta must produce empty pin set");
    }

    #[tokio::test]
    async fn managed_cold_inputs_pin_chunks_without_snapshot_rows() {
        let (store, _dir) = fresh_store();
        let manifest = seed_manifest(&store, &[b"managed-cold-input"], ManifestKind::Disk).await;
        let mut meta = PinSetMockMeta {
            managed_disk: vec![manifest],
            ..Default::default()
        };
        let mut pins = collect_all(&meta, &store).await.expect("collect");
        let initial = ChunkHash::of(b"managed-cold-input");
        assert!(pins.may_be_pinned(&initial));
        assert_eq!(pins.len(), 1);

        // A capture published between promote pages must enter the next pin check.
        let capture = seed_manifest(&store, &[b"managed-capture"], ManifestKind::Disk).await;
        let captured = ChunkHash::of(b"managed-capture");
        assert!(!pins.may_be_pinned(&captured));
        meta.managed_disk.push(capture);
        pins.refresh(&meta, &store, 1, 2).await.expect("refresh");
        assert!(pins.may_be_pinned(&initial));
        assert!(pins.may_be_pinned(&captured));
        assert_eq!(pins.len(), 2);
    }

    #[tokio::test]
    async fn sources_union_with_dedup() {
        let (store, _dir) = fresh_store();

        // Three manifests, three distinct chunk sets.
        let mref_a = seed_manifest(&store, &[b"aaa", b"bbb"], ManifestKind::Disk).await;
        let mref_b = seed_manifest(&store, &[b"ccc", b"ddd"], ManifestKind::Disk).await;
        let mref_c = seed_manifest(&store, &[b"eee", b"fff"], ManifestKind::Memory).await;

        // Reference mref_a from two sources to prove dedup at the
        // manifest level (single fetch, not double).
        let meta = PinSetMockMeta {
            enabled: vec![mref_a],
            snap_disk: vec![mref_a, mref_b],
            snap_mem: vec![mref_c],
            ..Default::default()
        };

        let pin_set = collect_all(&meta, &store).await.expect("collect");
        // 3 manifests × 2 chunks each, all distinct = 6 chunks.
        assert_eq!(pin_set.len(), 6, "union must be 6 distinct chunks");

        // Spot-check membership.
        let hash_aaa = crate::manifest::ChunkHash::of(b"aaa");
        let hash_fff = crate::manifest::ChunkHash::of(b"fff");
        assert!(pin_set.may_be_pinned(&hash_aaa));
        assert!(pin_set.may_be_pinned(&hash_fff));

        let hash_unknown = crate::manifest::ChunkHash::of(b"never-pinned");
        assert!(!pin_set.may_be_pinned(&hash_unknown));
    }

    #[tokio::test]
    async fn base_snapshot_memfile_pinned_via_enabled_image_only() {
        // ADR 0022 sources #4/#5: a base snapshot's memfile (memory) +
        // rootfs (disk) manifests must stay pinned via the enabled_images
        // row even when NO recoverable snapshot references them (i.e. the
        // base snapshot row's `recoverable` flag was cleared while the
        // template is still enabled and has live sharers). Here snap_disk
        // / snap_mem are empty on purpose — the only path to these
        // manifests is the new enabled-image base-snapshot sources.
        let (store, _dir) = fresh_store();
        let base_mem = seed_manifest(&store, &[b"mem-1", b"mem-2"], ManifestKind::Memory).await;
        let base_disk = seed_manifest(&store, &[b"disk-1", b"disk-2"], ManifestKind::Disk).await;

        let meta = PinSetMockMeta {
            enabled_base_mem: vec![base_mem],
            enabled_base_disk: vec![base_disk],
            ..Default::default()
        };

        let pin_set = collect_all(&meta, &store).await.expect("collect");
        assert_eq!(
            pin_set.len(),
            4,
            "both base manifests' chunks must be pinned"
        );
        for c in [b"mem-1".as_slice(), b"mem-2", b"disk-1", b"disk-2"] {
            assert!(
                pin_set.may_be_pinned(&crate::manifest::ChunkHash::of(c)),
                "base-snapshot chunk must be pinned via enabled_images source",
            );
        }
    }

    #[tokio::test]
    async fn shared_chunks_across_manifests_dedup_in_set() {
        let (store, _dir) = fresh_store();

        // Two manifests share one chunk hash by content
        // (content-addressed → same hash).
        let mref_x = seed_manifest(&store, &[b"shared", b"unique-x"], ManifestKind::Disk).await;
        let mref_y = seed_manifest(&store, &[b"shared", b"unique-y"], ManifestKind::Memory).await;

        let meta = PinSetMockMeta {
            snap_disk: vec![mref_x],
            snap_mem: vec![mref_y],
            ..Default::default()
        };

        let pin_set = collect_all(&meta, &store).await.expect("collect");
        // 2 manifests × 2 chunks = 4 slots, but `shared` collides
        // to 1 hash → 3 distinct chunks in the pin set.
        assert_eq!(pin_set.len(), 3, "shared chunk must dedup to 1 entry");
    }

    #[tokio::test]
    async fn manifest_fetch_failure_aborts_collection() {
        let (store, _dir) = fresh_store();
        // Reference a manifest_id that was never committed → fetch
        // returns BlobError::NotFound → GcError::ChunkStore.
        let bogus = ManifestRef {
            manifest_id: Uuid::new_v4(),
            version: 1,
        };
        let meta = PinSetMockMeta {
            enabled: vec![bogus],
            ..Default::default()
        };
        let result = collect_all(&meta, &store).await;
        match result {
            Err(GcError::ChunkStore(_)) => {}
            other => panic!("expected ChunkStore error, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn concurrency_one_still_collects_correctly() {
        let (store, _dir) = fresh_store();
        let mref_a = seed_manifest(&store, &[b"alpha"], ManifestKind::Disk).await;
        let mref_b = seed_manifest(&store, &[b"beta"], ManifestKind::Disk).await;
        let meta = PinSetMockMeta {
            enabled: vec![mref_a, mref_b],
            ..Default::default()
        };
        // Sequential fan-out — proves the bounded path matches the
        // default-concurrency path.
        let pin_set = PinSet::collect(&meta, &store, &spec(1, 3))
            .await
            .map(|c| c.pin_set)
            .expect("collect with concurrency=1");
        assert_eq!(pin_set.len(), 2);
    }

    /// A quiet ref set converges after one fetch round.
    #[tokio::test]
    async fn quiet_ref_set_converges_in_one_round() {
        let (store, _dir) = fresh_store();
        let a = seed_manifest(&store, &[b"a", b"b"], ManifestKind::Disk).await;
        let meta = PinSetMockMeta {
            snap_disk: vec![a],
            ..Default::default()
        };
        let got = PinSet::collect(&meta, &store, &spec(4, 3))
            .await
            .expect("collect");
        assert!(got.convergence.converged, "a quiet ref set must converge");
        assert_eq!(
            got.convergence.rounds, 1,
            "one fetch round, then a quiet re-read"
        );
        assert_eq!(got.pin_set.len(), 2);
    }

    /// A manifest published BETWEEN the fetch and the re-read is picked
    /// up by the next round. This is the exact race the old
    /// `chunk_generation` bracket existed to catch — now caught directly,
    /// at ref granularity, instead of through a lossy proxy.
    #[tokio::test]
    async fn ref_published_mid_collect_is_not_missed() {
        let (store, _dir) = fresh_store();
        let a = seed_manifest(&store, &[b"a"], ManifestKind::Disk).await;
        let late = seed_manifest(&store, &[b"late"], ManifestKind::Disk).await;
        let meta = PinSetMockMeta {
            snap_disk: vec![a],
            staged: vec![late],
            ..Default::default()
        };
        let got = PinSet::collect(&meta, &store, &spec(4, 4))
            .await
            .expect("collect");
        assert!(got.convergence.converged);
        assert_eq!(
            got.convergence.rounds, 2,
            "a second round fetched the late ref"
        );
        assert_eq!(
            got.pin_set.len(),
            2,
            "the mid-collect publish is IN the pin set — missing it is what deletes a live chunk"
        );
    }

    /// A ref set that never goes quiet still returns a USABLE superset:
    /// every ref seen was fetched before the cap. Refusing to drain here
    /// would forfeit reclamation for no safety gain — which is exactly
    /// what the old generation bracket did on 43% of prod sweeps.
    #[tokio::test]
    async fn unconverged_still_holds_every_ref_it_saw() {
        let (store, _dir) = fresh_store();
        let a = seed_manifest(&store, &[b"a"], ManifestKind::Disk).await;
        let mut staged = Vec::new();
        for i in 0..8u8 {
            staged.push(seed_manifest(&store, &[&[b'x', i]], ManifestKind::Disk).await);
        }
        let meta = PinSetMockMeta {
            snap_disk: vec![a],
            staged,
            ..Default::default()
        };
        let got = PinSet::collect(&meta, &store, &spec(4, 2))
            .await
            .expect("collect");
        assert!(
            !got.convergence.converged,
            "a never-quiet ref set hits the cap"
        );
        assert_eq!(got.convergence.rounds, 2, "stopped at max_rounds");
        assert!(
            got.pin_set.len() >= 2,
            "every ref fetched before the cap is present — not an empty or partial set"
        );
    }

    /// The budget drops shards from the END of the spec's order, so what
    /// remains is a prefix, and every remaining shard is complete.
    #[tokio::test]
    async fn budget_drops_trailing_shards_and_keeps_the_rest_complete() {
        let (store, _dir) = fresh_store();
        let bodies: Vec<Vec<u8>> = (0..64u8).map(|i| vec![b'p', i]).collect();
        let refs: Vec<&[u8]> = bodies.iter().map(Vec::as_slice).collect();
        let m = seed_manifest(&store, &refs, ManifestKind::Disk).await;
        let meta = PinSetMockMeta {
            snap_disk: vec![m],
            ..Default::default()
        };
        let order = shard_order(200);
        let budget = 256;
        let got = PinSet::collect(
            &meta,
            &store,
            &CollectSpec {
                shards: order.clone(),
                budget_bytes: budget,
                concurrency: 4,
                max_rounds: 3,
            },
        )
        .await
        .expect("collect")
        .pin_set;

        let covered = got.covered_shards();
        assert!(!covered.is_empty());
        assert!(covered.len() < SHARD_SPACE, "the budget dropped shards");
        assert_eq!(covered, &order[..covered.len()], "a prefix of the order");
        assert!(got.estimated_bytes() <= budget);
        // A covered shard is complete; an uncovered shard reads as pinned,
        // so nothing in it is ever deleted.
        for body in &bodies {
            assert!(got.may_be_pinned(&ChunkHash::of(body)));
        }
    }

    /// A shard larger than the whole budget is still covered: a sweep
    /// that covers nothing never advances.
    #[tokio::test]
    async fn zero_budget_keeps_the_first_shard() {
        let (store, _dir) = fresh_store();
        let m = seed_manifest(&store, &[b"a", b"b", b"c"], ManifestKind::Disk).await;
        let meta = PinSetMockMeta {
            snap_disk: vec![m],
            ..Default::default()
        };
        let first = ChunkHash::of(b"a").as_bytes()[0];
        let got = PinSet::collect(
            &meta,
            &store,
            &CollectSpec {
                shards: shard_order(first),
                budget_bytes: 0,
                concurrency: 4,
                max_rounds: 3,
            },
        )
        .await
        .expect("collect")
        .pin_set;
        assert_eq!(got.covered_shards(), &[first]);
        assert!(got.may_be_pinned(&ChunkHash::of(b"a")));
    }

    /// A refresh fetches only refs it has not folded in. The first
    /// manifest is deleted from storage after the collect: a refresh that
    /// re-fetched it would fail. The new manifest's chunks are folded in,
    /// and a ref that left the ref set stays folded in (a superset).
    #[tokio::test]
    async fn refresh_fetches_only_new_refs() {
        let (store, dir) = fresh_store();
        let first = seed_manifest(&store, &[b"first"], ManifestKind::Disk).await;
        let mut meta = PinSetMockMeta {
            snap_disk: vec![first],
            ..Default::default()
        };
        let mut pins = PinSet::collect(&meta, &store, &spec(4, 3))
            .await
            .expect("collect")
            .pin_set;

        std::fs::remove_file(dir.path().join(first.storage_key())).expect("delete first");
        let second = seed_manifest(&store, &[b"second"], ManifestKind::Disk).await;
        meta.snap_disk = vec![second];
        // A new store over the same storage: its manifest cache is empty,
        // so a re-fetch of `first` would fail instead of hitting memory.
        let store = ChunkStore::new(Arc::new(LocalBlobStorage::new(dir.path().to_path_buf())));

        let refreshed = pins.refresh(&meta, &store, 4, 3).await.expect("refresh");
        assert_eq!(refreshed.rounds, 1, "one round, for the new ref only");
        assert!(pins.may_be_pinned(&ChunkHash::of(b"second")));
        assert!(pins.may_be_pinned(&ChunkHash::of(b"first")), "a superset");

        let quiet = pins.refresh(&meta, &store, 4, 3).await.expect("refresh");
        assert_eq!(quiet.rounds, 0, "no new ref, no fetch");
    }

    /// Every shard's table fills and doubles at about the same time,
    /// because hashes spread evenly. The budget must hold through those
    /// doublings, not only after a whole manifest is folded in.
    #[test]
    fn budget_holds_after_every_insert_while_shards_grow_together() {
        let order: Vec<u8> = (0..16).collect();
        let budget = 64 * 1024;
        let mut set = PinSet::covering(&order, budget);
        let mut inserted = Vec::new();
        for i in 0u32..40_000 {
            let hash = ChunkHash::of(&i.to_le_bytes());
            let mut bytes = *hash.as_bytes();
            bytes[0] = (i % 16) as u8;
            let hash = ChunkHash::from_bytes(bytes);
            set.insert(&hash);
            inserted.push(hash);
            assert!(
                set.covered_shards().len() == 1 || set.estimated_bytes() <= budget,
                "over budget after insert {i}: {} > {budget}",
                set.estimated_bytes()
            );
        }
        let covered = set.covered_shards().len();
        assert!(covered < order.len(), "the budget dropped shards");
        assert_eq!(set.covered_shards(), &order[..covered]);
        for hash in &inserted {
            if set.covers(hash.as_bytes()[0]) {
                assert!(set.may_be_pinned(hash), "a covered shard is complete");
            }
        }
    }

    /// The set keys on 8 bytes of the hash, so a hash that shares the
    /// shard byte and those 8 bytes with a pinned one reads as pinned —
    /// the safe direction. A hash that differs in them reads as unpinned.
    #[test]
    fn key_match_reads_as_pinned_and_a_different_key_does_not() {
        let mut pinned = [0u8; 32];
        pinned[0] = 7;
        pinned[1..9].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        pinned[31] = 0xAA;
        let mut set = PinSet::covering(&[7], usize::MAX);
        set.insert(&ChunkHash::from_bytes(pinned));

        let mut same_key = pinned;
        same_key[31] = 0xBB;
        assert!(set.may_be_pinned(&ChunkHash::from_bytes(same_key)));

        let mut other_key = pinned;
        other_key[8] ^= 1;
        assert!(!set.may_be_pinned(&ChunkHash::from_bytes(other_key)));
    }
}
