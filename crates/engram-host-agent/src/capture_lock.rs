//! The per-sandbox capture locks and the `host.capture_lock_wait` span
//! that times each acquisition.

use std::sync::Arc;

use engram_core::SandboxId;
use tokio::sync::{Mutex, OwnedMutexGuard};
use tracing::Instrument as _;

/// One lock of the gate, with the last user that took it.
#[derive(Default)]
struct TrackedLock {
    mutex: Arc<Mutex<()>>,
    /// The last user that took the lock, so its holder while it is held.
    holder: parking_lot::Mutex<&'static str>,
}

impl TrackedLock {
    async fn acquire(
        &self,
        sandbox_id: SandboxId,
        lock: &'static str,
        user: &'static str,
    ) -> OwnedMutexGuard<()> {
        let span = tracing::info_span!(
            "host.capture_lock_wait",
            %sandbox_id,
            lock,
            waiter = user,
            holder = tracing::field::Empty,
        );
        let guard = match Arc::clone(&self.mutex).try_lock_owned() {
            Ok(guard) => guard,
            Err(_) => {
                span.record("holder", *self.holder.lock());
                Arc::clone(&self.mutex).lock_owned().instrument(span).await
            }
        };
        *self.holder.lock() = user;
        guard
    }

    fn is_held(&self) -> bool {
        self.mutex.try_lock().is_err()
    }
}

/// The per-sandbox capture locks. Take `serial` before `quiesce`.
#[derive(Default)]
pub(crate) struct CaptureGate {
    /// The capture lock: serializes captures, held through the post phase.
    serial: TrackedLock,
    /// Held by a capture from before its pause until its guest resumes,
    /// and by `start_agent` (ADR 0123 D4: a `SpawnHarness`, which arms
    /// swap, never straddles a pause). The post phase reads only what the
    /// pause froze — the disk snapshots, the FC staging files, the chain
    /// head cloned under `serial` — so it runs without this lock.
    quiesce: TrackedLock,
}

impl CaptureGate {
    pub(crate) async fn serialize(
        &self,
        sandbox_id: SandboxId,
        user: &'static str,
    ) -> OwnedMutexGuard<()> {
        self.serial.acquire(sandbox_id, "serial", user).await
    }

    pub(crate) async fn quiesce(
        &self,
        sandbox_id: SandboxId,
        user: &'static str,
    ) -> OwnedMutexGuard<()> {
        self.quiesce.acquire(sandbox_id, "quiesce", user).await
    }

    /// Whether a capture or a harness spawn holds either lock.
    pub(crate) fn in_flight(&self) -> bool {
        self.serial.is_held() || self.quiesce.is_held()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_waiter_takes_the_lock_after_the_holder_releases_it() {
        let gate = Arc::new(CaptureGate::default());
        let id = SandboxId::new();
        let held = gate.serialize(id, "periodic_checkpoint").await;
        assert!(gate.in_flight());

        let waiter = tokio::spawn({
            let gate = Arc::clone(&gate);
            async move {
                drop(gate.serialize(id, "snapshot_rpc").await);
            }
        });
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
        drop(held);
        waiter.await.unwrap();
        assert!(!gate.in_flight());
        assert_eq!(*gate.serial.holder.lock(), "snapshot_rpc");
    }

    #[tokio::test]
    async fn the_two_locks_are_independent() {
        let gate = CaptureGate::default();
        let id = SandboxId::new();
        let _serial = gate.serialize(id, "eviction_capture").await;
        drop(gate.quiesce(id, "start_agent").await);
        assert!(gate.in_flight());
    }
}
