//! Session checkpoint and migration workers for a durable host.
use crate::{
    checkpoint, coord_client::HttpCoordClient, migration, pooled_backend::PooledBackend, HostAgent,
};
use engram_core::{traits::SandboxBackend, HostId};
use engram_host_core::CoordControlPlane;
use futures::FutureExt as _;
use std::{sync::Arc, time::Duration};

pub(super) fn configure(backend: PooledBackend, host: &HostAgent) -> PooledBackend {
    let supported = host.sandbox.supports_diff_checkpoints();
    if host.chunk_store.is_some() && supported {
        backend.with_checkpoint_dir(host.cfg.work_dir.join("checkpoints"))
    } else {
        backend
    }
}

pub(super) fn start_workers(backend: Arc<PooledBackend>, sandbox: &dyn SandboxBackend) {
    if sandbox.supports_diff_checkpoints() {
        checkpoint::spawn_checkpoint_driver(
            backend.clone(),
            checkpoint::CheckpointConfig::from_env(),
        );
    }
    // Redrive finalizations left on disk by the previous host process.
    tokio::spawn(async move {
        backend.resume_pending_finalizes().await;
    });
}

pub(super) fn spawn_export_sweep(
    backend: Arc<PooledBackend>,
    host: HostId,
    coord: HttpCoordClient,
) {
    tokio::spawn(async move {
        let mut tick = engram_core::periodic(Duration::from_secs(30));
        loop {
            tick.tick().await;
            run_once(&backend, host, &coord).await;
        }
    });
}

async fn run_once(backend: &PooledBackend, host: HostId, coord: &dyn CoordControlPlane) {
    for (sandbox_id, session, export_id) in backend.expired_migration_exports() {
        // One panicking export must not disable the sweep for later migrations.
        let outcome = std::panic::AssertUnwindSafe(async {
            let ownership = match session {
                Some(session_id) => coord
                    .sandbox_ownership(host, session_id, sandbox_id)
                    .await
                    .ok(),
                None => None,
            };
            let state_served = backend.migration_state_served(sandbox_id);
            let verdict = migration::ttl_verdict(session.is_some(), ownership, state_served);
            tracing::warn!(
                %sandbox_id, ?session, ?verdict,
                "migration export exceeded TTL with no commit/abort"
            );
            if let Err(e) = backend
                .run_export_ttl_verdict(sandbox_id, &export_id, verdict)
                .await
            {
                tracing::warn!(%sandbox_id, error = %e, "export TTL verdict failed");
            }
        })
        .catch_unwind()
        .await;
        if outcome.is_err() {
            tracing::error!(
                %sandbox_id,
                "migration TTL sweep iteration panicked; contained — sweep continues"
            );
        }
    }
}
