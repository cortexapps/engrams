//! Machine auth for the app-gRPC surface. Empty token lists reject all requests.

use crate::auth::{constant_time_eq, extract_bearer_token};

/// Static bearer allow-list for the app-gRPC services. Built once at
/// server construction from `CoordinatorConfig::app_grpc_tokens` and
/// shared (`Arc`) across the five service structs.
pub struct BearerAuth {
    /// >1 only during rotation overlap.
    tokens: Vec<String>,
}

impl BearerAuth {
    /// Discard empty tokens and whitespace around configured values.
    pub fn new(tokens: Vec<String>) -> Self {
        Self {
            tokens: tokens
                .into_iter()
                .map(|t| t.trim().to_owned())
                .filter(|t| !t.is_empty())
                .collect(),
        }
    }

    /// Check the bearer token before the RPC reads or changes state.
    // tonic requires Status as the RPC error type.
    #[allow(clippy::result_large_err)]
    pub fn check<T>(&self, req: &tonic::Request<T>) -> Result<(), tonic::Status> {
        let presented = req
            .metadata()
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(extract_bearer_token)
            .ok_or_else(|| tonic::Status::unauthenticated("missing bearer token"))?;
        if self
            .tokens
            .iter()
            .any(|t| constant_time_eq(t.as_bytes(), presented.as_bytes()))
        {
            Ok(())
        } else {
            Err(tonic::Status::unauthenticated("invalid bearer token"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req_with_bearer(token: &str) -> tonic::Request<()> {
        let mut req = tonic::Request::new(());
        req.metadata_mut().insert(
            "authorization",
            format!("Bearer {token}").parse().expect("ascii header"),
        );
        req
    }

    #[test]
    fn right_token_passes() {
        let auth = BearerAuth::new(vec!["s3cret".into()]);
        assert!(auth.check(&req_with_bearer("s3cret")).is_ok());
    }

    #[test]
    fn rotation_overlap_accepts_either_token() {
        let auth = BearerAuth::new(vec!["old".into(), "new".into()]);
        assert!(auth.check(&req_with_bearer("old")).is_ok());
        assert!(auth.check(&req_with_bearer("new")).is_ok());
    }

    #[test]
    fn wrong_token_is_unauthenticated() {
        let auth = BearerAuth::new(vec!["s3cret".into()]);
        let err = auth.check(&req_with_bearer("nope")).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
        assert_eq!(err.message(), "invalid bearer token");
    }

    #[test]
    fn missing_header_is_unauthenticated() {
        let auth = BearerAuth::new(vec!["s3cret".into()]);
        let err = auth.check(&tonic::Request::new(())).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
        assert_eq!(err.message(), "missing bearer token");
    }

    #[test]
    fn malformed_scheme_is_unauthenticated() {
        // `Basic` (or a bare token) is not a bearer; same error as
        // missing so the response doesn't leak which part was wrong.
        let auth = BearerAuth::new(vec!["s3cret".into()]);
        let mut req = tonic::Request::new(());
        req.metadata_mut()
            .insert("authorization", "Basic s3cret".parse().unwrap());
        let err = auth.check(&req).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
        assert_eq!(err.message(), "missing bearer token");
    }

    #[test]
    fn empty_token_set_fails_closed() {
        let empty = BearerAuth::new(vec![]);
        assert!(empty.check(&req_with_bearer("anything")).is_err());
        let auth = BearerAuth::new(vec!["".into(), " \t".into()]);
        let err = auth.check(&req_with_bearer("anything")).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
        let err = auth.check(&req_with_bearer("")).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
        let err = auth.check(&tonic::Request::new(())).unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unauthenticated);
    }

    #[test]
    fn tokens_are_case_sensitive_and_exact() {
        let auth = BearerAuth::new(vec!["Token".into()]);
        assert!(auth.check(&req_with_bearer("Token")).is_ok());
        assert!(auth.check(&req_with_bearer("token")).is_err());
        assert!(auth.check(&req_with_bearer("Token ")).is_err());
        assert!(auth.check(&req_with_bearer("Toke")).is_err());
    }
}
