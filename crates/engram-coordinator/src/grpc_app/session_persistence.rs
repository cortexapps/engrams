use crate::grpc_app::{into_status, parse_session_id};
use crate::state::SharedState;
use engram_protocol::app;
use tonic::{Request, Response, Status};

pub(super) async fn snapshot(
    state: &SharedState,
    req: Request<app::SnapshotRequest>,
) -> Result<Response<app::SnapshotResponse>, Status> {
    let id = parse_session_id(&req.get_ref().session_id)?;
    let resp = crate::durability::snapshot_core(state, id)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::SnapshotResponse {
        session_id: id.to_string(),
        snapshot_id: resp.snapshot_id,
        size_bytes: resp.size_bytes,
        note: resp.note.to_string(),
    }))
}

pub(super) async fn resume(
    state: &SharedState,
    req: Request<app::ResumeRequest>,
) -> Result<Response<app::ResumeResponse>, Status> {
    let id = parse_session_id(&req.get_ref().session_id)?;
    let resp = crate::api::snapshot::resume_core(state, id)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::ResumeResponse {
        session_id: id.to_string(),
        snapshot_id: resp.snapshot_id,
        size_bytes: resp.size_bytes,
        note: resp.note.to_string(),
    }))
}

pub(super) async fn pause_session(
    state: &SharedState,
    req: Request<app::PauseSessionRequest>,
) -> Result<Response<app::PauseSessionResponse>, Status> {
    let id = parse_session_id(&req.get_ref().session_id)?;
    let result = crate::api::admin::pause_session_core(state, id)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::PauseSessionResponse {
        session_id: result.session_id.to_string(),
        note: result.note.to_string(),
    }))
}

pub(super) async fn resume_session(
    state: &SharedState,
    req: Request<app::ResumeSessionRequest>,
) -> Result<Response<app::ResumeSessionResponse>, Status> {
    let id = parse_session_id(&req.get_ref().session_id)?;
    let result = crate::api::admin::resume_session_core(state, id)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::ResumeSessionResponse {
        session_id: result.session_id.to_string(),
        note: result.note.to_string(),
    }))
}

pub(super) async fn evict_local(
    state: &SharedState,
    req: Request<app::EvictLocalRequest>,
) -> Result<Response<app::EvictLocalResponse>, Status> {
    let id = parse_session_id(&req.get_ref().session_id)?;
    crate::api::snapshot::evict_local_core(state, id)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::EvictLocalResponse {}))
}

pub(super) async fn evict_idle(
    state: &SharedState,
    req: Request<app::EvictIdleRequest>,
) -> Result<Response<app::EvictIdleResponse>, Status> {
    let id = parse_session_id(&req.get_ref().session_id)?;
    let result = crate::api::admin::evict_idle_core(state, id)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::EvictIdleResponse {
        session_id: result.session_id.to_string(),
        status: result.status.to_string(),
    }))
}

pub(super) async fn list_checkpoints(
    state: &SharedState,
    req: Request<app::ListCheckpointsRequest>,
) -> Result<Response<app::ListCheckpointsResponse>, Status> {
    let id = parse_session_id(&req.get_ref().session_id)?;
    let summaries = crate::api::sessions_inspect::checkpoints_core(state, id)
        .await
        .map_err(into_status)?;
    let proto_checkpoints = summaries
        .into_iter()
        .map(crate::grpc_app::convert::checkpoint_summary_to_proto)
        .collect();
    Ok(Response::new(app::ListCheckpointsResponse {
        session_id: id.to_string(),
        checkpoints: proto_checkpoints,
    }))
}
