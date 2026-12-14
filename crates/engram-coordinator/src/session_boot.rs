//! Restore a reserved VM and publish its binding before guest initialization.
//! Both direct and queued creates enter here after the reservation commits.
use crate::workload::image::ImageRestore;
use crate::{
    egress::EgressPlan,
    error::ApiError,
    state::{SessionEvent, SharedState},
    workload::Workload,
};
use engram_core::{
    traits::SessionFence,
    types::{BindingDisposition, SessionState},
    HostId, SessionId,
};

pub(crate) struct BootPlan {
    pub session_id: SessionId,
    pub image: ImageRestore,
    pub workload: Workload,
    pub egress: EgressPlan,
}

pub(crate) enum BootError {
    /// The reservation is still pending. The caller can release or requeue it.
    NotStarted(ApiError),
    /// The binding committed. The caller must fail the session.
    Started(ApiError),
}

pub(crate) async fn boot_on_reserved_host(
    state: &SharedState,
    plan: BootPlan,
    host_id: HostId,
    fence: SessionFence,
) -> Result<(), BootError> {
    let BootPlan {
        session_id,
        image,
        workload,
        egress,
    } = plan;
    crate::admission::check_managed_boot(state, session_id, false)
        .await
        .map_err(BootError::NotStarted)?;
    let (metadata, restore_env) = image.into_restore_parts();
    let restore_leg = state.host_registry.restore_base_on_host(
        host_id,
        metadata,
        restore_env,
        workload.mounts,
        fence,
    );
    let overlap_start = state.services.clock.now_mono();
    // Wait for both results so a failed lookup cannot orphan a successful restore.
    let (restore_result, policy) = tokio::join!(restore_leg, egress.resolve(state, session_id));
    ::metrics::histogram!(crate::metrics::COORD_BOOT_OVERLAP_SECONDS).record(
        state
            .services
            .clock
            .now_mono()
            .saturating_sub(overlap_start)
            .as_secs_f64(),
    );
    let finalize_start = state.services.clock.now_mono();

    let sandbox_id = match restore_result {
        Ok(sb) => sb,
        Err(e) => {
            return Err(BootError::NotStarted(map_restore_error(e)));
        }
    };

    let policy = match policy {
        Ok(policy) => policy,
        Err(e) => {
            if let Err(teardown) = state.services.host.destroy(sandbox_id, fence).await {
                tracing::warn!(%session_id, error = %teardown, "teardown after environment failure failed");
            }
            return Err(BootError::NotStarted(e));
        }
    };

    let binding_epoch = match state
        .services
        .meta
        .transition_session_created(session_id, sandbox_id)
        .await
    {
        Ok(epoch) => epoch,
        Err(e) => {
            tracing::error!(
                %session_id, %sandbox_id, %host_id, error = %e,
                "session row transition-to-created failed after sandbox create; tearing sandbox down",
            );
            if let Err(de) = state.services.host.destroy(sandbox_id, fence).await {
                tracing::error!(
                    %session_id, %sandbox_id, error = %de,
                    "sandbox teardown after transition failure also failed — host reconcile will GC",
                );
            }
            return Err(BootError::NotStarted(e.into()));
        }
    };

    let guest_ip = state.services.host.guest_ip(sandbox_id).await;
    let policy = match policy.bind_create(session_id, sandbox_id, host_id, guest_ip) {
        Ok(policy) => policy,
        Err(error) => {
            if let Err(teardown) = state.services.host.destroy(sandbox_id, fence).await {
                tracing::warn!(%session_id, %sandbox_id, %teardown, "teardown after missing guest identity failed");
            }
            return Err(BootError::Started(error));
        }
    };
    // Both the host binding and guest frame must carry the committed generation.
    engram_core::invariant!(
        binding_epoch >= 1,
        "minted binding epoch must be positive for session {session_id}, got {binding_epoch}",
    );
    crate::availability::bind_session_generation(state, session_id, sandbox_id, binding_epoch)
        .await
        .map_err(BootError::Started)?;

    let guest = workload
        .guest
        .prepare_initialization(state, session_id, binding_epoch)
        .await;
    // Emit pending → created (the row materialized at Created above).
    if let Err(e) = state
        .emit(
            session_id,
            SessionEvent::StatusChanged {
                from: SessionState::Pending,
                to: SessionState::Created,
                at: state.services.clock.now_utc(),
            },
        )
        .await
    {
        // The row is at Created; an event-emit hiccup shouldn't unwind
        // the boot. Log and press on (subscribers reconcile from the row).
        tracing::warn!(%session_id, error = %e, "emit pending→created failed; continuing");
    }

    if let Err(e) = guest.start(state, sandbox_id, policy, fence).await {
        tracing::error!(
            %session_id, %sandbox_id, %host_id, error = %e,
            "start_agent failed",
        );
        state.services.host.unbind_session(session_id).await;
        return Err(BootError::Started(e.into()));
    }

    let prev = match state
        .services
        .meta
        .transition_session(session_id, SessionState::Active, BindingDisposition::Retain)
        .await
    {
        Ok(p) => p,
        Err(e) => {
            return Err(BootError::Started(ApiError::Internal(format!(
                "transition to Active failed after start_agent: {e}"
            ))));
        }
    };
    if let Err(e) = state
        .emit(
            session_id,
            SessionEvent::StatusChanged {
                from: prev,
                to: SessionState::Active,
                at: state.services.clock.now_utc(),
            },
        )
        .await
    {
        tracing::warn!(%session_id, error = %e, "emit created→active failed; continuing");
    }

    // Issue #535 (observability): `coord_finalize` ends here — restore
    // returned → Active, the coordinator-owned tail after the host handed
    // back a live sandbox.
    ::metrics::histogram!(crate::metrics::SESSION_BOOT_SECONDS, "phase" => "coord_finalize")
        .record(
            state
                .services
                .clock
                .now_mono()
                .saturating_sub(finalize_start)
                .as_secs_f64(),
        );

    #[cfg(feature = "harness")]
    crate::workload::prompt::wake_delivery(state, session_id).await;
    Ok(())
}

/// Map a restore-side `SandboxError` to the user-facing 503 the create
/// path returned (kept identical so the API contract is unchanged).
fn map_restore_error(e: engram_core::SandboxError) -> ApiError {
    match e {
        engram_core::SandboxError::ImageNotReady(d) => ApiError::Unavailable(format!(
            "image (digest {d}) is not ready on any host yet; retry shortly"
        )),
        other => ApiError::Unavailable(format!(
            "no host could restore this session's base snapshot right now: {other}. \
             Retry shortly; capacity recovers as hosts register or sessions drain."
        )),
    }
}
