use crate::{error::ApiError, state::SharedState};
use engram_core::Session;

pub(crate) enum HarnessPlan {
    #[cfg(feature = "harness")]
    Spawn {
        agent: engram_core::types::sandbox::AgentSpec,
        policy: Box<engram_core::types::egress::SessionEgressPolicy>,
    },
    None,
}

/// Resolve a prompt-free harness plan. Only an explicit no-harness selection
/// can skip spawn. Resolution failures must not make the session Active.
pub(crate) async fn materialize_snapshot_resume(
    state: &SharedState,
    session: &Session,
    sandbox_id: engram_core::SandboxId,
    binding_epoch: u64,
) -> Result<HarnessPlan, ApiError> {
    if session.mode.is_dev_vm() {
        return Ok(HarnessPlan::None);
    }
    #[cfg(not(feature = "harness"))]
    {
        let _ = (state, sandbox_id, binding_epoch);
        Err(ApiError::BadRequest(
            "agent execution is unavailable".into(),
        ))
    }
    #[cfg(feature = "harness")]
    {
        let id = session.id;
        let selected = state.services.meta.get_session_harness(id).await?;
        let mut guest = crate::workload::environment::resolve_session_env(state, session).await?;
        let name = crate::workload::agent::required_name(selected.as_deref())?;
        let resolved = crate::workload::agent::resolve_harness(state, name, id, None).await?;
        guest.process = Some(resolved.process);
        let agent = guest.into_bind_frame(binding_epoch);
        let policy =
            crate::egress::build_resume_egress_policy(state, id, sandbox_id, &session.image)
                .await?
                .unwrap_or_else(|| crate::egress::placeholder_egress_policy(id, sandbox_id));
        Ok(HarnessPlan::Spawn {
            agent,
            policy: Box::new(policy),
        })
    }
}
