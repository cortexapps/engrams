//! Stateless session coordination over Postgres and the host fleet.

use std::sync::Arc;

use engram_core::traits::{BlobStorage, HostClient, MetadataStore, SecretStore};

mod admission;
#[cfg(feature = "harness")]
mod agent;
pub mod api;
mod auth;
mod availability;
pub mod base_snapshot_retention;
pub mod boot_bundle;
pub mod boot_materializer;
pub mod bundle_gc;
pub mod chunk_gc;
pub mod config;
pub mod dead_host;
#[cfg(feature = "durability")]
pub mod durability;
mod egress;
pub mod enable_scanner;
pub mod ephemeral;
mod lifecycle;
#[cfg(feature = "integrations")]
mod providers;
pub use lifecycle::Lifecycle;
use lifecycle::SessionLifecycle;
pub mod error;
pub mod grpc_app;
mod session_secrets;
pub mod snapshot_artifacts;
mod workload;
#[cfg(feature = "harness")]
pub(crate) use session_verbs::delivery::ATTACH_GRACE;
pub mod harness_paths;
pub mod host_registry;
#[cfg(all(feature = "durability", feature = "harness", feature = "integrations"))]
pub mod managed_boot;
#[cfg(all(feature = "durability", feature = "harness", feature = "integrations"))]
mod managed_bridge;
#[cfg(all(feature = "durability", feature = "harness", feature = "integrations"))]
pub mod mcp;
pub mod metrics;
pub mod pg_listener;
pub mod placement;
pub mod queue_scanner;
pub mod reconcile;
mod retirement;
pub mod scheduler;
pub mod session_boot;
pub mod session_credentials;
pub mod session_ops;
pub mod session_shell_pin;
pub mod session_verbs;
pub mod snapshot_blob_gc;
#[cfg(test)]
mod span_parenting_tests;
pub mod state;
#[cfg(test)]
mod test_support;

#[cfg(feature = "harness")]
pub use agent::{
    builtin_harness, harness_catalog, harness_desync, outbox_delivery, skill_pack, squashfs,
};
pub use config::CoordinatorConfig;
#[cfg(feature = "durability")]
pub use durability::{checkpoint_retention, idle_detector, idle_evictor, teleport};
pub use error::ApiError;
pub use host_registry::HostRegistry;
#[cfg(feature = "integrations")]
pub use providers::{
    integration_ops, integrations, oauth, oauth_client_credentials, oauth_redirect, oauth_refresh,
    oauth_service_account, org_secrets,
};
pub use state::AppState;

/// Container for the wired-up dependencies. Built once at startup;
/// passed by `Arc<AppState>` into the axum router.
pub struct Services {
    pub meta: Arc<dyn MetadataStore>,
    pub host: Arc<dyn HostClient>,
    /// ADR 0013: coord-side gRPC channel pool keyed by `HostId`.
    /// Populated on host registration (POST `/api/hosts/register`)
    /// and pre-warmed at coord startup from `hosts.host_addr`.
    /// Used by `HostRegistry`'s dispatch path to send unary +
    /// streaming RPCs to host-agents over HTTP/2.
    pub host_pool: Arc<engram_protocol::grpc_pool::GrpcHostPool>,
    pub secrets: Arc<dyn SecretStore>,
    /// Master key provider used to wrap/unwrap registry-credential
    /// DEKs. Initialised from `--kek-provider`. Phase 5+; envelope-
    /// encrypted creds live in the `registry_credentials` table.
    pub kek: Arc<dyn engram_crypto::MasterKeyProvider>,
    /// OCI client for pulling registry artifacts. Used by
    /// `/api/enabled-images` POST/refresh to fetch the manifest.toml
    /// at enable time so session-create has zero registry I/O. Shared
    /// with the host-agent's `image_cache` in `--mode=all` so one
    /// auth-resolver cache backs both.
    pub oci: Arc<engram_oci::OciClient>,
    /// Same resolver the `oci` client was built with, surfaced
    /// separately so the host-side `ConnectedHost` request handler
    /// (ADR 0007: `ResolveRegistryAuth`) can call it directly when a
    /// standalone host-agent asks for creds. Coord process boundary
    /// — credentials never leave this domain except over the WS at
    /// pull time.
    pub auth_resolver: Arc<dyn engram_oci::RegistryAuthResolver>,
    /// Cold-tier blob storage (ADR 0005). Used by the flush primitive
    /// (Stage 5) and the cross-host cold-resume path (Stage 6).
    /// Selected at boot via `ENGRAM_BLOB_BACKEND={local,gcs}`;
    /// defaults to `local` so `just dev` works without cloud creds.
    pub blob: Arc<dyn BlobStorage>,
    /// ADR 0007: chunked-storage primitive layered on top of the
    /// same `blob`. Shared between the `--mode=all` host-agent's
    /// `PooledBackend` (materialize-on-create) and the coord's
    /// admin GC endpoint (sweep unreferenced chunks).
    pub chunk_store: engram_chunk_store::ChunkStore,
    /// ADR 0007: where an in-process host-agent would materialize
    /// chunked manifests, for the admin orphan-reap endpoint.
    /// Currently always `None`: `--mode=all`'s only backend is
    /// `ProcessBackend` (the FC/VZ in-proc arms were retired, #530
    /// item f), which has no chunk store / materialize wiring, and
    /// `--mode=coordinator`'s reap would need a multi-host fanout
    /// that doesn't exist yet. Kept as a field (not deleted) since a
    /// real `--mode=all` materialize-dir producer would plug back in
    /// here without a wire change.
    pub materialize_dir: Option<std::path::PathBuf>,
    /// ADR 0098 D1: wall-clock/monotonic time as a world input. All
    /// decision-feeding `now` reads in this crate go through here
    /// (enforced by clippy `disallowed-methods`); the DST harness
    /// substitutes a scheduler-driven `SimClock`.
    pub clock: Arc<dyn engram_core::traits::Clock>,
    /// ADR 0098 D1: randomness as a world input — UUID minting and
    /// backoff jitter. The DST harness substitutes a seeded stream so
    /// ids replay from a seed.
    pub entropy: Arc<dyn engram_core::traits::Entropy>,
}

/// Resources assembled by the coordinator binary before workers start.
pub struct Coordinator {
    pub cfg: CoordinatorConfig,
    pub services: Services,
    pub host_registry: Arc<HostRegistry>,
    pub lifecycle: Lifecycle,
    #[cfg(feature = "embedded-host")]
    pub local: Option<(
        engram_core::HostId,
        Arc<dyn engram_core::traits::SandboxBackend>,
    )>,
    #[cfg(feature = "integrations")]
    pub remote_broker: Option<integrations::RemoteConnectionBroker>,
}

impl Coordinator {
    pub const DRAIN_POLICY: engram_upgrade_drain::DrainPolicy =
        engram_upgrade_drain::DrainPolicy::for_durability(Lifecycle::DURABLE);

    pub async fn run(self) -> Result<(), CoordinatorError> {
        let cfg = self.cfg;
        #[cfg(not(all(feature = "durability", feature = "harness", feature = "integrations")))]
        if cfg.mcp_control_config.is_some() {
            return Err(CoordinatorError::Config(
                "MCP control requires durability, harness and integrations".into(),
            ));
        }
        let app = AppState::new_with_registry(cfg.clone(), self.services, self.host_registry);
        #[cfg(feature = "integrations")]
        let app = {
            let mut app = app;
            app.providers.integrations = app.providers.integrations.with_remote(self.remote_broker);
            app
        };
        let state = Arc::new(app);
        admission::check_stored(&state)
            .await
            .map_err(|e| CoordinatorError::Config(format!("cannot adopt stored sessions: {e}")))?;
        #[cfg(feature = "integrations")]
        state.providers.start_workers(state.subscribe_shutdown());

        // Serve trusted operations only on the separate authenticated listener.
        #[cfg(all(feature = "durability", feature = "harness", feature = "integrations"))]
        let mcp_control = mcp::startup::start_with_policy(
            cfg.mcp_control_config.as_deref(),
            state.providers.oauth.clone(),
            state.subscribe_shutdown(),
            Some(state.clone()),
        )
        .await
        .map_err(|_| CoordinatorError::Config("invalid MCP control configuration".into()))?;
        #[cfg(feature = "embedded-host")]
        let local_host_id = self.local.as_ref().map(|(host_id, _)| *host_id);
        #[cfg(feature = "embedded-host")]
        if let Some((host_id, backend)) = self.local {
            state.register_local_host(host_id, backend);
        }

        // Rebuild local ownership before the first request after restart.
        if let Err(e) = repopulate_routing(&state).await {
            tracing::warn!(error = %e, "routing-map repopulate at startup failed");
        }

        // A failed prewarm heals on the next host heartbeat.
        if let Err(e) = prewarm_host_registry(&state).await {
            tracing::warn!(error = %e, "startup host-registry prewarm failed");
        }

        // One wake per replica connects placement notifications to the queue scanner.
        let queue_wake = Arc::new(tokio::sync::Notify::new());
        let _pg_listener =
            pg_listener::spawn(cfg.database_url.clone(), state.clone(), queue_wake.clone());

        let _dead_host = dead_host::spawn(dead_host::DeadHostConfig::default(), state.clone());
        self.lifecycle.start_retirement(&state);
        #[cfg(all(feature = "durability", feature = "harness", feature = "integrations"))]
        let _managed_boot = managed_boot::spawn(state.clone());

        #[cfg(feature = "harness")]
        state.agent.start_delivery(&state);
        // ADR 0079: the session-op executor — the lifecycle kernel.
        let _session_ops = session_ops::spawn(state.clone(), state.session_ops_wake.clone());
        let _queue_scanner = queue_scanner::spawn(
            queue_scanner::QueueScannerConfig::default(),
            state.clone(),
            queue_wake,
        );

        #[cfg(feature = "durability")]
        durability::start_retention(&state);

        // Orphaned base-snapshot reaper: image refresh swaps
        // `enabled_images.base_snapshot_id` to a fresh capture and leaves the
        // prior base row dangling (session_id NULL, no pointer). Nothing else
        // deletes it, and it keeps pinning its own chunks via pin-set sources
        // #3/#4 — so without this every refresh leaks a base snapshot's chunks
        // (20–32 GB for the heavy images). Complements checkpoint_retention,
        // which is `session_id IS NOT NULL` only.
        let _base_snapshot_retention = base_snapshot_retention::spawn(
            base_snapshot_retention::BaseSnapshotRetentionConfig::default(),
            state.clone(),
        );

        // ADR 0036: the enable-job scanner drives async image enables
        // (pending → materializing → capturing → ready) recorded by
        // POST /api/enabled-images. Lease-claimed per job, so multiple
        // coord pods cooperate instead of duplicating pipelines.
        let _enable_scanner = enable_scanner::spawn(
            enable_scanner::EnableScannerConfig::from_env(),
            state.clone(),
        );

        #[cfg(feature = "durability")]
        durability::start_idle_workers(&state);

        // In-process hosts have no remote heartbeat to drive reconciliation.
        #[cfg(feature = "embedded-host")]
        let _reconcile_driver = if matches!(state.cfg.mode, crate::config::RunMode::All) {
            Some(reconcile::spawn_in_proc(
                state.clone(),
                reconcile::DEFAULT_TICK_INTERVAL,
            ))
        } else {
            None
        };

        // Chunk-store GC: the pin set is `engram_chunk_store::gc`'s; the 24h
        // grace period in `chunk_gc_candidates` absorbs straggling races. Gated by
        // `ENGRAM_CHUNK_GC_ENABLED` (default ON; the grace window is
        // the real safety net in active-development posture).
        let _gc_sweeps = {
            let cfg = chunk_gc::ChunkGcConfig::from_env();
            chunk_gc::spawn_gc_loops(state.clone(), cfg)
        };

        #[cfg(feature = "harness")]
        let _harness_listener = state
            .agent
            .listen(state.cfg.harness_listen_addr, state.services.host.as_ref())
            .await
            .map_err(CoordinatorError::Io)?;

        // ADR 0023 / 0026: the in-process host's guest channels (credential
        // control, artifact upload) are served by the coord. Each dial carries
        // the calling sandbox, and the request acts for that VM's session.
        // Remote hosts relay these themselves (host-agent → /api/hosts/...).
        #[cfg(feature = "embedded-host")]
        if let Some(host_id) = local_host_id {
            #[cfg(feature = "integrations")]
            {
                let forge_state = state.clone();
                let forge: engram_core::traits::ForgeSink =
                    std::sync::Arc::new(move |sandbox_id, stream| {
                        let st = forge_state.clone();
                        tokio::spawn(crate::api::forge::handle_vsock_connection(
                            st, host_id, sandbox_id, stream,
                        ));
                    });
                state.services.host.set_forge_sink(forge);
            }
            let upload_state = state.clone();
            let upload: engram_core::traits::UploadSink =
                std::sync::Arc::new(move |sandbox_id, stream| {
                    let st = upload_state.clone();
                    tokio::spawn(crate::api::upload::handle_vsock_connection(
                        st, host_id, sandbox_id, stream,
                    ));
                });
            state.services.host.set_upload_sink(upload);
        }

        // ADR 0051 B: the orchestrator-facing app gRPC surface, served
        // BESIDE the axum API (additive — no REST route changes). Spawned so
        // a runtime serve crash doesn't take the web surface down with it
        // (the task just logs). Awaits the same `shutdown_signal()` future
        // the axum side uses below — tokio signal listeners are
        // multi-subscriber, so one SIGTERM/ctrl-c gracefully closes both
        // servers — and the JoinHandle is awaited after axum returns so
        // shutdown drains BOTH servers before the process exits.
        let app_grpc = {
            let grpc_listener = tokio::net::TcpListener::bind(cfg.app_grpc_addr)
                .await
                .map_err(CoordinatorError::Io)?;
            // tonic 0.14: `from_listener(listener, nodelay, keepalive)` became an
            // infallible `From` + builder setters. Same settings as before:
            // nodelay on, keepalive at the default (None).
            let incoming =
                tonic::transport::server::TcpIncoming::from(grpc_listener).with_nodelay(Some(true));
            tracing::info!(addr = %cfg.app_grpc_addr, "app gRPC server listening");
            let serve = grpc_app::server(state.clone())
                .serve_with_incoming_shutdown(incoming, shutdown_signal());
            tokio::spawn(async move {
                if let Err(e) = serve.await {
                    tracing::error!(error = %e, "app gRPC server exited");
                }
            })
        };

        let app = api::router(state.clone());
        let listener = tokio::net::TcpListener::bind(cfg.bind_addr.as_str())
            .await
            .map_err(CoordinatorError::Io)?;
        tracing::info!(addr = %cfg.bind_addr, "coordinator listening");

        // ADR 0050 B: graceful shutdown that doesn't hang on long-lived
        // streams. The graceful future waits for SIGTERM/ctrl-c, then
        // `trigger_shutdown()` flips the watch so SSE `/events` +
        // `/exec/stream` handlers end their streams (tokio-rs/axum#2673:
        // hyper otherwise waits for those connections to close on their own,
        // which they never do → SIGKILL at the grace period). Only then does
        // axum begin draining; the now-finite connections drain fast.
        let shutdown_state = state.clone();
        let graceful = async move {
            shutdown_signal().await;
            shutdown_state.trigger_shutdown();
        };

        // Force-exit backstop: if the drain somehow exceeds the budget
        // (a stuck non-streaming request), exit(0) cleanly BEFORE the
        // kubelet's SIGKILL so we never abandon connections uncleanly.
        // `terminationGracePeriodSeconds` (chart) must exceed
        // preStop drain + this budget.
        {
            let mut rx = state.subscribe_shutdown();
            let budget = shutdown_drain_budget();
            tokio::spawn(async move {
                let _ = rx.wait_for(|shutting_down| *shutting_down).await;
                tokio::time::sleep(budget).await;
                tracing::warn!(
                    budget_secs = budget.as_secs(),
                    "graceful drain exceeded budget; forcing clean exit before SIGKILL",
                );
                std::process::exit(0);
            });
        }

        axum::serve(listener, app)
            .with_graceful_shutdown(graceful)
            .await
            .map_err(CoordinatorError::Io)?;

        // Drain the control and app listeners after the HTTP server.
        #[cfg(all(feature = "durability", feature = "harness", feature = "integrations"))]
        if let Some(task) = mcp_control {
            if let Err(e) = task.await {
                tracing::error!(error = %e, "MCP control task panicked");
            }
        }
        if let Err(e) = app_grpc.await {
            tracing::error!(error = %e, "app gRPC server task panicked");
        }
        Ok(())
    }
}

/// ADR 0050 B: how long after shutdown begins to wait for connections to
/// drain before force-exiting (env `ENGRAM_SHUTDOWN_DRAIN_SECS`, default
/// 25s). Must be < `terminationGracePeriodSeconds − drainSeconds` so the
/// clean exit beats the kubelet's SIGKILL.
fn shutdown_drain_budget() -> std::time::Duration {
    let secs = std::env::var("ENGRAM_SHUTDOWN_DRAIN_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(25);
    std::time::Duration::from_secs(secs)
}

/// Warm `HostRegistry`'s `sandbox_owner` read-through cache from the
/// persisted `sandbox_id → host_id` pairs of active sessions, so the
/// first `/exec` after a coordinator (re)start routes without a
/// PG read-through storm. This is a pure latency optimization — the
/// session→sandbox binding itself lives only in Postgres now
/// (ADR 0047; see [`AppState::resolve_sandbox`]), and `sandbox_owner`
/// self-populates via `host_for_sandbox` on any miss — so a skipped
/// warm just costs one extra read on first access. Sessions in
/// `Pending` / `Idle` / `Dead` have no live sandbox and are left for
/// `/resume`.
async fn repopulate_routing(state: &AppState) -> Result<(), engram_core::MetaError> {
    let sessions = state.services.meta.list_active_sessions().await?;
    let mut warmed = 0usize;
    for s in sessions {
        if let (Some(sandbox_id), Some(host_id)) = (s.sandbox_id, s.host_id) {
            state
                .host_registry
                .record_sandbox_owner(sandbox_id, host_id);
            warmed += 1;
        }
    }
    if warmed > 0 {
        tracing::info!(
            sessions = warmed,
            "warmed sandbox_owner cache for active sessions",
        );
    }
    Ok(())
}

/// ADR 0013 startup hydrate. Read the `hosts` rows persisted in
/// Postgres, and for each one whose `host_addr` is populated +
/// status is Ready/Draining + last heartbeat is recent enough that
/// the dead-host detector wouldn't reap it, warm the pool entry +
/// register a `GrpcHostClient` into `HostRegistry`.
///
/// "Recent enough" is conservative: 60s, which is 2× the default
/// dead-host threshold of 30s. Hosts whose heartbeats are older
/// than that are likely actually dead — we skip them and let
/// dead_host's detector do its job. Their `host_addr` row will be
/// reused if they restart and re-register.
async fn prewarm_host_registry(state: &AppState) -> Result<(), engram_core::MetaError> {
    let rows = state.services.meta.list_active_hosts().await?;
    let cutoff = state.services.clock.now_utc() - chrono::Duration::seconds(60);
    let mut warmed = 0usize;
    for row in rows {
        let Some(host_addr) = row.host_addr.clone() else {
            continue;
        };
        if row.last_heartbeat_at < cutoff {
            tracing::debug!(
                host_id = %row.id,
                last_heartbeat_at = %row.last_heartbeat_at,
                "skipping prewarm for stale host; dead-host detector will reap",
            );
            continue;
        }
        if let Err(e) = state
            .services
            .host_pool
            .warm(row.id, host_addr.clone())
            .await
        {
            tracing::warn!(
                host_id = %row.id,
                host_addr = %host_addr,
                error = %e,
                "startup pool.warm failed; heartbeat will self-heal",
            );
            continue;
        }
        let client = match state.services.host_pool.get(row.id) {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!(
                    host_id = %row.id,
                    error = %e,
                    "startup pool.get failed after warm",
                );
                continue;
            }
        };
        let backend: std::sync::Arc<dyn engram_core::traits::HostClient> =
            std::sync::Arc::new(client);
        state.host_registry.register(row.id, backend);
        warmed += 1;
    }
    if warmed > 0 {
        tracing::info!(
            hosts = warmed,
            "prewarmed host_registry + grpc pool from persisted hosts rows",
        );
    }
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(error = %e, "failed to install SIGTERM handler; ctrl-c only");
                let _ = tokio::signal::ctrl_c().await;
                tracing::info!("coordinator received ctrl-c, shutting down");
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                tracing::info!("coordinator received ctrl-c, shutting down");
            }
            _ = term.recv() => {
                tracing::info!("coordinator received SIGTERM, shutting down");
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        tracing::info!("coordinator received ctrl-c, shutting down");
    }
}

#[derive(Debug)]
pub enum CoordinatorError {
    Config(String),
    Io(std::io::Error),
    UpgradeDrain(engram_upgrade_drain::DrainError),
}

impl std::fmt::Display for CoordinatorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Config(msg) => write!(f, "coordinator config error: {msg}"),
            Self::Io(e) => write!(f, "coordinator io error: {e}"),
            Self::UpgradeDrain(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for CoordinatorError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(e) => Some(e),
            Self::UpgradeDrain(e) => Some(e),
            _ => None,
        }
    }
}

impl From<engram_upgrade_drain::DrainError> for CoordinatorError {
    fn from(e: engram_upgrade_drain::DrainError) -> Self {
        Self::UpgradeDrain(e)
    }
}
