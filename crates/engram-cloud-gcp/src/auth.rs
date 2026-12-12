//! Cached metadata credentials and bounded HTTP retries for GCP APIs.

use async_trait::async_trait;
use engram_core::SecretError;
use serde::Deserialize;
use std::time::{Duration, Instant};

/// Default metadata-server token endpoint. Overridable for tests.
const DEFAULT_METADATA_TOKEN_URL: &str =
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

/// Supplies bearer tokens for GCP APIs. Tests can inject a static value.
#[async_trait]
pub trait TokenSource: Send + Sync {
    async fn token(&self) -> Result<String, SecretError>;

    /// Discard a rejected token without evicting a newer concurrent refresh.
    async fn invalidate(&self, _rejected: &str) {}
}

/// Returns a fixed token. Test fixture.
#[derive(Clone, Debug)]
pub struct StaticTokenSource(pub String);

#[async_trait]
impl TokenSource for StaticTokenSource {
    async fn token(&self) -> Result<String, SecretError> {
        Ok(self.0.clone())
    }
}

/// Fetches tokens from the GCE/GKE instance metadata server. Caches
/// the token in memory until 60 s before expiry. The metadata server
/// itself caches across the same lifetime, but skipping the round-trip
/// keeps session-create latency tight when several secrets resolve in
/// a row.
pub struct MetadataTokenSource {
    http: reqwest::Client,
    endpoint: String,
    cache: tokio::sync::Mutex<Option<CachedToken>>,
}

struct CachedToken {
    bearer: String,
    not_after: Instant,
}

#[derive(Deserialize)]
struct MetadataTokenResponse {
    access_token: String,
    /// Seconds until expiry, per RFC 6749. Metadata server returns ~3600.
    expires_in: u64,
}

impl MetadataTokenSource {
    pub fn new() -> Result<Self, SecretError> {
        let http = engram_tls::client_builder()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| SecretError::Backend(Box::new(e)))?;
        Ok(Self {
            http,
            endpoint: DEFAULT_METADATA_TOKEN_URL.into(),
            cache: tokio::sync::Mutex::new(None),
        })
    }

    /// Override the metadata endpoint. For tests pointing at a mock
    /// server.
    pub fn with_endpoint(mut self, endpoint: impl Into<String>) -> Self {
        self.endpoint = endpoint.into();
        self
    }
}

#[async_trait]
impl TokenSource for MetadataTokenSource {
    async fn token(&self) -> Result<String, SecretError> {
        // Hold the lock through refresh so concurrent callers share one fetch.
        let mut cache = self.cache.lock().await;
        if let Some(tok) = cache.as_ref() {
            if tok.not_after > Instant::now() {
                return Ok(tok.bearer.clone());
            }
        }

        let resp = send_with_retry(
            || {
                self.http
                    .get(&self.endpoint)
                    .header("Metadata-Flavor", "Google")
            },
            None,
        )
        .await?;
        let status = resp.status();
        if status.is_client_error() {
            return Err(SecretError::Unauthorized(format!(
                "metadata-server returned {status} fetching access token"
            )));
        }
        if !status.is_success() {
            return Err(SecretError::Backend(
                format!("metadata-server returned {status} fetching access token").into(),
            ));
        }
        let body: MetadataTokenResponse = resp
            .json()
            .await
            .map_err(|e| SecretError::Protocol(format!("metadata-server token JSON: {e}")))?;

        // Refresh 60 s before actual expiry so we don't trip into an
        // expired token mid-request.
        let lifetime = Duration::from_secs(body.expires_in.saturating_sub(60));
        let cached = CachedToken {
            bearer: body.access_token.clone(),
            not_after: Instant::now()
                .checked_add(lifetime)
                .ok_or_else(|| SecretError::Protocol("metadata token lifetime overflow".into()))?,
        };
        *cache = Some(cached);
        Ok(body.access_token)
    }

    async fn invalidate(&self, rejected: &str) {
        let mut cache = self.cache.lock().await;
        if cache.as_ref().is_some_and(|token| token.bearer == rejected) {
            *cache = None;
        }
    }
}

/// Send a replayable request with at most three attempts and one token refresh.
/// The deadline includes token acquisition, requests, and backoff.
pub async fn send_with_retry(
    request: impl Fn() -> reqwest::RequestBuilder,
    tokens: Option<&dyn TokenSource>,
) -> Result<reqwest::Response, SecretError> {
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut refreshed = false;
        for attempt in 0..3 {
            let bearer = match tokens {
                Some(source) => Some(source.token().await?),
                None => None,
            };
            let mut req = request();
            if let Some(token) = &bearer {
                req = req.bearer_auth(token);
            }
            let result = req.send().await;
            let retry = match &result {
                Ok(resp) if resp.status() == reqwest::StatusCode::UNAUTHORIZED => {
                    if let (Some(source), Some(token)) = (tokens, &bearer) {
                        source.invalidate(token).await;
                        let retry = !refreshed;
                        refreshed = true;
                        retry
                    } else {
                        false
                    }
                }
                Ok(resp) => {
                    resp.status().is_server_error()
                        || resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
                }
                Err(err) => {
                    err.is_timeout() || err.is_connect() || err.is_body() || err.is_request()
                }
            };
            if !retry || attempt == 2 {
                return result.map_err(|e| SecretError::Backend(Box::new(e)));
            }
            drop(result);
            tokio::time::sleep(Duration::from_millis(100 << attempt)).await;
        }
        unreachable!("bounded retry loop returns on the last attempt")
    })
    .await
    .map_err(|_| SecretError::Backend("GCP request exceeded the 10s deadline".into()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn concurrent_refresh_is_single_flight_and_invalidation_is_conditional() {
        let server = MockServer::start().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        Mock::given(path("/token"))
            .and(header("Metadata-Flavor", "Google"))
            .respond_with(move |_: &wiremock::Request| {
                let n = count.fetch_add(1, Ordering::SeqCst);
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({
                        "access_token": format!("token-{n}"), "expires_in": 3600
                    }))
                    .set_delay(Duration::from_millis(20))
            })
            .expect(2)
            .mount(&server)
            .await;
        let source = Arc::new(
            MetadataTokenSource::new()
                .unwrap()
                .with_endpoint(format!("{}/token", server.uri())),
        );
        let mut tasks = Vec::new();
        for _ in 0..12 {
            let source = source.clone();
            tasks.push(tokio::spawn(async move { source.token().await.unwrap() }));
        }
        for task in tasks {
            assert_eq!(task.await.unwrap(), "token-0");
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        source.invalidate("token-0").await;
        assert_eq!(source.token().await.unwrap(), "token-1");
        source.invalidate("token-0").await;
        assert_eq!(source.token().await.unwrap(), "token-1");
    }

    #[tokio::test]
    async fn unauthorized_refreshes_once_then_returns_failure() {
        let server = MockServer::start().await;
        Mock::given(path("/token"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(
                    serde_json::json!({"access_token": "rejected", "expires_in": 3600}),
                ),
            )
            .expect(2)
            .mount(&server)
            .await;
        Mock::given(path("/api"))
            .respond_with(ResponseTemplate::new(401))
            .expect(2)
            .mount(&server)
            .await;
        let source = MetadataTokenSource::new()
            .unwrap()
            .with_endpoint(format!("{}/token", server.uri()));
        let http = engram_tls::client();
        let resp = send_with_retry(|| http.get(format!("{}/api", server.uri())), Some(&source))
            .await
            .unwrap();
        assert_eq!(resp.status(), 401);
    }

    #[tokio::test]
    async fn retries_transient_responses_but_not_permanent_failures() {
        for code in [429, 500, 503, 403] {
            let server = MockServer::start().await;
            Mock::given(method("GET"))
                .respond_with(ResponseTemplate::new(code))
                .expect(if code == 403 { 1 } else { 3 })
                .mount(&server)
                .await;
            let http = engram_tls::client();
            assert_eq!(
                send_with_retry(|| http.get(server.uri()), None)
                    .await
                    .unwrap()
                    .status(),
                code
            );
        }
    }

    #[tokio::test]
    async fn invalid_request_is_not_retried() {
        let attempts = AtomicUsize::new(0);
        let http = engram_tls::client();
        let result = send_with_retry(
            || {
                attempts.fetch_add(1, Ordering::SeqCst);
                http.get("not a URL")
            },
            None,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn short_lived_tokens_are_not_cached_past_expiry() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"access_token": "short", "expires_in": 0})),
            )
            .expect(2)
            .mount(&server)
            .await;
        let source = MetadataTokenSource::new()
            .unwrap()
            .with_endpoint(server.uri());
        source.token().await.unwrap();
        source.token().await.unwrap();
    }
}
