use crate::pooled_backend::PooledBackend;
use engram_core::SandboxId;
use engram_host_core::{
    session_volumes::{Lineage, Report},
    SessionVolumes,
};

pub(crate) const NEW_LINEAGE: Lineage = Lineage::Local;

pub(crate) async fn release(volumes: &SessionVolumes, id: SandboxId) -> std::io::Result<()> {
    volumes.release_ephemeral(id).await
}

pub(crate) async fn reconcile(
    _: &PooledBackend,
    volumes: &SessionVolumes,
    live: Vec<SandboxId>,
) -> std::io::Result<Report> {
    volumes.reconcile_ephemeral(&live).await
}

pub(crate) async fn maintain(volumes: &SessionVolumes) {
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
