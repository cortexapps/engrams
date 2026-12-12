//! The in-session git forge: the credential-control seam the in-guest git
//! helper calls, and the session env that points the helper at it. The seam
//! needs the `integrations` feature.

#[cfg(feature = "integrations")]
mod seam;

#[cfg(feature = "integrations")]
pub(crate) use seam::{
    credential_control, forge_forward, git_credential, handle_vsock_connection, inject_env,
};

/// The env the in-guest git credential helper needs. A build without
/// `integrations` has no seam for the helper to call, and no session it
/// serves holds a capability (create and the stored-session check refuse
/// one), so the env is always empty.
#[cfg(not(feature = "integrations"))]
pub(crate) async fn inject_env(
    _state: &crate::state::SharedState,
    _session_id: engram_core::SessionId,
    _env: &mut std::collections::HashMap<String, String>,
) -> Result<(), crate::error::ApiError> {
    Ok(())
}
