use crate::grpc_app::{into_status, parse_session_id};
use crate::state::SharedState;
use engram_protocol::app;
use tonic::{Request, Response, Status};
use tracing::Instrument as _;

pub(super) async fn send_prompt(
    state: &SharedState,
    req: Request<app::SendPromptRequest>,
) -> Result<Response<app::SendPromptResponse>, Status> {
    let span = tracing::info_span!(
        "coord.send_prompt",
        session_id = %req.get_ref().session_id,
        prompt_id = %req.get_ref().prompt_id,
    );
    engram_protocol::grpc_client::link_remote_parent(&span, &req);
    async move {
        let r = req.into_inner();
        let id = parse_session_id(&r.session_id)?;
        let note = crate::api::prompt::send_prompt_core(
            state,
            id,
            r.prompt_id,
            r.text,
            r.harness_mode,
            crate::api::prompt::PromptDelivery::Enqueue,
        )
        .await
        .map_err(into_status)?;
        Ok(Response::new(app::SendPromptResponse {
            session_id: id.to_string(),
            note: note.to_string(),
        }))
    }
    .instrument(span)
    .await
}

pub(super) async fn edit_queued_prompt(
    state: &SharedState,
    req: Request<app::EditQueuedPromptRequest>,
) -> Result<Response<app::EditQueuedPromptResponse>, Status> {
    let r = req.into_inner();
    let id = parse_session_id(&r.session_id)?;
    let note = crate::api::prompt::edit_queued_prompt_core(state, id, r.prompt_id, r.text)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::EditQueuedPromptResponse {
        session_id: id.to_string(),
        note: note.to_string(),
    }))
}

pub(super) async fn dequeue_queued_prompt(
    state: &SharedState,
    req: Request<app::DequeueQueuedPromptRequest>,
) -> Result<Response<app::DequeueQueuedPromptResponse>, Status> {
    let r = req.into_inner();
    let id = parse_session_id(&r.session_id)?;
    let note = crate::api::prompt::dequeue_queued_prompt_core(state, id, r.prompt_id)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::DequeueQueuedPromptResponse {
        session_id: id.to_string(),
        note: note.to_string(),
    }))
}

pub(super) async fn complete_tool_call(
    state: &SharedState,
    req: Request<app::CompleteToolCallRequest>,
) -> Result<Response<app::CompleteToolCallResponse>, Status> {
    let r = req.into_inner();
    let id = parse_session_id(&r.session_id)?;
    let note =
        crate::api::prompt::complete_tool_call_core(state, id, r.tool_call_id, r.result_json)
            .await
            .map_err(into_status)?;
    Ok(Response::new(app::CompleteToolCallResponse {
        session_id: id.to_string(),
        note: note.to_string(),
    }))
}

pub(super) async fn interrupt(
    state: &SharedState,
    req: Request<app::InterruptRequest>,
) -> Result<Response<app::InterruptResponse>, Status> {
    let r = req.into_inner();
    let id = parse_session_id(&r.session_id)?;
    let note = crate::api::interrupt::interrupt_core(state, id, &r.source)
        .await
        .map_err(into_status)?;
    Ok(Response::new(app::InterruptResponse {
        session_id: id.to_string(),
        note: note.to_string(),
    }))
}
