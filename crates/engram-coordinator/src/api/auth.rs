//! Bearer-token middleware for internal HTTP routes.

use std::sync::Arc;

use crate::auth::{constant_time_eq, extract_bearer_token};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

/// Token allow-list and explicit development bypass.
#[derive(Clone, Debug)]
pub struct AuthState {
    tokens: Arc<[String]>,
    allow_insecure: bool,
}

impl AuthState {
    pub fn new(tokens: Vec<String>, allow_insecure: bool) -> Self {
        Self {
            tokens: tokens
                .into_iter()
                .map(|t| t.trim().to_owned())
                .filter(|t| !t.is_empty())
                .collect(),
            allow_insecure,
        }
    }

    /// Log when no token is configured: the routes are open or reject all requests.
    pub fn log_unauthenticated_posture(&self) {
        if !self.tokens.is_empty() {
            return;
        }
        if self.allow_insecure {
            tracing::warn!(
                "ENGRAM_AUTH_TOKENS is empty and ENGRAM_ALLOW_INSECURE_INTERNAL_AUTH=1: \
                 internal HTTP routes accept requests without authentication"
            );
        } else {
            tracing::error!(
                "ENGRAM_AUTH_TOKENS is empty: internal HTTP routes reject every request \
                 until a token is configured"
            );
        }
    }

    fn accepts_anything(&self) -> bool {
        self.allow_insecure && self.tokens.is_empty()
    }

    fn accepts(&self, candidate: &str) -> bool {
        self.tokens
            .iter()
            .any(|t| constant_time_eq(t.as_bytes(), candidate.as_bytes()))
    }
}

/// Require a configured token unless the development bypass is enabled.
pub async fn require_bearer(
    axum::extract::State(state): axum::extract::State<AuthState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    if state.accepts_anything() {
        return next.run(req).await;
    }

    let header_value = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());

    let token = match header_value.and_then(extract_bearer_token) {
        Some(t) => t,
        None => return unauthorized("missing or malformed Authorization header"),
    };

    if !state.accepts(token) {
        return unauthorized("invalid bearer token");
    }

    next.run(req).await
}

fn unauthorized(msg: &str) -> Response {
    let body = axum::Json(serde_json::json!({
        "error": "unauthorized",
        "message": msg,
    }));
    (StatusCode::UNAUTHORIZED, body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{middleware, routing::get, Router};
    use tower::ServiceExt;

    async fn status(tokens: Vec<String>, allow_insecure: bool, header: Option<&str>) -> StatusCode {
        let app =
            Router::new()
                .route("/", get(|| async { "ok" }))
                .layer(middleware::from_fn_with_state(
                    AuthState::new(tokens, allow_insecure),
                    require_bearer,
                ));
        let mut request = Request::builder().uri("/");
        if let Some(header) = header {
            request = request.header("authorization", header);
        }
        app.oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status()
    }

    #[tokio::test]
    async fn empty_configuration_fails_closed() {
        for tokens in [vec![], vec!["".into(), " \t".into()]] {
            for header in [None, Some("Bearer "), Some("Bearer token")] {
                assert_eq!(
                    status(tokens.clone(), false, header).await,
                    StatusCode::UNAUTHORIZED
                );
            }
        }
    }

    #[tokio::test]
    async fn development_bypass_requires_explicit_opt_in_and_no_tokens() {
        assert_eq!(status(vec![], true, None).await, StatusCode::OK);
        assert_eq!(status(vec![" ".into()], true, None).await, StatusCode::OK);
        assert_eq!(
            status(vec!["token".into()], true, None).await,
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn configured_tokens_are_filtered_and_presented_tokens_are_exact() {
        let tokens = vec!["".into(), " ".into(), " Alpha ".into(), "beta".into()];
        for header in ["Bearer Alpha", "bearer beta"] {
            assert_eq!(
                status(tokens.clone(), false, Some(header)).await,
                StatusCode::OK
            );
        }
        for header in [
            "Bearer ",
            "Bearer alpha",
            "Bearer Alpha ",
            "Bearer Al pha",
            "Basic Alpha",
        ] {
            assert_eq!(
                status(tokens.clone(), false, Some(header)).await,
                StatusCode::UNAUTHORIZED
            );
        }
    }
}
