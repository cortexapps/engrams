//! The test task alone trusts the fixture certificate and resolves its name to loopback.
use super::super::{integrations::RemoteConnectionBroker, oauth::OAuthManager};
use axum::{
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use engram_crypto::EnvVarKeyProvider;
use engram_protocol::app;
use engram_secrets_dev::InMemorySecretStore;
use engram_sim::{ManualClock, SimEntropy, SimMetadataStore};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::{rustls, TlsAcceptor};

pub(super) const HOST: &str = "machine.example.test";
const ISSUER: &str = "https://machine.example.test";
const MCP: &str = "https://machine.example.test/mcp";
const TOKEN: &str = "https://machine.example.test/token";
const REVISION: &str = "00000000-0000-4000-8000-000000000001";
tokio::task_local! {pub(super) static CLIENT:reqwest::Client;}

async fn resource() -> Json<Value> {
    Json(json!({"resource":MCP,"authorization_servers":[ISSUER],"scopes_supported":["read"]}))
}
async fn issuer() -> Json<Value> {
    Json(
        json!({"issuer":ISSUER,"token_endpoint":TOKEN,"grant_types_supported":["client_credentials"],"token_endpoint_auth_methods_supported":["client_secret_post"]}),
    )
}

async fn grant(
    axum::extract::State(count): axum::extract::State<Arc<AtomicUsize>>,
    body: String,
) -> Json<Value> {
    let fields: HashMap<_, _> = url::form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect();
    assert_eq!(fields["grant_type"], "client_credentials");
    assert_eq!(fields["client_id"], "automation");
    assert_eq!(fields["client_secret"], "fixture");
    assert_eq!(fields["resource"], MCP);
    assert_eq!(fields["scope"], "read");
    let n = count.fetch_add(1, Ordering::SeqCst) + 1;
    Json(
        json!({"access_token":format!("token-{n}"),"expires_in":3600,"refresh_token":"unused","scope":"read","token_type":"Bearer"}),
    )
}

async fn authorize(headers: HeaderMap, Json(key): Json<Value>) -> StatusCode {
    assert_eq!(headers["authorization"], "Bearer broker");
    assert_eq!(key, json!({"revision":REVISION,"provider":"example"}));
    StatusCode::NO_CONTENT
}

async fn server(headers: HeaderMap, Json(body): Json<Value>) -> axum::response::Response {
    use axum::response::IntoResponse;
    assert_eq!(headers["authorization"], "Bearer token-2");
    if body["method"] == "initialize" {
        return ([("mcp-session-id","session")],Json(json!({"jsonrpc":"2.0","id":body["id"],"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}}}}))).into_response();
    }
    assert_eq!(headers["mcp-protocol-version"], "2025-11-25");
    assert_eq!(headers["mcp-session-id"], "session");
    if body["method"] == "notifications/initialized" {
        return StatusCode::ACCEPTED.into_response();
    }
    assert_eq!(body["method"], "tools/list");
    let tool = json!({"name":"list_items","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}});
    Json(json!({"jsonrpc":"2.0","id":body["id"],"result":{"tools":[tool]}})).into_response()
}

async fn fixture() -> (reqwest::Client, RemoteConnectionBroker) {
    let router = Router::new()
        .route("/.well-known/oauth-protected-resource/mcp", get(resource))
        .route("/.well-known/oauth-authorization-server", get(issuer))
        .route("/token", post(grant))
        .route(
            "/internal/v1/integrations/credentials/authorize",
            post(authorize),
        )
        .route("/mcp", post(server))
        .with_state(Arc::new(AtomicUsize::new(0)));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let tls = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cert = rcgen::generate_simple_self_signed(vec![HOST.to_owned()]).unwrap();
    let client = engram_tls::client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve(HOST, tls.local_addr().unwrap())
        .tls_certs_only([reqwest::Certificate::from_der(cert.cert.der()).unwrap()])
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let cfg = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.cert.der().clone()],
            rustls::pki_types::PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der()).into(),
        )
        .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(cfg));
    tokio::spawn(async move {
        while let Ok((stream, _)) = tls.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let mut incoming = acceptor.accept(stream).await.unwrap();
                let mut upstream = TcpStream::connect(addr).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut incoming, &mut upstream).await;
            });
        }
    });
    (
        client,
        RemoteConnectionBroker::new(&format!("http://{addr}"), "broker"),
    )
}

#[tokio::test]
async fn machine_grant_is_bound_and_renews_without_consent() {
    let (client, broker) = fixture().await;
    CLIENT
        .scope(client.clone(), async {
            let clock = ManualClock::new();
            let entropy = Arc::new(SimEntropy::seeded(1061));
            let manager = OAuthManager::new(
                SimMetadataStore::new(clock.clone(), entropy.clone()),
                Arc::new(EnvVarKeyProvider::from_bytes([9; 32], "test:v1")),
                clock.clone(),
                entropy,
                Arc::new(InMemorySecretStore::with_secrets([(
                    "mcp.example",
                    "fixture",
                )])),
            );
            let request = app::GrantMcpClientRequest {
                revision: REVISION.into(),
                provider: "example".into(),
                endpoint: MCP.into(),
                issuer: ISSUER.into(),
                resource: MCP.into(),
                scopes: vec!["read".into()],
                client_id: "automation".into(),
                method: "client_secret_post".into(),
                secret_ref: "mcp.example".into(),
                token_endpoint: TOKEN.into(),
                key_id: String::new(),
                approved: Some(app::McpDestination {
                    issuer: ISSUER.into(),
                    resource: MCP.into(),
                    token_endpoint: TOKEN.into(),
                    ..Default::default()
                }),
            };
            let mut denied = request.clone();
            denied.scopes.push("write".into());
            assert!(manager.grant_mcp_client(denied).await.is_none());
            manager
                .grant_mcp_client(request)
                .await
                .expect("machine grant");
            assert!(manager
                .bound_token(Some(&broker), "example", REVISION, ISSUER)
                .await
                .is_err());
            assert!(manager
                .bound_token(None, "example", REVISION, MCP)
                .await
                .is_err());
            assert_eq!(
                manager
                    .bound_token(Some(&broker), "example", REVISION, MCP)
                    .await
                    .unwrap()
                    .secret,
                "token-1"
            );
            clock.advance(Duration::from_secs(3600));
            let renewed = manager
                .bound_token(Some(&broker), "example", REVISION, MCP)
                .await
                .unwrap();
            let request = client
                .post(MCP)
                .header("content-type", "application/json")
                .bearer_auth(&renewed.secret)
                .build()
                .unwrap();
            let list = super::super::super::integration_ops::list_tools(
                client,
                request,
                vec![renewed.secret],
            )
            .await
            .unwrap();
            assert_eq!(list.tools[0].name, "list_items");
            assert!(list.tools[0].read_only_hint);
            assert_eq!(list.tools[0].input_schema_json, r#"{"type":"object"}"#);
        })
        .await;
}
