//! Guest control health is independent of snapshot persistence.
use crate::pooled_backend::PooledBackend;
use engram_core::{traits::SandboxBackend as _, SandboxId, SessionId};
use std::sync::Arc;

#[cfg(not(feature = "durability"))]
pub(crate) fn spawn(backend: Arc<PooledBackend>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = engram_core::periodic(std::time::Duration::from_secs(30));
        loop {
            tick.tick().await;
            run_once(&backend);
        }
    })
}

#[cfg(not(feature = "durability"))]
fn run_once(backend: &Arc<PooledBackend>) {
    for (sandbox, session) in backend.bound_guests() {
        confirm_failure(backend, sandbox, session);
    }
}

// A busy VM can time out. Only explicit socket failures count.
pub(crate) fn confirm_failure(
    backend: &Arc<PooledBackend>,
    sandbox_id: SandboxId,
    session_id: SessionId,
) {
    if backend.try_begin_dead_probe(sandbox_id) {
        let backend = Arc::clone(backend);
        tokio::spawn(async move {
            let mut dead_probes = 0u32;
            for _ in 0..3 {
                match backend.probe_sandbox(sandbox_id).await {
                    Ok(p) if p.control_alive == Some(false) => dead_probes += 1,
                    _ => break,
                }
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
            if dead_probes == 3 && backend.still_bound(sandbox_id, session_id) {
                tracing::error!(
                    %sandbox_id,
                    %session_id,
                    "guest control plane is dead (3/3 definitive socket failures); \
                     advertising unreachable (ADR 0091)",
                );
                backend.mark_guest_unreachable(sandbox_id, session_id);
            }
            backend.end_dead_probe(sandbox_id);
        });
    }
}
