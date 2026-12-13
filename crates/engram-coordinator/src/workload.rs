//! Guest configuration is independent of the host binding and its wire format.
#[cfg(feature = "harness")]
pub(crate) mod agent;
pub(crate) mod environment;
pub(crate) mod image;
pub(crate) mod mounts;
pub(crate) mod prepare;
#[cfg(feature = "harness")]
pub(crate) mod prompt;
#[cfg(feature = "harness")]
pub(crate) mod reattach;
#[cfg(any(feature = "durability", feature = "harness"))]
pub(crate) mod resume;

use crate::state::SharedState;
use engram_core::{
    traits::SessionFence,
    types::{
        egress::SessionEgressPolicy,
        sandbox::{AgentSpec, AuxRoDrive},
    },
    SandboxError, SandboxId, SessionId,
};
use std::collections::HashMap;

pub(crate) struct GuestInitialization {
    frame: AgentSpec,
    #[cfg(feature = "harness")]
    handoff: prompt::PromptHandoff,
}
impl GuestInitialization {
    pub(crate) async fn start(
        self,
        state: &SharedState,
        sandbox: SandboxId,
        policy: SessionEgressPolicy,
        fence: SessionFence,
    ) -> Result<(), SandboxError> {
        #[cfg(feature = "harness")]
        let id = policy.session_id;
        state
            .services
            .host
            .start_agent(sandbox, self.frame, policy, fence)
            .await?;
        #[cfg(feature = "harness")]
        self.handoff.accepted(state, id).await;
        Ok(())
    }
}

pub(crate) struct Workload {
    pub mounts: Vec<AuxRoDrive>,
    pub guest: GuestConfig,
}

pub(crate) struct GuestConfig {
    pub env: HashMap<String, String>,
    pub workdir: Option<String>,
    #[cfg(feature = "harness")]
    pub agent: Option<AgentLaunch>,
}

#[cfg(feature = "harness")]
pub(crate) struct AgentLaunch {
    pub executable: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
}

impl GuestConfig {
    pub fn plain(env: HashMap<String, String>) -> Self {
        Self {
            env,
            workdir: None,
            #[cfg(feature = "harness")]
            agent: None,
        }
    }

    pub(crate) async fn prepare_initialization(
        self,
        state: &SharedState,
        id: SessionId,
        epoch: u64,
    ) -> GuestInitialization {
        let frame = self.into_bind_frame(epoch);
        #[cfg(feature = "harness")]
        let (frame, handoff) = prompt::prepare(state, id, frame).await;
        #[cfg(not(feature = "harness"))]
        let _ = (state, id);
        GuestInitialization {
            frame,
            #[cfg(feature = "harness")]
            handoff,
        }
    }

    /// Empty argv is the existing plain-VM readiness frame.
    pub fn into_bind_frame(self, binding_epoch: u64) -> AgentSpec {
        let mut frame = AgentSpec {
            argv: Vec::new(),
            env: HashMap::new(),
            session_env: self.env,
            binding_epoch,
            host_ca_pem: None,
        };
        if let Some(dir) = self.workdir {
            frame
                .env
                .insert(engram_harness_proto::HARNESS_CWD_ENV.into(), dir);
        }
        #[cfg(feature = "harness")]
        if let Some(agent) = self.agent {
            frame.argv.push(agent.executable);
            frame.argv.extend(agent.args);
            frame.env.extend(agent.env);
        }
        frame
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_bind_only_carries_the_session_environment() {
        let config = GuestConfig::plain(HashMap::from([("KEY".into(), "value".into())]));
        let frame = config.into_bind_frame(7);
        assert_eq!(frame.binding_epoch, 7);
        assert_eq!(frame.session_env["KEY"], "value");
        assert!(frame.argv.is_empty() && frame.env.is_empty());
        assert!(frame.host_ca_pem.is_none());
    }

    #[test]
    #[cfg(feature = "harness")]
    fn launch_preserves_argument_order_and_separate_environments() {
        let config = GuestConfig {
            env: HashMap::from([("KEY".into(), "shared".into())]),
            workdir: Some("/project".into()),
            agent: Some(AgentLaunch {
                executable: "/agent".into(),
                args: vec!["--session-id".into(), "s1".into()],
                env: HashMap::from([("KEY".into(), "private".into())]),
            }),
        };
        let frame = config.into_bind_frame(9);
        assert_eq!(frame.argv, ["/agent", "--session-id", "s1"]);
        assert_eq!(frame.env[engram_harness_proto::HARNESS_CWD_ENV], "/project");
        assert_eq!(frame.env["KEY"], "private");
        assert_eq!(frame.session_env["KEY"], "shared");
        assert_eq!(frame.binding_epoch, 9);
    }
}
