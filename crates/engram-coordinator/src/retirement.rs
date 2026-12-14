//! Retirement waits for the store's capacity and ownership checks.
use crate::state::SharedState;
use engram_core::types::host::RetirementGrant;

pub(crate) async fn grant_if_empty(
    state: &SharedState,
    host_id: engram_core::HostId,
) -> Result<(), engram_core::MetaError> {
    if matches!(
        state
            .services
            .meta
            .grant_host_retirement(host_id, state.services.clock.now_utc())
            .await?,
        RetirementGrant::Granted
    ) {
        tracing::info!(host_id=%host_id,"host retirement granted");
        metrics::counter!("engram_host_retirement_granted_total").increment(1);
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct PlanReport {
    pub planned: Vec<engram_core::SessionId>,
    pub descended: Vec<engram_core::SessionId>,
    pub skipped: u32,
}
