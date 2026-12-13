use crate::pooled_backend::PooledBackend;
use engram_core::SandboxId;
use engram_host_core::{
    session_volumes::{Lineage, Report},
    SessionVolumes,
};

pub(crate) const NEW_LINEAGE: Lineage = Lineage::Published;

pub(crate) async fn release(volumes: &SessionVolumes, id: SandboxId) -> std::io::Result<()> {
    volumes.release(id).await
}

pub(crate) async fn reconcile(
    backend: &PooledBackend,
    volumes: &SessionVolumes,
    live: Vec<SandboxId>,
) -> std::io::Result<Report> {
    let finalizer = backend.eviction_finalizer();
    crate::eviction_finalize::reconcile_volumes(volumes, finalizer.as_ref(), live).await
}

/// Purge released sandboxes' kept checkpoint volumes until the pool
/// holds twice the placement floor free, so the host stays placeable
/// before the coordinator stops choosing it.
pub(crate) async fn maintain(volumes: &SessionVolumes) {
    match volumes
        .reap(2 * engram_core::types::host::pool_data_floor_bytes())
        .await
    {
        Ok(report) => {
            if !report.deleted.is_empty() {
                tracing::info!(
                    deleted = report.deleted.len(),
                    "reaped kept checkpoint volumes for pool space"
                );
            }
            for (name, error) in &report.failed {
                tracing::warn!(volume = %name, %error, "kept checkpoint reap: purge failed");
            }
        }
        Err(error) => tracing::warn!(%error, "kept checkpoint reap failed"),
    }
}
