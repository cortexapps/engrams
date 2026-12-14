//! Map bounded lifecycle observations to RPC responses.
use crate::{
    durability::{
        enqueue_and_observe_evict, enqueue_and_observe_resume, ObservedEvict, ObservedResume,
        SnapshotResponse,
    },
    error::ApiError,
    state::SharedState,
};
use engram_core::{SessionId, SessionState};
/// ADR 0051: transport-agnostic resume core (gRPC `Resume` + axum
/// `/resume`). ADR 0079: enqueues the resume verb on the session op log
/// and bounded-observes the row for wire compatibility — the op is the
/// durable owner of the pipeline; this handler only relays its outcome.
pub(crate) async fn resume_core(
    state: &SharedState,
    id: SessionId,
) -> Result<SnapshotResponse, ApiError> {
    crate::admission::check_managed_boot(state, id, false).await?;
    let observed = enqueue_and_observe_resume(state, id).await?;
    Ok(SnapshotResponse {
        session_id: id,
        snapshot_id: None,
        size_bytes: None,
        note: match observed {
            ObservedResume::Active => "resumed",
            ObservedResume::CreatedHarnessFailed => {
                "resume attempted; harness reattach failed — session left in Created"
            }
        },
    })
}

/// ADR 0051: transport-agnostic evict core (gRPC `EvictLocal` + axum
/// `/local`). ADR 0079: enqueues the evict verb (`target = idle`,
/// parking disabled — the caller explicitly asked to drop the sandbox)
/// and bounded-observes the op. The verb runs the FULL eviction pipeline,
/// so the session lands at Idle behind a FRESH capture — strictly safer
/// than the legacy destroy-without-capture body (which relied on the
/// pre-existing snapshot this endpoint still gates on).
pub(crate) async fn evict_local_core(state: &SharedState, id: SessionId) -> Result<(), ApiError> {
    let session = state.services.meta.get_session(id).await?;

    if session.status != SessionState::Active {
        return Err(ApiError::Conflict(format!(
            "session is {} — only Active sessions can be evicted",
            session.status.as_str()
        )));
    }

    // Refuse to evict if there's no snapshot to come back to. (The verb
    // now captures a fresh one anyway; this preserves the endpoint's
    // documented contract for callers that use it as a "did I ever
    // snapshot?" guard.)
    if state
        .services
        .meta
        .latest_snapshot_for_session(id)
        .await?
        .is_none()
    {
        return Err(ApiError::Conflict(
            "no snapshot exists for this session — take a snapshot before evicting".into(),
        ));
    }

    match enqueue_and_observe_evict(state, id, /* allow_park = */ false).await? {
        // EvictedSettling carries the same durability guarantee the
        // pre-ADR-0101-C Idle flip did (crash-durable finalize inputs);
        // the Idle settle follows via the reconcile within seconds.
        ObservedEvict::Idle | ObservedEvict::EvictedSettling => Ok(()),
        // allow_park = false makes this unreachable; honest error if the
        // verb ever changes shape underneath.
        ObservedEvict::ParkedPaused => Err(ApiError::Internal(
            "evict_local: pipeline parked a no-park eviction".into(),
        )),
    }
}
