use crate::{error::ApiError, state::SharedState};
use engram_core::Session;

pub(crate) enum HarnessPlan {
    Spawn {
        agent: engram_core::types::sandbox::AgentSpec,
        policy: Box<engram_core::types::egress::SessionEgressPolicy>,
    },
    None,
}

/// Plain VMs with a policy need a readiness frame to register the new guest address.
pub(crate) async fn materialize_snapshot_resume(
    state: &SharedState,
    session: &Session,
    sandbox_id: engram_core::SandboxId,
    binding_epoch: u64,
) -> Result<HarnessPlan, ApiError> {
    let id = session.id;
    let policy = crate::egress::load_session_policy(state, id).await?;
    if session.mode.is_dev_vm() && policy.is_none() {
        return Ok(HarnessPlan::None);
    }
    #[cfg(not(feature = "harness"))]
    if !session.mode.is_dev_vm() {
        return Err(ApiError::BadRequest(
            "agent execution is unavailable".into(),
        ));
    }
    let (guest, secrets) =
        super::environment::resolve_session_env(state, session, policy.as_ref()).await?;
    #[cfg(feature = "harness")]
    let guest = if session.mode.is_dev_vm() {
        guest
    } else {
        let selected = state.services.meta.get_session_harness(id).await?;
        let name = crate::workload::agent::required_name(selected.as_deref())?;
        let resolved = crate::workload::agent::resolve_harness(state, name, id, None).await?;
        super::GuestConfig {
            process: Some(resolved.process),
            ..guest
        }
    };
    let policy = crate::egress::build_resume_egress_policy(
        state,
        id,
        sandbox_id,
        &session.image,
        policy,
        secrets,
    )
    .await?;
    Ok(HarnessPlan::Spawn {
        agent: guest.into_bind_frame(binding_epoch),
        policy: Box::new(policy),
    })
}
