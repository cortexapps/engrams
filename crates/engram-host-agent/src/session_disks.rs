//! Disk ownership follows the session lifecycle, including after host restart.
use crate::pooled_backend::PooledBackend;
use engram_core::SandboxId;
use engram_host_core::{
    session_volumes::{Lineage, Report},
    SessionVolumes,
};
use std::io;

#[cfg(feature = "durability")]
pub(crate) type Disks = DurableDisks;
#[cfg(not(feature = "durability"))]
pub(crate) type Disks = EphemeralDisks;

pub(crate) trait SessionDiskPolicy {
    const NEW_LINEAGE: Lineage;
    async fn release(volumes: &SessionVolumes, id: SandboxId) -> io::Result<()>;
    async fn reconcile(
        backend: &PooledBackend,
        volumes: &SessionVolumes,
        live: Vec<SandboxId>,
    ) -> io::Result<Report>;
    async fn maintain(volumes: &SessionVolumes);
}

#[cfg(feature = "durability")]
pub(crate) struct DurableDisks;

#[cfg(feature = "durability")]
impl SessionDiskPolicy for DurableDisks {
    const NEW_LINEAGE: Lineage = Lineage::Published;

    async fn release(volumes: &SessionVolumes, id: SandboxId) -> io::Result<()> {
        volumes.release(id).await
    }

    async fn reconcile(
        backend: &PooledBackend,
        volumes: &SessionVolumes,
        live: Vec<SandboxId>,
    ) -> io::Result<Report> {
        let finalizer = backend.eviction_finalizer();
        crate::eviction_finalize::reconcile_volumes(volumes, finalizer.as_ref(), live).await
    }

    /// Reap to twice the placement floor so the host stays eligible.
    async fn maintain(volumes: &SessionVolumes) {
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
}

#[cfg(any(test, not(feature = "durability")))]
pub(crate) struct EphemeralDisks;

#[cfg(any(test, not(feature = "durability")))]
impl SessionDiskPolicy for EphemeralDisks {
    const NEW_LINEAGE: Lineage = Lineage::Local;

    async fn release(volumes: &SessionVolumes, id: SandboxId) -> io::Result<()> {
        volumes.release_ephemeral(id).await
    }

    async fn reconcile(
        _: &PooledBackend,
        volumes: &SessionVolumes,
        live: Vec<SandboxId>,
    ) -> io::Result<Report> {
        volumes.reconcile_ephemeral(&live).await
    }

    async fn maintain(volumes: &SessionVolumes) {
        match volumes.retry_purges().await {
            Ok(report) => {
                for (name, error) in report.failed {
                    tracing::warn!(volume = %name, %error, "session disk purge failed");
                }
            }
            Err(error) => {
                tracing::warn!(%error, "session disk purge scan failed")
            }
        }
    }
}
