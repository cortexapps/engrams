use engram_core::traits::storage::BlobStorage;
use engram_core::types::manifest::ManifestRef;
#[cfg(any(feature = "durability", test))]
use engram_core::types::snapshot::SnapshotRecord;

/// Portable FC blob keys (`state.bin` + sidecar) for a snapshot,
/// derived from its id via the canonical key scheme. Only a
/// memory-bearing FC snapshot uploads these to BlobStorage, so return
/// `(None, None)` for anything else — `materialize_state_if_missing`
/// hard-errors on a missing blob, so a relocated restore must not be
/// pointed at artifacts that were never uploaded (VZ disk-only /
/// pre-chunk FC). See ADR 0028 (cross-host recovery).
#[cfg(any(test, feature = "durability"))]
pub(crate) fn portable_blob_keys(
    id: engram_core::types::SnapshotId,
    memory_manifest: Option<&ManifestRef>,
) -> (Option<String>, Option<String>) {
    if memory_manifest.is_some() {
        (
            Some(engram_chunk_store::snapshot_blob::state_blob_key(id)),
            Some(engram_chunk_store::snapshot_blob::sidecar_blob_key(id)),
        )
    } else {
        (None, None)
    }
}

/// ADR 0009 Phase 2: HEAD-verify the chunked manifests are durable
/// in BlobStorage. Returns `true` only when every present manifest
/// ref responds HEAD-ok; a backend that produced no manifests at
/// all (process; legacy) returns `false` so a sandbox-loss
/// reconcile transitions the session to `Dead` rather than promising
/// an Idle/resume path that can't be delivered.
///
/// Transient blob outages flip the column false, which means the
/// session would Dead-on-sandbox-loss instead of Idle. That's the
/// safe direction: a snapshot that was uploaded a few seconds ago
/// but failed HEAD here may still be recoverable, but until the
/// chunk-store GC actually reaps it the column will be re-flipped
/// to true on the next snapshot. Idle-when-not-actually-recoverable
/// is the worse failure (user clicks resume, gets `blob not found`).
pub async fn verify_snapshot_recoverable(
    blob: &(dyn BlobStorage + 'static),
    disk: Option<&ManifestRef>,
    memory: Option<&ManifestRef>,
    swap: Option<&ManifestRef>,
) -> bool {
    // S4: swap alone cannot restore a guest; root or memory must also exist.
    let any_present = disk.is_some() || memory.is_some();
    let heads = [("disk", disk), ("memory", memory), ("swap", swap)]
        .into_iter()
        .filter_map(|(kind, reference)| reference.map(|r| (kind, r.storage_key())))
        .map(|(kind, key)| async move {
            match blob.head(&key).await {
                Ok(_) => true,
                Err(error) => {
                    tracing::warn!(kind, manifest_key = %key, %error,
                        "manifest HEAD failed; snapshot recorded as not-recoverable");
                    false
                }
            }
        });
    futures::future::join_all(heads)
        .await
        .into_iter()
        .all(|ok| ok)
        && any_present
}

/// ADR 0034 durability: resume-time re-verification that a snapshot's
/// backing artifacts still exist before we commit to restoring from it.
/// Distinct from `verify_snapshot_recoverable` (which runs at capture
/// time and only checks the chunked manifests): this also HEADs the
/// portable `state.bin` + `sidecar.json` blobs a memory-bearing FC
/// snapshot restores from — exactly the blobs the eviction/checkpoint
/// abort path deletes, and which the stored
/// `recoverable` flag does not re-check once it went stale. A few HEADs,
/// cheap relative to the chunk prefetch a doomed restore would waste.
#[cfg(any(test, feature = "durability"))]
pub(crate) async fn snapshot_artifacts_present(
    blob: &(dyn BlobStorage + 'static),
    record: &SnapshotRecord,
) -> bool {
    // The eviction/checkpoint abort race only deletes a memory-bearing
    // FC snapshot's portable artifacts (state.bin/sidecar); the chunk
    // manifests are content-addressed and pin-protected. A capture with
    // no memory manifest (disk-only VZ, or a Process/local snapshot that
    // restores from its on-host dir) is not subject to this failure mode
    // and resumes as it always has — don't second-guess it here, or
    // we'd wrongly skip a perfectly good local snapshot.
    let Some(memory) = record.memory_manifest.as_ref() else {
        return true;
    };
    // Memory-bearing FC snapshot: re-verify the chunk manifests AND the
    // portable state.bin + sidecar blobs the abort path deletes: the
    // manifests can survive while state/sidecar do not, and the row
    // still says recoverable=true.
    // The HEADs are independent, so they run together.
    let portable = [
        engram_chunk_store::snapshot_blob::state_blob_key(record.id),
        engram_chunk_store::snapshot_blob::sidecar_blob_key(record.id),
    ]
    .map(|key| async move {
        match blob.head(&key).await {
            Ok(_) => true,
            Err(e) => {
                tracing::warn!(
                    snapshot_id = %record.id,
                    key = %key,
                    error = %e,
                    "resume: portable snapshot artifact missing in BlobStorage",
                );
                false
            }
        }
    });
    let (manifests, portable) = futures::join!(
        verify_snapshot_recoverable(
            blob,
            record.disk_manifest.as_ref(),
            Some(memory),
            record.swap_manifest.as_ref(),
        ),
        futures::future::join_all(portable),
    );
    manifests && portable.into_iter().all(|ok| ok)
}

#[cfg(test)]
// tests drive a live system; wall clock/OS entropy here is input, not a decision source (ADR 0098 D1)
#[allow(clippy::disallowed_methods)]
mod recoverable_tests {
    use super::*;
    use engram_storage_local::LocalBlobStorage;
    use std::sync::Arc;
    use uuid::Uuid;

    fn make_blob() -> (Arc<LocalBlobStorage>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        (Arc::new(LocalBlobStorage::new(dir.path())), dir)
    }

    fn make_ref() -> ManifestRef {
        ManifestRef {
            manifest_id: Uuid::new_v4(),
            version: 1,
        }
    }

    #[tokio::test]
    async fn returns_false_when_no_manifests_present() {
        // Process backend produces neither disk nor memory manifest.
        // Phase 2's contract: no manifests → reconcile flips to Dead
        // on sandbox loss, not Idle (no chunked artifact to resume).
        let (blob, _g) = make_blob();
        let r = verify_snapshot_recoverable(blob.as_ref(), None, None, None).await;
        assert!(!r);
    }

    #[tokio::test]
    async fn returns_true_when_both_manifests_head_ok() {
        let (blob, _g) = make_blob();
        let disk = make_ref();
        let mem = make_ref();
        // Seed the manifest keys with arbitrary bytes; HEAD only
        // cares about existence + size, not content.
        blob.put(&disk.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        blob.put(&mem.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        let r = verify_snapshot_recoverable(blob.as_ref(), Some(&disk), Some(&mem), None).await;
        assert!(r, "both manifests durable → recoverable=true");
    }

    #[tokio::test]
    async fn returns_false_when_disk_manifest_missing() {
        let (blob, _g) = make_blob();
        let disk = make_ref();
        // Don't seed; HEAD will fail.
        let r = verify_snapshot_recoverable(blob.as_ref(), Some(&disk), None, None).await;
        assert!(!r);
    }

    #[tokio::test]
    async fn returns_false_when_memory_manifest_missing_with_present_disk() {
        let (blob, _g) = make_blob();
        let disk = make_ref();
        let mem = make_ref();
        blob.put(&disk.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        // mem not seeded.
        let r = verify_snapshot_recoverable(blob.as_ref(), Some(&disk), Some(&mem), None).await;
        assert!(
            !r,
            "any missing manifest disqualifies recoverable (partial recovery is worse than Dead)"
        );
    }

    #[tokio::test]
    async fn returns_true_for_disk_only_when_memory_absent_by_design() {
        // VZ disk-only snapshots intentionally have no memory manifest.
        // recoverable should still be true if the disk manifest is durable.
        let (blob, _g) = make_blob();
        let disk = make_ref();
        blob.put(&disk.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        let r = verify_snapshot_recoverable(blob.as_ref(), Some(&disk), None, None).await;
        assert!(r, "disk-only snapshots are recoverable on cold-boot");
    }

    #[tokio::test]
    async fn snapshot_swap_manifest_must_be_durable() {
        let (blob, _guard) = make_blob();
        let disk = make_ref();
        let swap = make_ref();
        blob.put(&disk.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        assert!(!verify_snapshot_recoverable(blob.as_ref(), Some(&disk), None, Some(&swap)).await);
        blob.put(&swap.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        assert!(verify_snapshot_recoverable(blob.as_ref(), Some(&disk), None, Some(&swap)).await);
    }

    fn make_record(
        id: engram_core::types::SnapshotId,
        disk: Option<ManifestRef>,
        memory: Option<ManifestRef>,
    ) -> SnapshotRecord {
        SnapshotRecord {
            id,
            session_id: None,
            host_id: None,
            image_version: "test:v1".into(),
            size_bytes: 0,
            created_at: chrono::Utc::now(),
            last_accessed_at: chrono::Utc::now(),
            swap_manifest: None,
            disk_manifest: disk,
            memory_manifest: memory,
            recoverable: true,
            aux_bundles: Vec::new(),
            events_cursor: None,
            fc_snapshot_version: None,
        }
    }

    #[tokio::test]
    async fn artifacts_present_true_when_manifests_and_state_sidecar_seeded() {
        let (blob, _g) = make_blob();
        let id = engram_core::types::SnapshotId::new();
        let disk = make_ref();
        let mem = make_ref();
        blob.put(&disk.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        blob.put(&mem.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        blob.put(
            &engram_chunk_store::snapshot_blob::state_blob_key(id),
            b"x".to_vec().into(),
        )
        .await
        .unwrap();
        blob.put(
            &engram_chunk_store::snapshot_blob::sidecar_blob_key(id),
            b"{}".to_vec().into(),
        )
        .await
        .unwrap();
        let rec = make_record(id, Some(disk), Some(mem));
        assert!(snapshot_artifacts_present(blob.as_ref(), &rec).await);
    }

    #[tokio::test]
    async fn artifacts_present_false_when_sidecar_blob_deleted() {
        // The chunked manifests survive
        // (content-addressed, shared), but the abort path deleted the
        // per-snapshot state.bin/sidecar — so the `recoverable = true`
        // row is stale and the resume would die reading manifest.json.
        let (blob, _g) = make_blob();
        let id = engram_core::types::SnapshotId::new();
        let disk = make_ref();
        let mem = make_ref();
        blob.put(&disk.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        blob.put(&mem.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        // state.bin present but sidecar deliberately NOT seeded.
        blob.put(
            &engram_chunk_store::snapshot_blob::state_blob_key(id),
            b"x".to_vec().into(),
        )
        .await
        .unwrap();
        let rec = make_record(id, Some(disk), Some(mem));
        assert!(
            !snapshot_artifacts_present(blob.as_ref(), &rec).await,
            "a missing sidecar blob must disqualify the snapshot even though its \
             manifests survive — this is what lets resume fall back to the prior checkpoint",
        );
    }

    #[tokio::test]
    async fn artifacts_present_skips_state_sidecar_for_disk_only() {
        // A disk-only snapshot (no memory manifest) takes the cold-boot
        // path and never materializes the FC state.bin/sidecar, so they
        // must not be required.
        let (blob, _g) = make_blob();
        let id = engram_core::types::SnapshotId::new();
        let disk = make_ref();
        blob.put(&disk.storage_key(), b"{}".to_vec().into())
            .await
            .unwrap();
        let rec = make_record(id, Some(disk), None);
        assert!(
            snapshot_artifacts_present(blob.as_ref(), &rec).await,
            "disk-only snapshot must not require FC state/sidecar blobs",
        );
    }

    #[test]
    fn portable_blob_keys_set_only_for_memory_bearing() {
        let id = engram_core::types::SnapshotId::new();
        // Memory-bearing FC snapshot → derive the portable state/sidecar
        // keys so a relocated resume materializes them from BlobStorage.
        let m = make_ref();
        let (s, sc) = portable_blob_keys(id, Some(&m));
        assert!(s.as_deref().unwrap().ends_with("/state.bin"), "{s:?}");
        assert!(s.as_deref().unwrap().contains(&id.to_string()), "{s:?}");
        assert!(sc.as_deref().unwrap().ends_with("/sidecar.json"), "{sc:?}");
        // Disk-only / non-FC → None, so a relocated restore doesn't chase
        // state/sidecar artifacts that were never uploaded (materialize
        // hard-errors on a missing blob).
        assert_eq!(portable_blob_keys(id, None), (None, None));
    }
}
