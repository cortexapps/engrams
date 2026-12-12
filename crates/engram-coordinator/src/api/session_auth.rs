//! Per-session broker-token authentication for guest requests.

use axum::http::HeaderMap;

use engram_core::types::ids::SessionId;

use crate::auth::{constant_time_eq, extract_bearer_token};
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

/// Extract a `Bearer <token>` value from the `Authorization` header.
pub(crate) fn bearer(headers: &HeaderMap) -> Option<String> {
    let v = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?;
    extract_bearer_token(v).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{header::AUTHORIZATION, HeaderValue};

    #[test]
    fn bearer_extracts_only_bearer_scheme() {
        let mut h = HeaderMap::new();
        h.insert(AUTHORIZATION, HeaderValue::from_static("Bearer tok123"));
        assert_eq!(bearer(&h).as_deref(), Some("tok123"));
        assert!(bearer(&HeaderMap::new()).is_none());
        let mut basic = HeaderMap::new();
        basic.insert(AUTHORIZATION, HeaderValue::from_static("Basic tok123"));
        assert!(bearer(&basic).is_none());
    }
}
