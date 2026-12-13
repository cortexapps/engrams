use std::path::PathBuf;
use std::sync::Arc;

use clap::Parser;
use engram_coordinator::{
    config::{RunMode, SandboxBackendChoice},
    CoordinatorConfig, CoordinatorError, HostRegistry, Services,
};
use engram_core::traits::{HostClient, SecretStore};
#[cfg(feature = "embedded-host")]
mod embedded;
use engram_postgres::PostgresStore;
use engram_secrets_dev::EnvSecretStore;

// jemalloc on Linux, with the sampled heap profiler. See
// engram-heap-profile.
engram_heap_profile::global_allocator!();

#[derive(Parser, Debug)]
#[command(name = "engram-coordinator", version, about)]
struct Cli {
    #[arg(long, env = "ENGRAM_BIND_ADDR", default_value = "0.0.0.0:8080")]
    bind_addr: String,

    #[arg(long, env = "DATABASE_URL")]
    database_url: String,

    #[arg(
        long,
        env = "ENGRAM_MODE",
        default_value = "coordinator",
        value_parser = RunMode::parse,
    )]
    mode: RunMode,

    /// Local-disk root for per-session snapshot directories and the
    /// image registry. Survives process restarts; not durable across
    /// host loss (cross-host durability is git, not snapshots).
    #[arg(long, env = "ENGRAM_LOCAL_PATH", default_value = "./var/engram")]
    local_path: PathBuf,

    #[arg(
        long,
        env = "ENGRAM_SANDBOX_WORK_DIR",
        default_value = "./var/sandboxes"
    )]
    sandbox_work_dir: PathBuf,

    #[arg(
        long,
        env = "ENGRAM_SANDBOX_BACKEND",
        default_value = "firecracker",
        value_parser = SandboxBackendChoice::parse,
    )]
    sandbox_backend: SandboxBackendChoice,

    #[arg(long, env = "ENGRAM_DEFAULT_IMAGE", default_value = "warm-bootstrap")]
    default_image_version: String,

    /// Comma-separated bearer tokens for internal HTTP routes.
    /// Empty rejects all requests unless ENGRAM_ALLOW_INSECURE_INTERNAL_AUTH=1.
    #[arg(
        long,
        env = "ENGRAM_AUTH_TOKENS",
        value_delimiter = ',',
        default_value = ""
    )]
    auth_tokens: Vec<String>,

    /// Local address the harness-channel TCP listener binds to.
    /// Default `127.0.0.1:0` lets the OS pick a free port.
    #[arg(
        long,
        env = "ENGRAM_HARNESS_LISTEN_ADDR",
        default_value = "127.0.0.1:0"
    )]
    harness_listen_addr: std::net::SocketAddr,

    /// Address the orchestrator-facing app gRPC server binds to.
    #[arg(long, env = "ENGRAM_APP_GRPC_ADDR", default_value = "127.0.0.1:50061")]
    app_grpc_addr: std::net::SocketAddr,

    /// Comma-separated bearer tokens for the app gRPC surface.
    /// These are separate from the internal HTTP tokens. An empty list rejects
    /// every app gRPC call, including when insecure internal HTTP is enabled.
    #[arg(
        long,
        env = "ENGRAM_APP_GRPC_TOKENS",
        value_delimiter = ',',
        default_value = ""
    )]
    app_grpc_tokens: Vec<String>,

    /// Address the Prometheus `/metrics` exporter listens on.
    /// Separate port from the main API so scrapers reach a
    /// bearer-free endpoint without going through nginx + IAP.
    #[arg(long, env = "ENGRAM_METRICS_ADDR", default_value = "0.0.0.0:9090")]
    metrics_addr: std::net::SocketAddr,

    /// KEK provider for envelope-encrypting registry credentials.
    /// `env-var` (default) reads a 32-byte key from `--kek-env-var`
    /// (default name `ENGRAM_KEK_MASTER_KEY`, base64-encoded).
    /// `gcp-kms` defers wrap/unwrap to a GCP KMS key (stub today).
    /// `aws-kms` wraps/unwraps via AWS KMS on the SDK default chain
    /// (IRSA in EKS) — ADR 0122; requires `--kek-aws-key-id`.
    #[arg(long, env = "ENGRAM_KEK_PROVIDER", value_parser = parse_kek_choice, default_value = "env-var")]
    kek_provider: KekChoice,

    /// Env var name to read the base64-encoded master key from when
    /// `--kek-provider env-var` is in effect.
    #[arg(
        long,
        env = "ENGRAM_KEK_ENV_VAR",
        default_value = "ENGRAM_KEK_MASTER_KEY"
    )]
    kek_env_var: String,

    /// GCP KMS key resource path (e.g.
    /// `projects/p/locations/global/keyRings/r/cryptoKeys/k`) when
    /// `--kek-provider gcp-kms` is in effect. Required for that mode.
    #[arg(long, env = "ENGRAM_KEK_GCP_RESOURCE")]
    kek_gcp_resource: Option<String>,

    /// AWS KMS KeyId (key ARN preferred; a key id or `alias/...` also
    /// works) when `--kek-provider aws-kms` is in effect. Required for
    /// that mode.
    #[arg(long, env = "ENGRAM_KEK_AWS_KEY_ID")]
    kek_aws_key_id: Option<String>,

    /// Per-session SecretStore backend. `env` reads `$NAME` from the
    /// coordinator's host environment (dev / single-tenant). `gcp`
    /// resolves each image manifest's `[secrets.*]` entry via GCP
    /// Secret Manager at session-create time, authenticated through
    /// the instance metadata server (Workload Identity in GKE).
    /// `aws` resolves via AWS Secrets Manager on the SDK default
    /// chain (IRSA in EKS) — ADR 0122.
    #[arg(long, env = "ENGRAM_SECRETS_BACKEND", value_parser = parse_secrets_choice, default_value = "env")]
    secrets_backend: SecretsChoice,

    /// GCP project ID for `--secrets-backend=gcp`. Required when that
    /// backend is selected.
    #[arg(long, env = "ENGRAM_GCP_PROJECT_ID")]
    gcp_project_id: Option<String>,

    /// Boot-env GitHub App mint engine. `none` (default) leaves
    /// it to the org secrets; `github` configures it here (requires
    /// `--github-app-id` + a private key).
    #[arg(long, env = "ENGRAM_GIT_FORGE", default_value = "none")]
    git_forge: String,

    /// GitHub App ID (numeric, as a string) for `--git-forge=github`.
    #[arg(long, env = "ENGRAM_GITHUB_APP_ID")]
    github_app_id: Option<String>,

    /// Path to the GitHub App private-key PEM for `--git-forge=github`.
    #[arg(long, env = "ENGRAM_GITHUB_APP_PRIVATE_KEY_PATH")]
    github_app_private_key_path: Option<PathBuf>,

    /// GitHub App private-key PEM inline (e.g. piped from a secret
    /// manager). Takes precedence over `--github-app-private-key-path`.
    #[arg(long, env = "ENGRAM_GITHUB_APP_PRIVATE_KEY")]
    github_app_private_key: Option<String>,

    /// App committer email stamped on every in-session commit (git's
    /// `GIT_COMMITTER_EMAIL` in the session env + the in-guest gitconfig
    /// `[user]` fallback). Rides next to the GitHub App config — for GitHub
    /// use `<APP_ID>+<APP_SLUG>[bot]@users.noreply.github.com`. Unset =
    /// no stamping (guest commits fall back to the image's git identity).
    #[arg(long, env = "ENGRAM_GIT_COMMITTER_EMAIL")]
    git_committer_email: Option<String>,

    /// Display name paired with `--git-committer-email`.
    #[arg(long, env = "ENGRAM_GIT_COMMITTER_NAME", default_value = "engrams")]
    git_committer_name: String,
    // ADR 0051: the ADR 0031 human-authentication flags (--auth-mode,
    // --oidc-*, --forward-auth-*, --bootstrap-admins, --dev-default-email,
    // --cookie-secure) are removed. The orchestrator owns human auth; the
    // coordinator authenticates only machine callers via --auth-tokens (the
    // deployment bearer) and --app-grpc-tokens (the app-gRPC bearer).
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum KekChoice {
    EnvVar,
    GcpKms,
    AwsKms,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SecretsChoice {
    Env,
    Gcp,
    Aws,
}

fn parse_secrets_choice(s: &str) -> Result<SecretsChoice, String> {
    match s {
        "env" => Ok(SecretsChoice::Env),
        "gcp" => Ok(SecretsChoice::Gcp),
        "aws" => Ok(SecretsChoice::Aws),
        other => Err(format!(
            "unknown secrets backend `{other}` (expected env | gcp | aws)"
        )),
    }
}

/// ADR 0057 C2: the boot-env GitHub App credential, surfaced as a **fallback
/// secret layer** (canonical `github_app.*` names) behind the org-secret store
/// rather than an eagerly-built engine. Returns `None` for `--git-forge=none`.
///
/// The mint engine is built lazily by [`IntegrationBroker::resolve`] from the
/// composed `SecretStore`: an admin-entered org secret (`github_app.app_id` /
/// `github_app.private_key_pem`) wins; otherwise these boot-env values keep
/// minting working unchanged. Dropping the boot env (`ENGRAM_GITHUB_APP_*`) is
/// the deliberate post-C4 cutover once the key is entered via the UI. The PEM is
/// validated here so a bad key still fails boot (as before).
#[cfg(feature = "integrations")]
fn github_boot_fallback(
    cli: &Cli,
) -> Result<Option<std::collections::HashMap<String, String>>, CoordinatorError> {
    match cli.git_forge.as_str() {
        "none" => Ok(None),
        "github" => {
            let app_id = cli.github_app_id.clone().ok_or_else(|| {
                CoordinatorError::Config("--git-forge=github requires --github-app-id".into())
            })?;
            let pem = match (
                &cli.github_app_private_key,
                &cli.github_app_private_key_path,
            ) {
                (Some(pem), _) => pem.clone(),
                (None, Some(path)) => std::fs::read_to_string(path).map_err(|e| {
                    CoordinatorError::Config(format!("read github app key {}: {e}", path.display()))
                })?,
                (None, None) => {
                    return Err(CoordinatorError::Config(
                        "--git-forge=github requires --github-app-private-key or \
                         --github-app-private-key-path"
                            .into(),
                    ))
                }
            };
            // Fail fast on a malformed key (preserves the old eager-build check).
            engram_git_github::GitHubApp::new(app_id.clone(), &pem)
                .map_err(|e| CoordinatorError::Config(format!("github integration: {e}")))?;
            Ok(Some(std::collections::HashMap::from([
                ("github_app.app_id".to_string(), app_id),
                ("github_app.private_key_pem".to_string(), pem),
            ])))
        }
        other => Err(CoordinatorError::Config(format!(
            "invalid --git-forge `{other}` (expected none | github)"
        ))),
    }
}

/// Initialise the global tracing subscriber (+ optional OpenTelemetry
/// OTLP export; ADR 0019).
///
/// Honors `ENGRAM_LOG_FORMAT` (`pretty`, the default, or `json` for
/// production Cloud Logging ingestion). Falls back to `RUST_LOG` for
/// the filter, then to `info,engram=debug` as a sensible local
/// default. When `OTEL_EXPORTER_OTLP_ENDPOINT` is set, spans are also
/// exported to that collector; otherwise OTLP is inert.
///
/// The returned guard must be held for the lifetime of `main` so spans
/// flush on shutdown (`TelemetryGuard` is itself `#[must_use]`).
fn init_tracing() -> engram_telemetry::TelemetryGuard {
    engram_telemetry::init(engram_telemetry::Config {
        service_name: "engram-coordinator",
        default_filter: "info,engram=debug",
    })
}

fn parse_kek_choice(s: &str) -> Result<KekChoice, String> {
    match s {
        "env" | "env-var" | "envvar" => Ok(KekChoice::EnvVar),
        "gcp-kms" | "gcp" => Ok(KekChoice::GcpKms),
        "aws-kms" | "aws" => Ok(KekChoice::AwsKms),
        other => Err(format!(
            "unknown KEK provider `{other}` (expected env-var | gcp-kms | aws-kms)"
        )),
    }
}

#[tokio::main]
async fn main() -> Result<(), CoordinatorError> {
    // Held for the lifetime of `main`; its `Drop` flushes pending OTLP
    // spans on shutdown (ADR 0019).
    let _telemetry = init_tracing();

    // The chart's pre-upgrade hook runs this image with `upgrade-drain`.
    if std::env::args().nth(1).as_deref() == Some("upgrade-drain") {
        engram_upgrade_drain::run_from_env().await?;
        return Ok(());
    }

    // ADR 0098 D1: time/entropy are injected world inputs. Built once
    // here so pre-`Services` boot code (host-row upsert, heartbeat
    // loop) reads the same clock the rest of the coordinator gets.
    let clock: Arc<dyn engram_core::traits::Clock> =
        Arc::new(engram_core::traits::SystemClock::new());
    let entropy: Arc<dyn engram_core::traits::Entropy> = Arc::new(engram_core::traits::OsEntropy);

    let cli = Cli::parse();
    #[cfg(not(feature = "durability"))]
    let lifetime = engram_coordinator::ephemeral::maximum_lifetime()?;
    if !cfg!(feature = "embedded-host") && matches!(cli.mode, RunMode::All) {
        return Err(CoordinatorError::Config(
            "mode all requires embedded host support".into(),
        ));
    }
    if !cfg!(feature = "integrations")
        && (cli.git_forge != "none"
            || cli.github_app_id.is_some()
            || cli.github_app_private_key_path.is_some()
            || cli.github_app_private_key.is_some())
    {
        return Err(CoordinatorError::Config(
            "GitHub configuration requires integrations".into(),
        ));
    }

    // Bring up the metrics exporter early so any later init step
    // (postgres connect, KEK load, etc.) can record startup
    // counters / timings. Bind failures are logged + swallowed
    // inside `init`; we don't want a busy 9090 to keep the coord
    // from coming up.
    engram_coordinator::metrics::init(cli.metrics_addr);
    // SIGUSR2 → symbolized pprof heap dump in /tmp (the pod's writable
    // emptyDir); allocator stats as Prometheus gauges every 30 s.
    engram_heap_profile::spawn(PathBuf::from("/tmp"), "engram_coordinator");

    let cfg = CoordinatorConfig {
        bind_addr: cli.bind_addr.clone(),
        database_url: cli.database_url.clone(),
        mode: cli.mode,
        local_path: cli.local_path.clone(),
        sandbox_backend: cli.sandbox_backend,
        default_image_version: cli.default_image_version.clone(),
        auth_tokens: cli.auth_tokens.clone(),
        allow_insecure_internal_auth: std::env::var("ENGRAM_ALLOW_INSECURE_INTERNAL_AUTH")
            .as_deref()
            == Ok("1"),
        harness_listen_addr: cli.harness_listen_addr,
        app_grpc_addr: cli.app_grpc_addr,
        app_grpc_tokens: cli.app_grpc_tokens.clone(),
        // An empty committer email must not stamp.
        git_committer_email: cli.git_committer_email.clone().filter(|e| !e.is_empty()),
        git_committer_name: cli.git_committer_name.clone(),
    };

    let pg = PostgresStore::connect(&cfg.database_url)
        .await
        .map_err(|e| CoordinatorError::Config(format!("postgres connect: {e}")))?;
    pg.migrate()
        .await
        .map_err(|e| CoordinatorError::Config(format!("migrate: {e}")))?;
    // Trait-object Arc shared with both the OCI auth resolver
    // (constructed below, before the sandbox backend) and
    // `Services.meta` (further down). PostgresStore wraps a sqlx
    // PgPool that's already cheaply cloneable, so duplicating into
    // the Arc + keeping a local handle for direct trait calls (the
    // host-row heartbeat loop below) is free.
    let meta_arc: Arc<dyn engram_core::traits::MetadataStore> = Arc::new(pg.clone());

    // KEK provider for envelope-encrypted registry credentials.
    // Built early so the OCI auth resolver can reference it.
    // Hard-fail at startup if env-var mode is selected and the env
    // var is missing — encrypting registry passwords with a missing
    // key has worse failure modes than just refusing to start.
    let kek: Arc<dyn engram_crypto::MasterKeyProvider> = match cli.kek_provider {
        KekChoice::EnvVar => Arc::new(
            engram_crypto::EnvVarKeyProvider::from_env(&cli.kek_env_var).map_err(|e| {
                CoordinatorError::Config(format!("KEK env-var `{}`: {e}", cli.kek_env_var))
            })?,
        ),
        KekChoice::GcpKms => {
            let resource = cli.kek_gcp_resource.as_deref().ok_or_else(|| {
                CoordinatorError::Config(
                    "--kek-provider gcp-kms requires --kek-gcp-resource".into(),
                )
            })?;
            Arc::new(
                engram_crypto::GcpKmsProvider::new(resource)
                    .map_err(|e| CoordinatorError::Config(format!("KEK gcp-kms: {e}")))?,
            )
        }
        KekChoice::AwsKms => {
            let key = cli.kek_aws_key_id.as_deref().ok_or_else(|| {
                CoordinatorError::Config("--kek-provider aws-kms requires --kek-aws-key-id".into())
            })?;
            Arc::new(
                engram_kms_aws::AwsKmsProvider::new(key)
                    .await
                    .map_err(|e| CoordinatorError::Config(format!("KEK aws-kms: {e}")))?,
            )
        }
    };
    tracing::info!(provider = ?cli.kek_provider, key_id = %kek.key_id(), "KEK initialised");

    // Build the OCI client up-front. The same instance is shared by
    // (a) the host-agent's image_cache in `--mode=all`, and (b) the
    // coordinator's `/api/enabled-images` enable + refresh handlers.
    // PgAuthResolver dispatches per `auth_kind` — static (decrypt
    // under KEK), GCP Workload Identity, anonymous (short-circuited).
    let auth_resolver: Arc<dyn engram_oci::RegistryAuthResolver> = Arc::new(
        engram_oci_auth::PgAuthResolver::new(meta_arc.clone(), kek.clone()),
    );
    let oci_client = Arc::new(engram_oci::OciClient::new(auth_resolver.clone()));

    // ADR 0007 orphan-reap admin endpoint needs to know which local
    // dir an in-process host-agent materializes into. `--mode=all`
    // is now Process-backend-only (the FC/VZ in-proc arms were
    // retired, #530 item f) and `ProcessBackend` has no chunk store /
    // egress / materialize wiring at all — nothing ever writes under
    // `<local_path>/chunked-rootfs` — so this is unconditionally
    // `None`. Revisit once a real materialize-dir producer exists in
    // `--mode=all` (or the admin reaper grows the multi-host fanout
    // `--mode=coordinator` already needs).
    let coord_materialize_dir: Option<std::path::PathBuf> = None;

    // ADR 0007: blob storage. The Arc backs the chunk store
    // (manifests + content-addressed chunks live here). Hoisting
    // before --mode=all wiring lets the in-process host-agent
    // share one connection. `local` (default) writes under
    // `<local_path>/blobs/`; `gcs` requires `ENGRAM_GCS_BUCKET`
    // and honors `STORAGE_EMULATOR_HOST` for fake-gcs-server in
    // `just dev`.
    let blob = match engram_blob_client::from_env().await {
        Ok(b) => b,
        Err(e) => {
            tracing::error!(error = %e, "blob backend init failed; aborting");
            std::process::exit(1);
        }
    };

    // Phase 3a: every coordinator-side SandboxBackend call routes
    // through HostRegistry. For --mode=all we register a local backend
    // synchronously at startup; for --mode=coordinator the registry
    // starts empty and hosts dial in via /api/hosts/connect.
    let host_registry = Arc::new(HostRegistry::new(meta_arc.clone()));

    // ADR 0044 K4: emit the fleet-demand gauges on a tick (the node-pool
    // autoscaler scales on these), with HOSTS_READY and the Postgres pool
    // gauges.
    {
        let meta = meta_arc.clone();
        let clock = clock.clone();
        let pool = pg.pool().clone();
        tokio::spawn(async move {
            let mut tick = engram_core::periodic(std::time::Duration::from_secs(15));
            loop {
                tick.tick().await;
                ::metrics::gauge!(engram_coordinator::metrics::PG_POOL_CONNECTIONS)
                    .set(f64::from(pool.size()));
                ::metrics::gauge!(engram_coordinator::metrics::PG_POOL_IDLE_CONNECTIONS)
                    .set(pool.num_idle() as f64);
                // ADR 0047: counts from the hosts rows (replica-consistent).
                // Leave gauges at their last value on a transient query error.
                if let Ok(m) =
                    engram_coordinator::placement::fleet_snapshot(meta.as_ref(), clock.now_utc())
                        .await
                {
                    ::metrics::gauge!(engram_coordinator::metrics::HOSTS_READY)
                        .set(m.ready_hosts as f64);
                    ::metrics::gauge!(engram_coordinator::metrics::FLEET_SCHEDULABLE_HOSTS)
                        .set(m.schedulable_hosts as f64);
                    // ADR 0046, corrected 2026-07: free_mib now comes from the
                    // SAME capability/TTL-gated host set as schedulable_hosts
                    // (the retired SQL `fleet_free_mib` counted capability-
                    // failed "ready" hosts as free capacity).
                    ::metrics::gauge!(engram_coordinator::metrics::FLEET_FREE_MIB)
                        .set(m.free_mib as f64);
                }
            }
        });
    }

    #[cfg(feature = "embedded-host")]
    let local = embedded::prepare(&cli, &pg, clock.as_ref()).await?;

    // SecretStore selection. `env` is dev-only (reads `$NAME` from
    // the coordinator's host shell); `gcp` resolves each image
    // manifest's `[secrets.*]` entry against GCP Secret Manager at
    // session-create time, authenticating via the metadata server
    // (Workload Identity); `aws` resolves against AWS Secrets Manager
    // via the SDK default chain (IRSA on EKS) — ADR 0122.
    let deployment_secrets: Arc<dyn SecretStore> = match cli.secrets_backend {
        SecretsChoice::Env => Arc::new(EnvSecretStore::new()),
        SecretsChoice::Gcp => {
            let project = cli.gcp_project_id.clone().ok_or_else(|| {
                CoordinatorError::Config(
                    "--secrets-backend=gcp requires --gcp-project-id (or \
                     ENGRAM_GCP_PROJECT_ID)"
                        .into(),
                )
            })?;
            Arc::new(
                engram_secrets_gcp::GcpSecretManager::new(project)
                    .map_err(|e| CoordinatorError::Config(format!("secrets gcp: {e}")))?,
            )
        }
        SecretsChoice::Aws => Arc::new(
            engram_secrets_aws::AwsSecretsManager::new()
                .await
                .map_err(|e| CoordinatorError::Config(format!("secrets aws: {e}")))?,
        ),
    };

    #[cfg(not(feature = "integrations"))]
    let secrets = deployment_secrets;
    #[cfg(feature = "integrations")]
    let secrets: Arc<dyn SecretStore> = {
        let org =
            engram_coordinator::org_secrets::OrgSecretBackend::new(meta_arc.clone(), kek.clone());
        let mut layers: Vec<Arc<dyn SecretStore>> = vec![Arc::new(org)];
        // Deployment backends can reject synthetic GitHub key names before a fallback runs.
        if let Some(fallback) = github_boot_fallback(&cli)? {
            layers.push(Arc::new(engram_core::traits::StaticSecretStore::new(
                fallback,
            )));
        }
        layers.push(deployment_secrets);
        Arc::new(engram_core::traits::LayeredSecretStore::new(layers))
    };

    // KEK + meta_arc + blob were constructed up-front so the OCI
    // auth resolver / chunk store could reference them. They flow
    // through to Services here unchanged.

    // ADR 0007: one ChunkStore per process. Shared between the
    // host-agent-equivalent PooledBackend (built earlier in
    // `--mode=all`) and the coord's GC admin endpoint. Both
    // consume the same `blob` so chunks the bake writes land in
    // the same keyspace the GC sweeps.
    let chunk_store = engram_chunk_store::ChunkStore::new(blob.clone());
    // ADR 0013: per-pod gRPC pool. Empty at construction; populated
    // on `/api/hosts/register` POSTs and (in `run_with_registry`) at
    // startup from already-registered `hosts` rows.
    let host_pool = Arc::new(engram_protocol::grpc_pool::GrpcHostPool::new());
    // ADR 0047: let the registry dial hosts this replica has never
    // fielded a heartbeat from (multi-replica routing read-through).
    host_registry.set_dialer(host_pool.clone());
    let services = Services {
        meta: meta_arc.clone(),
        host: host_registry.clone() as Arc<dyn HostClient>,
        host_pool,
        secrets,
        kek,
        oci: oci_client,
        auth_resolver,
        blob,
        chunk_store,
        materialize_dir: coord_materialize_dir,
        clock,
        entropy,
    };

    // ADR 0057 C2: the broker carries the static mint-kind registry; engines are
    // built lazily from `services.secrets` (org store → deployment → the boot-env
    // fallback layered above), so no eager GitHub App build at boot.
    #[cfg(feature = "integrations")]
    let integrations = engram_coordinator::integrations::IntegrationBroker::new()
        .with_remote(engram_coordinator::integrations::RemoteConnectionBroker::from_env());

    // ADR 0051: the coordinator no longer assembles a human auth runtime.
    // The orchestrator owns auth/authz; the coordinator authenticates only
    // machine callers (the deployment bearer on the internal HTTP routes and
    // the app-gRPC bearer on the gRPC surface).

    engram_coordinator::run_with_registry_and_local(
        #[cfg(not(feature = "durability"))]
        lifetime,
        cfg,
        services,
        host_registry,
        #[cfg(feature = "embedded-host")]
        local,
        #[cfg(feature = "integrations")]
        integrations,
    )
    .await
}
