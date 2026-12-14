use crate::{
    availability::bind_session_generation,
    error::ApiError,
    state::SharedState,
    workload::resume::{materialize_snapshot_resume, HarnessPlan},
};
use engram_core::{traits::SessionFence, SandboxId, SessionId};
/// Recheck the binding before asking the guest to reconnect a live process or restart an exited one.
pub(crate) async fn reattach_harness_in_place(
    state: &SharedState,
    session_id: SessionId,
    sandbox_id: SandboxId,
    fence: SessionFence,
) -> Result<bool, ApiError> {
    crate::admission::check_managed_boot(state, session_id, false).await?;
    let session = state.services.meta.get_session(session_id).await?;
    // Re-confirm the session is still bound to the sandbox the caller resolved —
    // a concurrent eviction/resume may have moved it, and we must never re-issue
    // start_agent against a stale or unbound sandbox. A dev-VM session has no
    // harness, so there is nothing to rebind.
    if session.sandbox_id != Some(sandbox_id) || session.mode.is_dev_vm() {
        return Ok(false);
    }
    let epoch = state
        .services
        .meta
        .rebind_session_guarded(
            session_id,
            session
                .host_id
                .ok_or_else(|| ApiError::Conflict("session has no host".into()))?,
            sandbox_id,
            Some(Some(sandbox_id)),
            &[session.status],
        )
        .await?;
    bind_session_generation(state, session_id, sandbox_id, epoch).await?;
    let HarnessPlan::Spawn { agent, policy } =
        materialize_snapshot_resume(state, &session, sandbox_id, epoch).await?
    else {
        return Ok(false);
    };
    state
        .services
        .host
        .start_agent(sandbox_id, agent, *policy, fence)
        .await?;
    Ok(true)
}
