//! Agent commands supported by the local host transport.
#[cfg(feature = "harness")]
use crate::harness::{HarnessError, HarnessHub};
use async_trait::async_trait;
use engram_core::{SandboxError, SandboxId};

#[async_trait]
pub(super) trait AgentOperations: Send + Sync {
    async fn drain_for_eviction(&self, id: SandboxId) -> bool;
    async fn send_prompt(
        &self,
        sandbox_id: SandboxId,
        prompt_id: String,
        text: String,
        mode: Option<String>,
    ) -> Result<(), SandboxError>;
    async fn edit_queued_prompt(
        &self,
        sandbox_id: SandboxId,
        prompt_id: String,
        text: String,
    ) -> Result<(), SandboxError>;
    async fn dequeue_queued_prompt(
        &self,
        sandbox_id: SandboxId,
        prompt_id: String,
    ) -> Result<(), SandboxError>;
    async fn tool_result(
        &self,
        sandbox_id: SandboxId,
        tool_call_id: String,
        result_json: String,
    ) -> Result<(), SandboxError>;
    async fn interrupt(&self, sandbox_id: SandboxId) -> Result<(), SandboxError>;
}

#[cfg(feature = "harness")]
#[async_trait]
impl AgentOperations for HarnessHub {
    async fn drain_for_eviction(&self, id: SandboxId) -> bool {
        self.drain(id, crate::harness::IDLE_DRAIN_GRACE_SECS).await
    }
    async fn send_prompt(
        &self,
        sandbox_id: SandboxId,
        prompt_id: String,
        text: String,
        mode: Option<String>,
    ) -> Result<(), SandboxError> {
        self.send_prompt(sandbox_id, prompt_id, text, mode)
            .await
            .map_err(harness_err_to_sandbox)
    }

    async fn edit_queued_prompt(
        &self,
        sandbox_id: SandboxId,
        prompt_id: String,
        text: String,
    ) -> Result<(), SandboxError> {
        self.edit_queued_prompt(sandbox_id, prompt_id, text)
            .await
            .map_err(harness_err_to_sandbox)
    }

    async fn dequeue_queued_prompt(
        &self,
        sandbox_id: SandboxId,
        prompt_id: String,
    ) -> Result<(), SandboxError> {
        self.dequeue_queued_prompt(sandbox_id, prompt_id)
            .await
            .map_err(harness_err_to_sandbox)
    }

    async fn tool_result(
        &self,
        sandbox_id: SandboxId,
        tool_call_id: String,
        result_json: String,
    ) -> Result<(), SandboxError> {
        self.tool_result(sandbox_id, tool_call_id, result_json)
            .await
            .map_err(harness_err_to_sandbox)
    }

    async fn interrupt(&self, sandbox_id: SandboxId) -> Result<(), SandboxError> {
        self.interrupt(sandbox_id)
            .await
            .map_err(harness_err_to_sandbox)
    }
}

#[cfg(feature = "harness")]
fn harness_err_to_sandbox(e: HarnessError) -> SandboxError {
    match e {
        HarnessError::NotAttached => SandboxError::NotFound,
        HarnessError::Io(io) => SandboxError::Io(io),
        HarnessError::SessionMismatch { .. } => SandboxError::InvalidSpec(format!("{e}")),
        HarnessError::Sink(_)
        | HarnessError::FrameEpochAboveAttach { .. }
        | HarnessError::CheckpointAlreadyInFlight
        | HarnessError::CommandTimeout
        | HarnessError::WriterClosed => SandboxError::Vm(format!("{e}").into()),
    }
}
