//! Deterministic state fixture for coordinator unit tests.

use crate::{
    config::CoordinatorConfig,
    host_registry::HostRegistry,
    state::{AppState, SharedState},
    Services,
};
use std::sync::Arc;

pub(crate) fn sim_state(
    meta: Arc<dyn engram_core::traits::MetadataStore>,
    clock: Arc<engram_sim::ManualClock>,
) -> SharedState {
    let blob = Arc::new(engram_sim::MemBlobStorage::new());
    let services = Services {
        meta: meta.clone(),
        host: Arc::new(HostRegistry::new(meta)),
        host_pool: Arc::new(engram_protocol::grpc_pool::GrpcHostPool::new()),
        secrets: Arc::new(engram_secrets_dev::InMemorySecretStore::new()),
        kek: Arc::new(engram_crypto::EnvVarKeyProvider::from_bytes(
            [0u8; 32], "test:v1",
        )),
        oci: Arc::new(engram_oci::OciClient::new(Arc::new(
            engram_oci::AnonymousResolver,
        ))),
        auth_resolver: Arc::new(engram_oci::AnonymousResolver),
        blob: blob.clone(),
        chunk_store: engram_chunk_store::ChunkStore::new(blob),
        materialize_dir: None,
        clock,
        entropy: Arc::new(engram_sim::SimEntropy::seeded(0xF1EE7)),
    };
    Arc::new(AppState::new(CoordinatorConfig::default(), services))
}

/// A loopback stand-in for the orchestrator's connection credential broker.
/// It records each request and answers `tok-1`, `tok-2`, ...
#[cfg(feature = "integrations")]
pub(crate) struct FakeConnectionBroker {
    url: String,
    requests: Arc<parking_lot::Mutex<Vec<FakeBrokerRequest>>>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg(feature = "integrations")]
pub(crate) struct FakeBrokerRequest {
    pub authorization: String,
    pub body: serde_json::Value,
}

#[cfg(feature = "integrations")]
pub(crate) const FAKE_BROKER_BEARER: &str = "broker-secret";
#[cfg(feature = "integrations")]
pub(crate) const FAKE_BROKER_EXPIRY: &str = "2030-01-01T00:00:00Z";

#[cfg(feature = "integrations")]
impl FakeConnectionBroker {
    pub(crate) async fn start() -> Self {
        let requests: Arc<parking_lot::Mutex<Vec<FakeBrokerRequest>>> = Arc::default();
        let recorded = requests.clone();
        let app = axum::Router::new().route(
            "/internal/v1/integrations/credentials/mint",
            axum::routing::post(
                move |headers: axum::http::HeaderMap,
                      axum::Json(body): axum::Json<serde_json::Value>| {
                    let recorded = recorded.clone();
                    async move {
                        let mut recorded = recorded.lock();
                        recorded.push(FakeBrokerRequest {
                            authorization: headers
                                .get(axum::http::header::AUTHORIZATION)
                                .and_then(|value| value.to_str().ok())
                                .unwrap_or_default()
                                .to_string(),
                            body,
                        });
                        axum::Json(serde_json::json!({
                            "kind": "bearer",
                            "token": format!("tok-{}", recorded.len()),
                            "expiresAt": FAKE_BROKER_EXPIRY,
                        }))
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { url, requests }
    }

    /// An integration broker with the built-in mint kinds and this remote.
    #[cfg(feature = "integrations")]
    pub(crate) fn integrations(&self) -> crate::integrations::IntegrationBroker {
        crate::integrations::IntegrationBroker::new().with_remote(Some(
            crate::integrations::RemoteConnectionBroker::new(&self.url, FAKE_BROKER_BEARER),
        ))
    }

    pub(crate) fn requests(&self) -> Vec<FakeBrokerRequest> {
        self.requests.lock().clone()
    }
}
