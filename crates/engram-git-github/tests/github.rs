//! GitHub App forge tests against a mocked GitHub API (wiremock). The
//! JWT is signed with a throwaway RSA key; wiremock does not verify the
//! signature, so these exercise our request/response handling + caching.

use std::sync::OnceLock;

use engram_core::error::IntegrationError;
use engram_core::traits::{CredentialHint, Integration, ScopedCredential};
use engram_core::types::Capability;
use engram_git_github::GitHubApp;
use rsa::pkcs8::{EncodePrivateKey, LineEnding};
use rsa::RsaPrivateKey;
use wiremock::matchers::{body_json, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

/// A throwaway 2048-bit RSA key, generated once per test binary. The JWT
/// it signs is sent to wiremock, which doesn't verify the signature — we
/// only need a key `jsonwebtoken` accepts. Generated rather than
/// committed so no PEM material lands in git history.
fn test_key() -> &'static str {
    static KEY: OnceLock<String> = OnceLock::new();
    KEY.get_or_init(|| {
        // `rsa` 0.9 takes an RNG from the rand_core 0.6 generation, which
        // is a different trait family than the workspace `rand` (0.10).
        // Same seam as engram-cloud-sql's key generation.
        let key = RsaPrivateKey::new(&mut rand_core06::OsRng, 2048).expect("generate test RSA key");
        key.to_pkcs8_pem(LineEnding::LF)
            .expect("encode pkcs8 pem")
            .to_string()
    })
}

async fn mount_installation(server: &MockServer, times: u64) {
    Mock::given(method("GET"))
        .and(path("/orgs/cortexapps/installation"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "id": 42 })))
        .expect(times)
        .mount(server)
        .await;
}

async fn mount_token(server: &MockServer, times: u64) {
    Mock::given(method("POST"))
        .and(path("/app/installations/42/access_tokens"))
        .respond_with(ResponseTemplate::new(201).set_body_json(serde_json::json!({
            "token": "ghs_abc123",
            "expires_at": "2099-01-01T00:00:00Z",
        })))
        .expect(times)
        .mount(server)
        .await;
}

#[tokio::test]
async fn mints_and_caches_installation_token() {
    let server = MockServer::start().await;
    // Installation looked up once, token minted once — the second call
    // is served from cache (both `.expect(1)` verified on drop).
    mount_installation(&server, 1).await;
    mount_token(&server, 1).await;

    let app = GitHubApp::new("123", test_key())
        .unwrap()
        .with_base_url(server.uri());

    let hint = CredentialHint {
        owner: Some("cortexapps".into()),
    };
    let caps = [Capability::parse("github:contents:write").unwrap()];
    let t1 = app.mint_credential(&caps, &hint).await.unwrap();
    let ScopedCredential::Basic {
        username, password, ..
    } = &t1
    else {
        panic!("expected a basic credential, got {t1:?}");
    };
    assert_eq!(username, "x-access-token");
    assert_eq!(password, "ghs_abc123");

    // Same scope (same caps + same owner) → served from cache (both mocks
    // verified `.expect(1)` on drop).
    let t2 = app.mint_credential(&caps, &hint).await.unwrap();
    assert!(matches!(t2, ScopedCredential::Basic { password, .. } if password == "ghs_abc123"));
}

/// A mint asks GitHub for exactly the permissions its capabilities name, and
/// a mint with no GitHub capability is refused before any request.
#[tokio::test]
async fn a_mint_asks_for_its_capabilities_and_none_is_refused() {
    let server = MockServer::start().await;
    mount_installation(&server, 1).await;
    Mock::given(method("POST"))
        .and(path("/app/installations/42/access_tokens"))
        .and(body_json(
            serde_json::json!({ "permissions": { "metadata": "read" } }),
        ))
        .respond_with(ResponseTemplate::new(201).set_body_json(serde_json::json!({
            "token": "ghs_probe",
            "expires_at": "2099-01-01T00:00:00Z",
        })))
        .expect(1)
        .mount(&server)
        .await;
    let app = GitHubApp::new("123", test_key())
        .unwrap()
        .with_base_url(server.uri());
    let hint = CredentialHint {
        owner: Some("cortexapps".into()),
    };

    let probe = [Capability::parse("github:metadata:read").unwrap()];
    assert!(app.mint_credential(&probe, &hint).await.is_ok());
    let other = [Capability::parse("linear:issues:write").unwrap()];
    for caps in [&[][..], &other[..]] {
        assert!(matches!(
            app.mint_credential(caps, &hint).await,
            Err(IntegrationError::InvalidSpec(_))
        ));
    }
}

#[tokio::test]
async fn rejects_invalid_private_key() {
    // `GitHubApp` holds an `EncodingKey` (not `Debug`), so match the
    // `Result` directly rather than `unwrap_err()`.
    assert!(matches!(
        GitHubApp::new("123", "not a pem"),
        Err(IntegrationError::Unauthorized(_))
    ));
}

// --- ADR 0057 C2: the github_app mint-kind descriptor ----------------------

#[test]
fn github_app_descriptor_metadata() {
    use engram_core::traits::MintFieldKind;
    let d = engram_git_github::github_app_descriptor();
    assert_eq!(d.kind, "github_app");
    assert_eq!(d.provider, "github");
    // The field names are the org-secret suffixes the coordinator resolves; the
    // Plane-A form (C4) renders from this metadata, so pin the contract.
    let names: Vec<&str> = d.fields.iter().map(|f| f.name).collect();
    assert_eq!(
        names,
        vec!["app_id", "private_key_pem", "client_id", "client_secret"]
    );
    let pem = d
        .fields
        .iter()
        .find(|f| f.name == "private_key_pem")
        .unwrap();
    assert_eq!(pem.field_kind, MintFieldKind::SealedSecret);
    assert!(pem.required);
    let app_id = d.fields.iter().find(|f| f.name == "app_id").unwrap();
    assert_eq!(app_id.field_kind, MintFieldKind::Config);
    // The App's OAuth client serves personal connect only; minting works
    // without it.
    let client_secret = d.fields.iter().find(|f| f.name == "client_secret").unwrap();
    assert_eq!(client_secret.field_kind, MintFieldKind::SealedSecret);
    assert!(!client_secret.required);
    assert!(
        !d.fields
            .iter()
            .find(|f| f.name == "client_id")
            .unwrap()
            .required
    );
}

#[test]
fn github_app_descriptor_builds_engine_from_resolved_fields() {
    use engram_core::traits::ResolvedFields;
    let mut fields = ResolvedFields::new();
    fields.insert("app_id".into(), "123".into());
    fields.insert("private_key_pem".into(), test_key().to_string());
    let engine = (engram_git_github::github_app_descriptor().build)(&fields).expect("build engine");
    assert_eq!(engine.provider(), "github");
}

#[test]
fn github_app_descriptor_rejects_missing_or_bad_fields() {
    use engram_core::traits::ResolvedFields;
    let d = engram_git_github::github_app_descriptor();
    // Missing private_key_pem → build error.
    let mut missing = ResolvedFields::new();
    missing.insert("app_id".into(), "123".into());
    assert!((d.build)(&missing).is_err());
    // Present but invalid PEM → build error.
    let mut bad = ResolvedFields::new();
    bad.insert("app_id".into(), "123".into());
    bad.insert("private_key_pem".into(), "not a pem".into());
    assert!((d.build)(&bad).is_err());
}
