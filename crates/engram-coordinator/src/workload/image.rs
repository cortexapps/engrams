use engram_core::types::{snapshot::SnapshotMetadata, SnapshotRecord};
use std::collections::HashMap;
pub(crate) struct ImageRestore {
    pub snapshot: SnapshotRecord,
    pub env: HashMap<String, String>,
}

impl ImageRestore {
    pub(crate) fn into_restore_parts(self) -> (SnapshotMetadata, HashMap<String, String>) {
        let record = self.snapshot;
        let base_snapshot_id = record.id;
        let metadata = SnapshotMetadata {
            base_memory_manifest: None,
            base_disk_manifest: None,
            migration_source: None,
            id: base_snapshot_id,
            size_bytes: record.size_bytes,
            created_at: record.created_at,
            image_version: record.image_version,
            swap_manifest: record.swap_manifest,
            disk_manifest: record.disk_manifest,
            memory_manifest: record.memory_manifest,
            source_sandbox_id: None,
            state_blob_key: Some(engram_chunk_store::snapshot_blob::state_blob_key(
                base_snapshot_id,
            )),
            sidecar_blob_key: Some(engram_chunk_store::snapshot_blob::sidecar_blob_key(
                base_snapshot_id,
            )),
            rootfs_blob_key: None,
            // The canonical working-set trace is never produced, so the host
            // always falls back to full-manifest memory-chunk prefetch.
            working_set_blob_key: None,
            aux_bundles: record.aux_bundles,
            // Issue #529: restore-side reconstruction, not a fresh capture.
            paused_at: None,
            // ADR 0095: fresh create from the image base: ready_images-gated placement means the chunks are already pinned local.
            peer_hints: Vec::new(),
        };
        (metadata, self.env)
    }
}
