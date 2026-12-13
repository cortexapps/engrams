//! Retirement waits for the store's capacity and ownership checks.
use crate::state::SharedState;
use engram_core::types::host::RetirementGrant;

pub(crate) async fn run_once(
    state: &SharedState,
    #[cfg(feature = "durability")] max_open_per_dest: u32,
) -> Result<(), engram_core::MetaError> {
    let meta = &state.services.meta;
    for host in meta.list_retiring_hosts().await? {
        #[cfg(feature = "durability")]
        crate::teleport::plan_host_teleports_with_limit(
            state,
            host.id,
            engram_core::types::teleport::TeleportReason::RetireHost,
            max_open_per_dest,
        )
        .await;
        if matches!(
            meta.grant_host_retirement(host.id, state.services.clock.now_utc())
                .await?,
            RetirementGrant::Granted
        ) {
            tracing::info!(host_id=%host.id,"host retirement granted");
            metrics::counter!("engram_host_retirement_granted_total").increment(1);
        }
    }
    Ok(())
}

#[cfg(not(feature = "durability"))]
pub(crate) fn spawn(state: SharedState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut timer = engram_core::periodic(std::time::Duration::from_secs(10));
        loop {
            timer.tick().await;
            if let Err(error) = run_once(&state).await {
                tracing::error!(%error,"retirement scan failed");
            }
        }
    })
}

#[derive(Default)]
pub(crate) struct PlanReport {
    pub planned: Vec<engram_core::SessionId>,
    pub descended: Vec<engram_core::SessionId>,
    pub skipped: u32,
}
