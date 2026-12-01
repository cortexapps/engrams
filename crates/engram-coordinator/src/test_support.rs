//! Deterministic state fixture for coordinator unit tests.

use crate::{
    config::CoordinatorConfig,
    host_registry::HostRegistry,
    state::{AppState, SharedState},
    Services,
};
use std::sync::Arc;

pub(crate) fn sim_state(
    meta: Arc<engram_sim::SimMetadataStore>,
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
