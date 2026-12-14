//! Rejections for methods on the shared session service after authentication.
#[cfg(not(feature = "harness"))]
pub(super) mod session_agent {
    use crate::state::SharedState;
    use tonic::{Request, Response, Status};
    pub(in crate::grpc_app) async fn unavailable<T, R>(
        _: &SharedState,
        _: Request<T>,
    ) -> Result<Response<R>, Status> {
        Err(Status::unimplemented("agent execution is unavailable"))
    }
    pub(in crate::grpc_app) use unavailable as send_prompt;
    pub(in crate::grpc_app) use unavailable as edit_queued_prompt;
    pub(in crate::grpc_app) use unavailable as dequeue_queued_prompt;
    pub(in crate::grpc_app) use unavailable as complete_tool_call;
    pub(in crate::grpc_app) use unavailable as interrupt;
}
#[cfg(not(feature = "durability"))]
pub(super) mod session_persistence {
    use crate::state::SharedState;
    use tonic::{Request, Response, Status};
    pub(in crate::grpc_app) async fn unavailable<T, R>(
        _: &SharedState,
        _: Request<T>,
    ) -> Result<Response<R>, Status> {
        Err(Status::unimplemented("session persistence is unavailable"))
    }
    pub(in crate::grpc_app) use unavailable as snapshot;
    pub(in crate::grpc_app) use unavailable as resume;
    pub(in crate::grpc_app) use unavailable as pause_session;
    pub(in crate::grpc_app) use unavailable as resume_session;
    pub(in crate::grpc_app) use unavailable as evict_local;
    pub(in crate::grpc_app) use unavailable as evict_idle;
    pub(in crate::grpc_app) use unavailable as list_checkpoints;
}
