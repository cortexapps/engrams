//! Per-session broker-token authentication for guest requests.

use engram_core::types::ids::SessionId;

use crate::auth::constant_time_eq;
use crate::state::SharedState;

/// Read through the token cache to the sealed metadata row, then compare.
/// A missing token or a failed metadata read denies the request.
pub(crate) async fn authorize_broker_token(
    state: &SharedState,
    session: SessionId,
    token: &str,
) -> bool {
    if let Some(expected) = state.git_broker_tokens.get(&session) {
        return constant_time_eq(token.as_bytes(), expected.value().as_bytes());
    }
    match crate::api::sessions::load_broker_token(state, session).await {
        Ok(Some(expected)) => {
            state.git_broker_tokens.insert(session, expected.clone());
            constant_time_eq(token.as_bytes(), expected.as_bytes())
        }
        Ok(None) => false,
        Err(e) => {
            tracing::warn!(session_id = %session, error = %e,
                "broker token read-through failed during authorize; denying");
            false
        }
    }
}
