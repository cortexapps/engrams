//! [GCP Secret Manager](https://cloud.google.com/secret-manager)-backed
//! [`SecretStore`].
//!
//! # Resolution
//!
//! Two ways an image's secret schema entry resolves to a backend
//! lookup, in priority order:
//!
//! 1. **Explicit `ref`** — `gcp-sm://projects/<project>/secrets/<name>/versions/<version>`
//!    (or just `<name>` to default to the configured project + `latest`).
//!    This is the production pattern when the image is built specifically
//!    for one deployment.
//!
//! 2. **Default namespacing** — when `schema.ref` is absent, the
//!    backend looks up `projects/<project>/secrets/<repo>--<name>/versions/latest`
//!    where `<repo>` has its `/` swapped for `--` (Secret Manager
//!    keys can't contain `/`). E.g. an image at `cortex/api` needing
//!    `GITHUB_TOKEN` resolves to secret name `cortex--api--GITHUB_TOKEN`.
//!    Predictable for ops; image-portable.
//!
//! # Authentication
//!
//! On GKE / GCE, [`MetadataTokenSource`] fetches a bearer token from
//! the instance metadata server using the pod's Workload Identity
//! mapping. The token is cached in memory and refreshed when within
//! 60 seconds of expiry. Tests inject [`StaticTokenSource`] to avoid
//! the metadata-server dependency.

pub mod ca;

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use engram_core::traits::{SecretContext, SecretStore};
use engram_core::types::SecretSchema;
use engram_core::SecretError;
use serde::Deserialize;

/// Production Secret Manager API root. Overridable for tests via
/// [`GcpSecretManager::with_base_url`].
pub(crate) const DEFAULT_SECRETMANAGER_BASE: &str = "https://secretmanager.googleapis.com";

use engram_cloud_gcp::auth::send_with_retry;
pub use engram_cloud_gcp::auth::{MetadataTokenSource, StaticTokenSource, TokenSource};

// ---------------------------------------------------------------------
// GcpSecretManager
// ---------------------------------------------------------------------

#[derive(Clone)]
pub struct GcpSecretManager {
    pub project: String,
    http: reqwest::Client,
    base_url: String,
    token_source: Arc<dyn TokenSource>,
}

impl std::fmt::Debug for GcpSecretManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GcpSecretManager")
            .field("project", &self.project)
            .field("base_url", &self.base_url)
            .finish_non_exhaustive()
    }
}

impl GcpSecretManager {
    /// Construct the production-default backend: metadata-server
    /// auth + the public Secret Manager API.
    pub fn new(project: impl Into<String>) -> Result<Self, SecretError> {
        let http = engram_tls::client_builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| SecretError::Backend(Box::new(e)))?;
        Ok(Self {
            project: project.into(),
            http,
            base_url: DEFAULT_SECRETMANAGER_BASE.into(),
            token_source: Arc::new(MetadataTokenSource::new()?),
        })
    }

    /// Override the Secret Manager API root. Tests point this at a
    /// `wiremock` server.
    pub fn with_base_url(mut self, base: impl Into<String>) -> Self {
        self.base_url = base.into();
        self
    }

    /// Override the token source. Tests inject [`StaticTokenSource`].
    pub fn with_token_source(mut self, ts: Arc<dyn TokenSource>) -> Self {
        self.token_source = ts;
        self
    }

    /// Compute the Secret Manager resource path the backend will
    /// query for `(ctx, name, schema)`. Pure function so deployment
    /// authors can verify their config maps correctly.
    pub fn resolve_path(
        &self,
        ctx: &SecretContext<'_>,
        name: &str,
        schema: &SecretSchema,
    ) -> String {
        if let Some(r) = schema.r#ref.as_deref() {
            return parse_ref(&self.project, r);
        }
        // Deployment-level lookups (org secrets, resolved with an empty
        // repo) use the bare name. Composing the repo prefix anyway
        // produced `--openrouter.api_key` — a name Secret Manager
        // rejects with 400, which the caller then surfaced as a backend
        // error instead of the clean "not set" a fresh deployment
        // should see (found on the first Phase G walk).
        if ctx.repo.is_empty() {
            return format!("projects/{}/secrets/{}/versions/latest", self.project, name);
        }
        // `cortex/api` + `GITHUB_TOKEN` → cortex--api--GITHUB_TOKEN
        let repo_safe = ctx.repo.replace('/', "--");
        format!(
            "projects/{}/secrets/{}--{}/versions/latest",
            self.project, repo_safe, name,
        )
    }
}

fn parse_ref(default_project: &str, raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix("gcp-sm://") {
        // Already a full Secret Manager resource path or a relative
        // "secrets/<name>/versions/<v>". Pass through with project
        // prefix added if needed.
        if rest.starts_with("projects/") {
            return rest.to_string();
        }
        return format!("projects/{default_project}/{rest}");
    }
    // Bare name → default project, latest version.
    format!("projects/{default_project}/secrets/{raw}/versions/latest")
}

/// Wire shape of `AccessSecretVersionResponse`.
/// <https://cloud.google.com/secret-manager/docs/reference/rest/v1/projects.secrets.versions/access>
#[derive(Deserialize)]
struct AccessSecretVersionResponse {
    payload: Payload,
}

#[derive(Deserialize)]
struct Payload {
    /// Base64-encoded UTF-8 secret value (the API always base64-encodes,
    /// even for human-readable strings).
    data: String,
}

/// Low-level `AccessSecretVersion` fetcher: GET the resource path,
/// map status codes to typed errors, return the base64-decoded
/// payload bytes. Shared by the [`SecretStore`] impl (per-image
/// session secrets) and [`ca::GcpSecretManagerCaSource`]
/// (deployment-wide CA material).
///
/// Returns `Ok(None)` on 404 — caller decides whether absent is fatal.
pub(crate) async fn access_payload(
    http: &reqwest::Client,
    base_url: &str,
    token_source: &Arc<dyn TokenSource>,
    path: &str,
) -> Result<Option<Vec<u8>>, SecretError> {
    let url = format!("{base_url}/v1/{path}:access");
    let resp = send_with_retry(|| http.get(&url), Some(token_source.as_ref())).await?;

    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(SecretError::Unauthorized(format!(
            "Secret Manager denied access to `{path}` (status {status}); \
             check Workload Identity binding for `roles/secretmanager.secretAccessor`"
        )));
    }
    if status == reqwest::StatusCode::BAD_REQUEST {
        return Err(SecretError::InvalidRef(format!(
            "Secret Manager rejected path `{path}` (status 400)"
        )));
    }
    if !status.is_success() {
        return Err(SecretError::Backend(
            format!("Secret Manager AccessSecretVersion returned {status} for `{path}`").into(),
        ));
    }

    let body: AccessSecretVersionResponse = resp
        .json()
        .await
        .map_err(|e| SecretError::Protocol(format!("AccessSecretVersion JSON: {e}")))?;

    let bytes = BASE64_STANDARD
        .decode(body.payload.data.as_bytes())
        .map_err(|e| {
            SecretError::Protocol(format!("AccessSecretVersion payload not base64: {e}"))
        })?;
    Ok(Some(bytes))
}

#[async_trait]
impl SecretStore for GcpSecretManager {
    async fn get(
        &self,
        ctx: &SecretContext<'_>,
        name: &str,
        schema: &SecretSchema,
    ) -> Result<Option<String>, SecretError> {
        let path = self.resolve_path(ctx, name, schema);
        let bytes =
            match access_payload(&self.http, &self.base_url, &self.token_source, &path).await? {
                Some(b) => b,
                None => return Ok(None),
            };
        let value = String::from_utf8(bytes).map_err(|_| {
            SecretError::BadValue(format!(
                "secret `{path}` payload is not valid UTF-8 (binary secrets unsupported)"
            ))
        })?;
        Ok(Some(value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn get_refreshes_rejected_metadata_token_and_recovers_from_503() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let server = MockServer::start().await;
        let token_count = AtomicUsize::new(0);
        Mock::given(path("/token"))
            .respond_with(move |_: &wiremock::Request| {
                let token = if token_count.fetch_add(1, Ordering::SeqCst) == 0 {
                    "old"
                } else {
                    "new"
                };
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"access_token": token, "expires_in": 3600}))
            })
            .expect(2)
            .mount(&server)
            .await;
        Mock::given(header("authorization", "Bearer old"))
            .respond_with(ResponseTemplate::new(401))
            .expect(1)
            .mount(&server)
            .await;
        let attempts = AtomicUsize::new(0);
        Mock::given(header("authorization", "Bearer new"))
            .respond_with(move |_: &wiremock::Request| {
                if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                    ResponseTemplate::new(503)
                } else {
                    ResponseTemplate::new(200).set_body_json(
                        serde_json::json!({"payload": {"data": BASE64_STANDARD.encode("secret")}}),
                    )
                }
            })
            .expect(2)
            .mount(&server)
            .await;
        let manager = manager(&server).with_token_source(Arc::new(
            MetadataTokenSource::new()
                .unwrap()
                .with_endpoint(format!("{}/token", server.uri())),
        ));
        assert_eq!(
            manager
                .get(&ctx(), "KEY", &schema(None))
                .await
                .unwrap()
                .as_deref(),
            Some("secret")
        );
    }

    fn ctx() -> SecretContext<'static> {
        SecretContext {
            repo: "cortex/api",
            image_tag: "warm-1",
        }
    }

    fn schema(r#ref: Option<&str>) -> SecretSchema {
        SecretSchema {
            r#ref: r#ref.map(str::to_string),
            ..SecretSchema::default()
        }
    }

    fn manager(server: &MockServer) -> GcpSecretManager {
        GcpSecretManager::new("cortex-prod")
            .unwrap()
            .with_base_url(server.uri())
            .with_token_source(Arc::new(StaticTokenSource("test-token".into())))
    }

    #[test]
    fn resolve_path_namespaces_when_no_ref() {
        let s = GcpSecretManager::new("cortex-prod").unwrap();
        let path = s.resolve_path(&ctx(), "GITHUB_TOKEN", &schema(None));
        assert_eq!(
            path,
            "projects/cortex-prod/secrets/cortex--api--GITHUB_TOKEN/versions/latest",
        );
    }

    #[test]
    fn resolve_path_honors_full_ref() {
        let s = GcpSecretManager::new("cortex-prod").unwrap();
        let p = s.resolve_path(
            &ctx(),
            "GITHUB_TOKEN",
            &schema(Some(
                "gcp-sm://projects/shared-secrets/secrets/cortex-github/versions/3",
            )),
        );
        assert_eq!(
            p,
            "projects/shared-secrets/secrets/cortex-github/versions/3"
        );
    }

    #[test]
    fn resolve_path_honors_relative_ref() {
        let s = GcpSecretManager::new("cortex-prod").unwrap();
        let p = s.resolve_path(
            &ctx(),
            "GITHUB_TOKEN",
            &schema(Some("gcp-sm://secrets/team-github/versions/latest")),
        );
        assert_eq!(
            p,
            "projects/cortex-prod/secrets/team-github/versions/latest",
        );
    }

    #[test]
    fn resolve_path_treats_bare_string_as_secret_name_in_default_project() {
        let s = GcpSecretManager::new("cortex-prod").unwrap();
        let p = s.resolve_path(&ctx(), "GITHUB_TOKEN", &schema(Some("team-github")));
        assert_eq!(
            p,
            "projects/cortex-prod/secrets/team-github/versions/latest",
        );
    }

    #[tokio::test]
    async fn get_returns_decoded_payload_on_200() {
        let server = MockServer::start().await;
        let expected_path =
            "/v1/projects/cortex-prod/secrets/cortex--api--GITHUB_TOKEN/versions/latest:access";
        let payload = BASE64_STANDARD.encode(b"ghp_real_value");
        Mock::given(method("GET"))
            .and(path(expected_path))
            .and(header("authorization", "Bearer test-token"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({ "payload": { "data": payload } })),
            )
            .mount(&server)
            .await;
        let value = manager(&server)
            .get(&ctx(), "GITHUB_TOKEN", &schema(None))
            .await
            .unwrap();
        assert_eq!(value.as_deref(), Some("ghp_real_value"));
    }

    #[test]
    fn repo_less_context_composes_the_bare_name() {
        // Org secrets resolve with `repo: ""` (deployment-wide, not
        // repo-scoped). The path must be the bare name — the old
        // `{repo}--{name}` compose produced `--openrouter.api_key`,
        // which Secret Manager 400s, turning "not set" into a backend
        // error on every fresh deployment.
        let m = GcpSecretManager::new("cortex-prod").unwrap();
        let ctx = SecretContext {
            repo: "",
            image_tag: "",
        };
        assert_eq!(
            m.resolve_path(&ctx, "openrouter.api_key", &schema(None)),
            "projects/cortex-prod/secrets/openrouter.api_key/versions/latest",
        );
    }

    #[tokio::test]
    async fn get_maps_404_to_none() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        let value = manager(&server)
            .get(&ctx(), "MISSING", &schema(None))
            .await
            .unwrap();
        assert_eq!(value, None);
    }

    #[tokio::test]
    async fn get_maps_403_to_unauthorized() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(403))
            .mount(&server)
            .await;
        match manager(&server)
            .get(&ctx(), "GITHUB_TOKEN", &schema(None))
            .await
        {
            Err(SecretError::Unauthorized(_)) => {}
            other => panic!("expected Unauthorized, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn get_maps_400_to_invalid_ref() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(400))
            .mount(&server)
            .await;
        match manager(&server)
            .get(&ctx(), "GITHUB_TOKEN", &schema(None))
            .await
        {
            Err(SecretError::InvalidRef(_)) => {}
            other => panic!("expected InvalidRef, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn get_rejects_non_utf8_payload_as_bad_value() {
        let server = MockServer::start().await;
        // Invalid UTF-8 byte sequence
        let payload = BASE64_STANDARD.encode([0xff, 0xfe, 0xfd]);
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({ "payload": { "data": payload } })),
            )
            .mount(&server)
            .await;
        match manager(&server).get(&ctx(), "BINARY", &schema(None)).await {
            Err(SecretError::BadValue(_)) => {}
            other => panic!("expected BadValue, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn metadata_token_source_parses_and_caches() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path(
                "/computeMetadata/v1/instance/service-accounts/default/token",
            ))
            .and(header("metadata-flavor", "Google"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": "ya29.example",
                "expires_in": 3600,
                "token_type": "Bearer"
            })))
            .expect(1) // verify caching: should only fetch once
            .mount(&server)
            .await;
        let ts = MetadataTokenSource::new().unwrap().with_endpoint(format!(
            "{}/computeMetadata/v1/instance/service-accounts/default/token",
            server.uri()
        ));
        assert_eq!(ts.token().await.unwrap(), "ya29.example");
        // Second call must hit the cache, not the server.
        assert_eq!(ts.token().await.unwrap(), "ya29.example");
    }
}
