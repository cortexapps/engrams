//! The deployment fixes one lifecycle for every session in the fleet.
use crate::{availability::WakePolicy, state::SharedState, ApiError};
use engram_core::{traits::MetadataStore, SessionId, SessionState};

#[cfg(feature = "durability")]
pub use crate::durability::DurableLifecycle as Lifecycle;
#[cfg(not(feature = "durability"))]
pub use crate::ephemeral::EphemeralLifecycle as Lifecycle;

pub(crate) trait SessionLifecycle {
    const DURABLE: bool;

    fn start_retirement(self, state: &SharedState);

    async fn ensure_available(
        state: &SharedState,
        id: SessionId,
        wake: WakePolicy,
    ) -> Result<(), ApiError>;

    /// None defers settlement until the next sweep.
    async fn host_loss_target(meta: &dyn MetadataStore, id: SessionId) -> Option<SessionState>;
}
