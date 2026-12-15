//! Disk ownership follows the session lifecycle, including after host restart.
use crate::pooled_backend::PooledBackend;
use engram_core::types::{manifest::ManifestRef, snapshot::DiskRole};
use engram_core::{SandboxError, SandboxId, SessionId};
use engram_host_core::{
    session_volumes::{Lineage, Report, Source},
    SessionVolumes,
};
use std::io;

/// Image builders leave swap inactive. A session kernel can reference any swap slot.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SnapshotDisks {
    Image,
    Session,
}

pub(crate) struct RestoreDisks {
    pub root: Source,
    pub swap: Option<Source>,
    pub trace_lineage_id: Option<SessionId>,
}

impl SnapshotDisks {
    pub(crate) async fn plan(
        self,
        src: &std::path::Path,
        metadata: &engram_core::types::snapshot::SnapshotMetadata,
    ) -> Result<RestoreDisks, SandboxError> {
        #[derive(serde::Deserialize)]
        struct Sidecar {
            spec: Geometry,
            trace_lineage_id: Option<SessionId>,
        }
        #[derive(serde::Deserialize)]
        struct Geometry {
            swap_mib: Option<u32>,
        }

        let bytes = tokio::fs::read(src.join("manifest.json"))
            .await
            .map_err(|e| SandboxError::Snapshot(format!("read snapshot sidecar: {e}")))?;
        let sidecar: Sidecar = serde_json::from_slice(&bytes)
            .map_err(|e| SandboxError::Snapshot(format!("parse snapshot sidecar: {e}")))?;
        let manifest = metadata.disk_manifest.ok_or_else(|| {
            SandboxError::MemoryImageUnusable("snapshot has no disk manifest".into())
        })?;
        let root = match self {
            Self::Image => Source::Fork { manifest },
            Self::Session => Source::Continue {
                manifest,
                first_touch: Vec::new(),
            },
        };
        Ok(RestoreDisks {
            root,
            swap: self.swap_source(sidecar.spec.swap_mib, metadata.swap_manifest)?,
            trace_lineage_id: sidecar.trace_lineage_id,
        })
    }

    pub(crate) fn swap_source(
        self,
        mib: Option<u32>,
        manifest: Option<ManifestRef>,
    ) -> Result<Option<Source>, SandboxError> {
        match (self, mib.unwrap_or(0), manifest) {
            (_, 0, None) => Ok(None),
            (_, 0, Some(_)) => Err(SandboxError::MemoryImageUnusable(
                "swap manifest has no device geometry".into(),
            )),
            (Self::Image, _, Some(_)) => Err(SandboxError::Snapshot(
                "base snapshot contains swap state".into(),
            )),
            (Self::Image, size, None) => Ok(Some(Source::Empty {
                size_bytes: u64::from(size) << 20,
            })),
            (Self::Session, _, Some(manifest)) => Ok(Some(Source::Continue {
                manifest,
                first_touch: Vec::new(),
            })),
            (Self::Session, _, None) => Err(SandboxError::MemoryImageUnusable(
                "session snapshot has no swap manifest for its swap device".into(),
            )),
        }
    }

    pub(crate) async fn capture_roles(
        self,
        volumes: &SessionVolumes,
        id: SandboxId,
        backend: &dyn engram_core::traits::SandboxBackend,
    ) -> Result<&'static [DiskRole], SandboxError> {
        // Always take the root. An attached device must survive a missing volume listing.
        if self == Self::Session
            && (backend.swap_device(id).is_some()
                || volumes
                    .roles(id)
                    .await
                    .map_err(|e| SandboxError::Snapshot(e.to_string()))?
                    .contains(&DiskRole::Swap))
        {
            Ok(&DiskRole::ALL)
        } else {
            Ok(&[DiskRole::Root])
        }
    }
}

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
