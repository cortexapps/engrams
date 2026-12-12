use std::collections::HashMap;

use engram_core::traits::{SecretContext, SessionFence};
use engram_core::types::image::ImageConfig;
use engram_core::types::integration::GuestService;
use engram_core::types::session::{split_image_ref, ImageRef, SessionMode};
use engram_core::types::BindingDisposition;
use engram_core::types::{Session, SessionSpec, SessionState};
use engram_core::SessionId;
use serde::{Deserialize, Serialize};
use tracing::Instrument;

use crate::error::ApiError;
use crate::state::{SessionEvent, SharedState};

/// Default disk sizing for sessions created without an explicit limit.
/// (RAM/vCPU defaults live with their derivation on `ImageConfig` —
/// `resolved_memory_mib`/`resolved_vcpus` in engram-core — since ADR 0081
/// placement reserves them for sessions and captures alike.)
pub(crate) const DEFAULT_DISK_GIB: u32 = 20;

// The cold-boot `SandboxSpec` shape moved to `crate::boot_materializer::
// capture_boot_spec` (ADR 0116): capture keeps the sentinel-slot shape by
// design; the disk-only recovery flavor now overlays the session's persisted
// slot selections (`materialize_cold_boot`).

/// Resolve the session policy's secrets into (env additions, broker egress
/// entries). The session policy is the only source of secrets.
///
/// Each secret's `secret_ref` is resolved via the composed `SecretStore` (the
/// org-secret backend layered ahead of the deployment one). A `literal` secret
/// is placed in the guest env; a `broker` secret installs a per-session
/// placeholder in the env + an egress entry the proxy substitutes on the
/// secret's `allow_hosts` (the guest never holds the value). Missing refs and
/// secret-store errors block launch and resume.
///
/// Issue #535 (c): the per-secret `SecretStore` round trips are independent
/// (no secret's resolution depends on another's), so they run concurrently
/// via `join_all` instead of one-at-a-time — the result folds back into the
/// SAME order-insensitive (env map + entries vec) shape a serial loop would
/// have produced.
pub(crate) async fn resolve_policy_secrets(
    state: &SharedState,
    policy: Option<&engram_core::types::IntegrationPolicy>,
    ctx: &SecretContext<'_>,
    session: SessionId,
) -> Result<
    (
        HashMap<String, String>,
        Vec<engram_core::types::egress::EgressSecretEntry>,
    ),
    ApiError,
> {
    let mut env: HashMap<String, String> = HashMap::new();
    let mut entries: Vec<engram_core::types::egress::EgressSecretEntry> = Vec::new();
    let Some(policy) = policy else {
        return Ok((env, entries));
    };
    let resolved = futures::future::join_all(policy.secrets.iter().map(|s| async move {
        let result =
            resolve_explicit_secret_ref(state.services.secrets.as_ref(), ctx, &s.secret_ref, false)
                .await;
        (s, result)
    }))
    .await;
    for (s, result) in resolved {
        let value = result
            .map_err(|e| ApiError::Internal(format!("policy secret resolution: {e}")))?
            .ok_or_else(|| {
                ApiError::Internal(format!("policy secret {} is not configured", s.env_var))
            })?;
        install_policy_secret(&mut env, &mut entries, s, value, session);
    }
    Ok((env, entries))
}

/// Resolve a persisted policy/capture ref through both supported lookup shapes:
/// the ref remains the logical name for the org-secret backend, and is also
/// carried in `SecretSchema.ref` for deployment backends such as GCP SM.
pub(crate) async fn resolve_explicit_secret_ref(
    secrets: &dyn engram_core::traits::SecretStore,
    ctx: &SecretContext<'_>,
    secret_ref: &str,
    required: bool,
) -> Result<Option<String>, engram_core::SecretError> {
    // An empty ref is persistent config state ("not configured"), not
    // a lookup to attempt: the GCP backend would render it as
    // `projects/<p>/secrets//versions/latest` and 400 on every call,
    // which makes a deterministic defect look transient.
    if secret_ref.trim().is_empty() {
        return Ok(None);
    }
    let schema = engram_core::types::image::SecretSchema {
        r#ref: Some(secret_ref.to_string()),
        required,
        ..Default::default()
    };
    secrets.get(ctx, secret_ref, &schema).await
}

/// Pure: install one resolved secret value into the env (`literal`) or as a
/// broker placeholder + egress entry. The placeholder written to the env is the
/// SAME string put on the entry (built once here), so broker substitution
/// authenticates by construction.
fn install_policy_secret(
    env: &mut HashMap<String, String>,
    entries: &mut Vec<engram_core::types::egress::EgressSecretEntry>,
    secret: &engram_core::types::IntegrationSecret,
    value: String,
    session: SessionId,
) {
    match secret.mode {
        engram_core::types::image::SecretMode::Literal => {
            env.insert(secret.env_var.clone(), value);
        }
        engram_core::types::image::SecretMode::Broker => {
            let placeholder = format!(
                "engram_ph_{}_{}",
                session.as_uuid().simple(),
                short_hash(&secret.env_var),
            );
            env.insert(secret.env_var.clone(), placeholder.clone());
            entries.push(engram_core::types::egress::EgressSecretEntry {
                placeholder,
                real_value: value,
                allow_hosts: secret.allow_hosts.clone(),
                allow_host_patterns: secret.allow_host_patterns.clone(),
            });
        }
    }
}

fn short_hash(s: &str) -> String {
    // Stable 8-char tag of `s`, just for placeholder uniqueness. Not
    // a security primitive — placeholders aren't sensitive.
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    format!("{:08x}", h.finish() & 0xffff_ffff)
}

/// Seal the per-request `secrets` overrides under the deployment KEK —
/// PURE crypto, no PG write. Issue #535 (b): the async KEK seal has no
/// place inside `reserve_and_persist_create`'s DB transaction, so it
/// happens here, BEFORE that call, and the sealed row rides
/// `SessionCreateWriteSet::sealed_secrets` into the transaction instead of
/// a separate post-insert `upsert_session_secrets` write. Caller is
/// expected to have validated `overrides` is non-empty.
pub(crate) async fn seal_session_secrets(
    state: &SharedState,
    session_id: SessionId,
    overrides: &HashMap<String, String>,
) -> Result<engram_core::types::registry::SessionSecrets, ApiError> {
    seal_session_json(state, session_id, overrides, &[], "session secrets").await
}

/// Seal `value`, JSON-encoded, under the deployment KEK into the
/// per-session envelope. `aad` is authenticated but not stored (see
/// `CredCipher::seal_with_aad`); [`open_session_json`] needs the same bytes.
/// `what` names the value in errors; the value itself never appears in one.
pub(crate) async fn seal_session_json<T: Serialize>(
    state: &SharedState,
    session_id: SessionId,
    value: &T,
    aad: &[u8],
    what: &str,
) -> Result<engram_core::types::registry::SessionSecrets, ApiError> {
    let plaintext = serde_json::to_vec(value)
        .map_err(|e| ApiError::Internal(format!("serialize {what}: {e}")))?;
    let cipher = engram_crypto::CredCipher::new(state.services.kek.as_ref());
    let sealed = cipher
        .seal_with_aad(&plaintext, aad)
        .await
        .map_err(|e| ApiError::Internal(format!("seal {what}: {e}")))?;
    Ok(engram_core::types::registry::SessionSecrets {
        session_id,
        wrapped_dek: sealed.wrapped_dek,
        nonce: sealed.nonce.to_vec(),
        ciphertext: sealed.ciphertext,
        key_id: sealed.key_id,
        created_at: state.services.clock.now_utc(),
    })
}

/// Reverse of [`seal_session_json`].
pub(crate) async fn open_session_json<T: serde::de::DeserializeOwned>(
    state: &SharedState,
    row: engram_core::types::registry::SessionSecrets,
    aad: &[u8],
    what: &str,
) -> Result<T, ApiError> {
    let nonce: [u8; 12] = row
        .nonce
        .as_slice()
        .try_into()
        .map_err(|_| ApiError::Internal(format!("{what}: nonce wrong length")))?;
    let sealed = engram_crypto::SealedCred {
        wrapped_dek: row.wrapped_dek,
        nonce,
        ciphertext: row.ciphertext,
        key_id: row.key_id,
    };
    let cipher = engram_crypto::CredCipher::new(state.services.kek.as_ref());
    let plaintext = cipher
        .open_with_aad(&sealed, aad)
        .await
        .map_err(|e| ApiError::Internal(format!("open {what}: {e}")))?;
    serde_json::from_slice(&plaintext)
        .map_err(|e| ApiError::Internal(format!("deserialize {what}: {e}")))
}

/// Material returned by [`resume_manifest_bundle`] — everything the
/// resume path needs from the image's effective config (ADR 0080: the
/// RPC-supplied ImageConfig merged over the Dockerfile-derived
/// defaults) to (1) build the post-resume launch env and (2) rebuild
/// the per-session egress policy (§A.1.7) without a second SecretStore
/// round-trip.
pub(crate) struct ResumeManifestBundle {
    pub config: ImageConfig,
    /// `config.env` with the session policy's secrets applied (ADR 0057:
    /// literal values / broker placeholders). Per-request overrides from
    /// `load_session_secrets` are NOT folded in here — the caller layers them on.
    pub env: HashMap<String, String>,
}

/// Re-resolve the image manifest's `[secrets.*]` schema against the
/// deployment's `SecretStore` for a session. Looks up the session's
/// image_uri in `enabled_images`, parses the cached manifest, calls
/// `services.secrets.resolve(...)` with the same `(repo, tag)`
/// context the create path used, and applies the bundle into a fresh
/// env map via the same `apply_secrets_to_env` rules. Returns the
/// parsed manifest + the resolved bundle + the env-with-placeholders
/// so callers that also need to rebuild the egress policy can do so
/// without a second resolve.
///
/// Re-resolving (vs. snapshotting at create) means an operator who
/// rotates a secret in the deployment's secret store mid-session
/// sees the new value land on the next resume — surprising the
/// harness with a stale value would be a bug, not the fix. The
/// caller is expected to fold per-request overrides
/// (CLAUDE_CODE_OAUTH_TOKEN, etc.) on top via [`load_session_secrets`].
pub(crate) async fn resume_manifest_bundle(
    state: &SharedState,
    session: &Session,
) -> Result<ResumeManifestBundle, ApiError> {
    // ADR 0021 P1.8: resume reads via `get_enabled_image_any` so a
    // session whose image was soft-deleted while it was idle still
    // resumes — the chunk lineage is pinned by the soft-deleted
    // row until the (future) refcount-based GC retires it, and the
    // manifest_toml is still on the same row regardless of the
    // soft-delete flag. Only a completely-physically-missing row
    // (no PG entry at all) is terminal; that's the chunk-GC-ran
    // case, which today's deployment can't reach (GC was pulled
    // pre-ADR-0021, per commit 3a3fa50).
    let enabled = state
        .services
        .meta
        .get_enabled_image_any(&session.image)
        .await?
        .ok_or_else(|| {
            ApiError::Internal(format!(
                "session image `{}` has no enabled_images row at all (lineage gone — chunk-GC or operator nuke); session is unrecoverable",
                session.image,
            ))
        })?;
    // ADR 0080: the row carries the config as typed JSONB — no TOML parse.
    let config = enabled.effective_config();
    let (repo, tag) = split_image_ref(&session.image);
    let secret_ctx = SecretContext {
        repo,
        image_tag: tag,
    };
    // ADR 0057: the launch env's secrets come from the persisted session policy
    // (re-read from PG, like the egress rebuild), not the manifest. Deterministic
    // placeholders (env var + session id) match the egress entries the proxy
    // gets, so broker substitution authenticates after resume.
    let policy = load_session_policy(state, session.id).await?;
    let (policy_secret_env, _egress) =
        resolve_policy_secrets(state, policy.as_ref(), &secret_ctx, session.id).await?;
    let mut env: HashMap<String, String> = config.env.clone();
    env.extend(policy_secret_env);
    Ok(ResumeManifestBundle { config, env })
}

/// Load the persisted session policy. Lookup and parse errors block resume.
pub(crate) async fn load_session_policy(
    state: &SharedState,
    session_id: SessionId,
) -> Result<Option<engram_core::types::IntegrationPolicy>, ApiError> {
    match state
        .services
        .meta
        .get_session_integration_policy(session_id)
        .await?
    {
        Some(json) => engram_core::types::IntegrationPolicy::parse(&json)
            .map_err(|e| ApiError::Internal(format!("session policy: {e}"))),
        None => Ok(None),
    }
}

/// Resolve the persisted environment. A failed load blocks harness spawn.
pub(crate) async fn resolve_session_env(
    state: &SharedState,
    session: &Session,
) -> Result<(ResumeManifestBundle, HashMap<String, String>), ApiError> {
    let bundle = resume_manifest_bundle(state, session).await?;
    let mut env = bundle.env.clone();
    if let Some(overrides) = load_session_secrets(state, session.id).await? {
        env.extend(overrides);
    }
    stamp_committer_env(&state.cfg, &mut env);
    Ok((bundle, env))
}

/// Stamp the deployment's app committer identity (`--git-committer-email`)
/// into a session launch env as git's native `GIT_COMMITTER_*` overrides:
/// every in-session commit is *committed* by the engrams app identity, while
/// authorship stays with the gitconfig `[user]` block (the human initiator
/// when known — ADR 0031 §7 — else this same identity via the in-guest
/// fallback in `engram-session-bundles`). `or_insert` so an image- or
/// caller-supplied value wins over the deployment default. No-op when the
/// deployment doesn't configure a committer email.
fn stamp_committer_env(cfg: &crate::config::CoordinatorConfig, env: &mut HashMap<String, String>) {
    let Some(email) = cfg.git_committer_email.as_ref() else {
        return;
    };
    env.entry("GIT_COMMITTER_EMAIL".into())
        .or_insert_with(|| email.clone());
    env.entry("GIT_COMMITTER_NAME".into())
        .or_insert_with(|| cfg.git_committer_name.clone());
}

/// Rebuild the persisted policy for the resumed guest. Only ordinary sessions
/// can proceed without a guest IP. Required secret, capability, and sealed
/// header reads must succeed before the host can install a policy.
pub(crate) async fn build_resume_egress_policy(
    state: &SharedState,
    session_id: SessionId,
    sandbox_id: engram_core::SandboxId,
    image: &str,
) -> Result<Option<engram_core::types::egress::SessionEgressPolicy>, ApiError> {
    let policy = load_session_policy(state, session_id).await?;
    let Some(guest_ip) = state.services.host.guest_ip(sandbox_id).await else {
        if policy.as_ref().is_some_and(|p| p.managed_deny.is_some()) {
            return Err(ApiError::BadRequest(
                "managed policy requires an enforceable guest identity".into(),
            ));
        }
        return Ok(None);
    };
    build_egress_policy_for_guest(state, session_id, sandbox_id, image, guest_ip, policy)
        .await
        .map(Some)
}

/// Compile persisted policy with a guest identity obtained from the host authority.
pub(crate) async fn build_egress_policy_for_guest(
    state: &SharedState,
    session_id: SessionId,
    sandbox_id: engram_core::SandboxId,
    image: &str,
    guest_ip: std::net::Ipv4Addr,
    policy: Option<engram_core::types::IntegrationPolicy>,
) -> Result<engram_core::types::egress::SessionEgressPolicy, ApiError> {
    let (repo, tag) = split_image_ref(image);
    let secret_ctx = SecretContext {
        repo,
        image_tag: tag,
    };
    let (_policy_env, egress_secrets) =
        resolve_policy_secrets(state, policy.as_ref(), &secret_ctx, session_id).await?;
    let network = policy
        .as_ref()
        .map(|p| p.network.clone())
        .unwrap_or_default();
    let injects =
        crate::session_boot::resolve_inject_entries(state, session_id, policy.as_ref(), image)
            .await?;
    let observes = crate::session_boot::build_observe_entries(policy.as_ref());
    // ADR 0118: replay the session's apps from the persisted RuntimeSpec. A
    // resume that dropped them would silently kill the app-to-app short circuit
    // for the rest of the session's life; one that re-minted them would publish
    // addresses the guest's env — fixed at its first bind — knows nothing about.
    let apps = state
        .services
        .meta
        .get_session_runtime_spec(session_id)
        .await?
        .map(|rs| rs.apps)
        .unwrap_or_default();
    let mut result = assemble_resume_egress_policy(
        session_id,
        sandbox_id,
        guest_ip,
        egress_secrets,
        &network,
        injects,
        observes,
        policy
            .as_ref()
            .map(|policy| policy.guest_services.clone())
            .unwrap_or_default(),
        policy
            .as_ref()
            .map(|policy| policy.tunnels.clone())
            .unwrap_or_default(),
        apps,
    );
    result.managed_deny = policy.and_then(|p| p.managed_deny);
    Ok(result)
}

/// Pure synchronous assembly path for the resume egress policy.
/// Split out from [`build_resume_egress_policy`] so unit tests can
/// exercise the placeholder-matching + allow-list cloning logic
/// without standing up a SharedState. The behaviour mirrors the
/// create path's policy build (sessions.rs around line 635) by
/// construction.
#[allow(clippy::too_many_arguments)]
pub(crate) fn assemble_resume_egress_policy(
    session_id: SessionId,
    sandbox_id: engram_core::SandboxId,
    guest_ip: std::net::Ipv4Addr,
    egress_secrets: Vec<engram_core::types::egress::EgressSecretEntry>,
    network: &engram_core::types::image::NetworkPolicy,
    injects: Vec<engram_core::types::egress::EgressInjectEntry>,
    observes: Vec<engram_core::types::egress::EgressObserveEntry>,
    guest_services: Vec<GuestService>,
    tunnels: Vec<engram_core::types::integration::SessionTunnel>,
    apps: Vec<engram_core::types::egress::AppEndpoint>,
) -> engram_core::types::egress::SessionEgressPolicy {
    engram_core::types::egress::SessionEgressPolicy {
        managed_deny: None,
        session_id,
        sandbox_id,
        guest_ip,
        // ADR 0057: network + secrets come from the session policy, not the
        // manifest. Broker substitution entries were precomputed (with the same
        // deterministic placeholders the resumed env carries).
        network_allow_hosts: network.allow_hosts.clone(),
        network_allow_host_patterns: network.allow_host_patterns.clone(),
        allow_all: false,
        secrets: egress_secrets,
        // ADR 0056 (B′): the resolved Plane-B injections (from the persisted
        // policy), so a resumed session re-injects on the new host.
        injects,
        // ADR 0056 (Phase 4): observe specs (from the persisted policy), so a
        // resumed session keeps emitting assets on the new host.
        observes,
        guest_services,
        tunnels,
        // ADR 0118: the session's own app hostnames, replayed verbatim so the
        // short circuit survives the move to a new host.
        apps,
        // ADR 0057: per-secret mode; the proxy substitutes per entry. Vestigial.
        secret_mode: engram_core::types::image::SecretMode::Broker,
    }
}

/// Reverse of [`seal_session_secrets`]: fetch the sealed row,
/// open it under the deployment KEK, and return the original
/// `(name, value)` map. `Ok(None)` when no row exists (the session
/// either had no overrides at create or was created before this
/// persistence path landed).
pub(crate) async fn load_session_secrets(
    state: &SharedState,
    session_id: SessionId,
) -> Result<Option<HashMap<String, String>>, ApiError> {
    match state.services.meta.get_session_secrets(session_id).await? {
        Some(row) => Ok(Some(
            open_session_json(state, row, &[], "session secrets").await?,
        )),
        None => Ok(None),
    }
}

#[derive(Deserialize)]
pub struct CreateSessionRequest {
    /// Supplied only by the dedicated pinned mTLS creation service.
    #[serde(skip)]
    pub(crate) managed_creation: Option<engram_core::types::managed_create::ManagedCreation>,
    #[serde(skip)]
    pub(crate) mcp_creation: Option<engram_core::types::mcp_policy::McpPolicyCreation>,
    /// ADR 0109: trusted app-gRPC callers can reserve an ID so their external
    /// authorization snapshot exists before the VM starts. The public JSON
    /// surface cannot set this field.
    #[serde(skip)]
    pub requested_session_id: Option<SessionId>,
    /// Which baked image to boot. Required.
    pub image: ImageRef,
    /// How the session uses the image (ADR 0021 P1.3). Defaults to
    /// `SessionMode::Agent` — drive the image's baked harness if it
    /// has one. `SessionMode::DevVm` keeps a harnessed image's agent
    /// resident-but-undriven; the user interacts via shell /
    /// `engram exec`. Per-session *selection* of which harness to
    /// run is gone (the harness is baked at image-bake time).
    #[serde(default)]
    pub mode: SessionMode,
    /// Initial prompt for the agent. Only meaningful when
    /// `mode = Agent` and the image carries a `[harness]` block;
    /// the API rejects with 400 when set alongside `mode = DevVm`
    /// (silent drop is a footgun).
    #[serde(default)]
    pub prompt: Option<String>,
    /// ADR 0107: session mode for the initial `prompt` (e.g. `plan`) —
    /// create-time plan mode is just mode on the first prompt. Ignored when
    /// `prompt` is unset; validated by `send_prompt_core` against the
    /// selected harness's descriptor modes.
    #[serde(default)]
    pub harness_mode: Option<String>,
    /// Per-request secret values keyed by name. A key that an inject entry
    /// of `integration_policy` names in `session_value` is that header's
    /// value: it is sealed apart and never set in the session env (see
    /// `session_credentials::take`). Every other key is an env var.
    #[serde(default)]
    pub secrets: Option<HashMap<String, String>>,
    /// ADR 0055: profile-selected skill bundle names; resolved to reserved-slot
    /// mounts at `prepare_inner` against the fleet's staged bundles. Empty for
    /// non-gRPC / legacy callers.
    #[serde(default)]
    pub selected_skills: Vec<String>,
    /// ADR 0118: the session's apps as `(hostname, port)`. The orchestrator
    /// reserves the hostnames before it calls create, so they arrive here
    /// already minted; the coordinator only persists them and hands them to the
    /// host's egress proxy. Empty for non-gRPC / legacy callers.
    #[serde(default)]
    pub apps: Vec<engram_core::types::egress::AppEndpoint>,
    /// ADR 0056: profile-granted "provider:action[@resource]" capability
    /// strings, parsed + validated at `prepare_inner` and bound to the session
    /// after its row exists. Empty for non-gRPC / legacy callers.
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// ADR 0056 (B′): the orchestrator-compiled per-session integration policy
    /// (gRPC path parses it from `integration_policy_json`). Its inject
    /// `secret_ref`s are resolved host-side into the egress policy at boot.
    /// `None` for non-gRPC / legacy callers.
    #[serde(default)]
    pub integration_policy: Option<engram_core::types::IntegrationPolicy>,
    /// ADR 0062: the selected harness name (a catalog key) for an agent-mode
    /// session — resolved at `prepare_inner` to the `dyn_0` catalog mount + the
    /// `argv` the backend execs. `None` for a dev-VM session.
    #[serde(default)]
    pub selected_harness: Option<String>,
    /// ADR 0106: provider/subject only. The gRPC adapter constructs this from
    /// the trusted orchestrator request; it never contains OAuth material.
    #[serde(skip)]
    pub oauth_credential: Option<engram_core::types::oauth::OAuthCredentialKey>,
    /// Operator labels. The gRPC adapter validates them
    /// (`grpc_app::convert::labels_from_proto`); the JSON surface cannot set
    /// them.
    #[serde(skip)]
    pub labels: engram_core::types::labels::SessionLabels,
}

#[derive(Serialize)]
pub struct CreateSessionResponse {
    pub session_id: SessionId,
    pub status: &'static str,
    pub image_version: String,
    /// Coarse create disposition (ADR 0020: every create is a
    /// base-snapshot restore): `"restored"` if the session booted,
    /// `"queued"` if it found no capacity and was enqueued (ADR 0048),
    /// `"unknown"` on a pre-boot error. Surfaced to the dashboard badge
    /// and used as the `kind` label on `engram_session_boot_seconds`
    /// without re-running the scheduling decision.
    pub kind: &'static str,
}

/// Shared `engram_session_boot_seconds` + `engram_session_create_total`
/// emission for both create entry points (axum + gRPC). Pulling this out
/// keeps the two paths from drifting on metric labels.
fn record_create_metrics(elapsed: f64, outcome: &'static str, kind: &'static str) {
    metrics::histogram!(
        crate::metrics::SESSION_BOOT_SECONDS,
        "phase" => "total",
        "outcome" => outcome,
        "kind" => kind,
    )
    .record(elapsed);
    metrics::counter!(
        crate::metrics::SESSION_CREATE_TOTAL,
        "outcome" => outcome,
    )
    .increment(1);
}

/// Classify a create result into the metric `outcome` label.
fn create_outcome(result: &Result<CreateSessionResponse, ApiError>) -> &'static str {
    match result {
        Ok(_) => "success",
        Err(ApiError::BadRequest(_)) => "bad_request",
        Err(ApiError::NotFound(_)) => "image_not_enabled",
        Err(ApiError::Unavailable(_)) => "scheduling_rejected",
        Err(_) => "internal",
    }
}

/// ADR 0051: transport-agnostic create core the app-gRPC `CreateSession`
/// RPC delegates to. The orchestrator owns auth/authz, so there is no
/// human `Principal` here — `identity_env` carries any harness-secret
/// injection (e.g. `CLAUDE_CODE_OAUTH_TOKEN`) the SecretService resolved.
/// Shares the SAME hardened reserve / queue / detached-boot path
/// (`boot_prepared`) as the gRPC surface. The `_owner` parameter is inert
/// (the `sessions.user_id` column was dropped in the gRPC-only cutover);
/// it's retained on the signature so the app-gRPC `CreateSession` RPC needn't
/// change as orchestrator attribution moves entirely into the task model.
#[tracing::instrument(name = "session.create.grpc", skip_all)]
pub(crate) async fn create_session_core(
    state: &SharedState,
    identity_env: HashMap<String, String>,
    req: CreateSessionRequest,
    _owner: Option<String>,
) -> Result<CreateSessionResponse, ApiError> {
    let start = state.services.clock.now_mono();
    let prepared = match prepare_from_grpc(state, identity_env, &req).await {
        Ok(p) => p,
        Err(e) => {
            let result = Err(e);
            record_create_metrics(
                state
                    .services
                    .clock
                    .now_mono()
                    .saturating_sub(start)
                    .as_secs_f64(),
                create_outcome(&result),
                "unknown",
            );
            return result;
        }
    };
    let result = boot_prepared(
        state,
        prepared,
        start,
        req.oauth_credential.clone(),
        req.mcp_creation.clone(),
        req.managed_creation.clone(),
        req.labels.clone(),
    )
    .await;
    let kind = match &result {
        Ok(body) => body.kind,
        Err(_) => "unknown",
    };
    // Labels go to logs only, never to metric labels: their values are
    // unbounded.
    if let Ok(body) = &result {
        if !req.labels.as_map().is_empty() {
            tracing::info!(session_id = %body.session_id, kind, labels = ?req.labels.as_map(),
                "session created with labels");
        }
    }
    record_create_metrics(
        state
            .services
            .clock
            .now_mono()
            .saturating_sub(start)
            .as_secs_f64(),
        create_outcome(&result),
        kind,
    );
    result
}

/// The shared reserve-and-persist → queue-or-boot → detached-disposition
/// path. Both create entry points (axum + gRPC) hand it a fully-resolved
/// [`PreparedBoot`]; the hardening (ADR 0046 best-fit reservation, ADR 0048
/// queue-on-no-capacity, issue #210 boot detachment, panic backstop) lives
/// here once.
///
/// Issue #535 (b): `reserve_and_persist_create` commits the ENTIRE write-set
/// — the row (placed or queued) plus every satellite (secrets, capabilities,
/// integration policy, harness, selected skills) — in ONE transaction,
/// before any host RPC. The FK-ordering bug class (a satellite write that
/// silently no-ops because the row doesn't exist yet — the ADR 0051
/// forge-token regression) is dead by construction: nothing downstream of
/// this call can observe a partially-written session, so `boot_on_reserved_
/// host` no longer does ANY satellite writes of its own.
async fn boot_prepared(
    state: &SharedState,
    prepared: crate::session_boot::PreparedBoot,
    // Issue #535 (observability): `create_session_core`'s entry mark (a
    // `Clock::now_mono` duration, ADR 0098 D1), so the `coord_prepare`
    // phase covers everything from the RPC landing through the write-set
    // commit — the coordinator-owned serial prefix ahead of the
    // (now-concurrent, host-side) restore work.
    create_start: std::time::Duration,
    oauth_credential: Option<engram_core::types::oauth::OAuthCredentialKey>,
    mcp_creation: Option<engram_core::types::mcp_policy::McpPolicyCreation>,
    managed_creation: Option<engram_core::types::managed_create::ManagedCreation>,
    labels: engram_core::types::labels::SessionLabels,
) -> Result<CreateSessionResponse, ApiError> {
    let crate::session_boot::PreparedBoot {
        managed_selection,
        mut inputs,
        memory_mib,
        cpu_budget_vcpus,
        image_repo,
        image_tag,
        manifest_digest,
        needs_uffd_substrate,
    } = prepared;
    let session_id = inputs.session_id;

    // -------- Candidates (ADR 0046 best-fit, ADR 0048 2D) --------
    // Issue #535 (a) "conscious divergence": kept as its own scan (unlike the
    // manifest/fleet-catalog reads folded into the boot bundle) — placement
    // needs a heartbeat-fresh host view, not a cached one.
    //
    // ADR 0036 amendment (issue #538): gate the candidate pool on the
    // image's manifest digest, the per-host half of the fleet chunk-
    // prestage invariant (the enable-scanner's `prestaging` stage is the
    // other half — an `enabled_images` row only exists once the eligible
    // fleet has staged it). `candidates_for` never surfaces
    // `PickError::ImageNotReady` — a digest match that filters every host
    // out just yields empty `RankedCandidates`, so `reserve_and_persist_
    // create` returns `Queued` below and this falls into the SAME queue arm
    // a capacity miss does. A straggler host that hasn't staged yet simply
    // isn't in the ranked pool; its next heartbeat un-gates it.
    let ctx = crate::placement::ScheduleContext {
        repo: &image_repo,
        image_version: &image_tag,
        // ADR 0078: a base snapshot is fleet-wide (prewarmed on many
        // hosts, #538), not a single-host fact — no authoritative
        // affinity on create. (The old `prefer_snapshot_id` tier keyed
        // on the never-populated `local_snapshots`, so this was already
        // a no-op in prod.)
        snapshot_host: None,
        memory_mib: Some(memory_mib),
        cpu_budget_vcpus: Some(cpu_budget_vcpus),
        required_image_digest: Some(engram_protocol::heartbeat::ManifestDigest::new(
            manifest_digest,
        )),
        exclude_host: None,
        prefer_host: None,
        // ADR 0068: a fresh create with an FC memory-manifest base
        // snapshot needs a host with a healthy UFFD substrate. No
        // `fc_snapshot_version` constraint on create — NOT because a
        // create is somehow exempt from the cross-`SNAPSHOT_VERSION`
        // corruption class (a create IS an FC restore of the base
        // snapshot, ADR 0020; there is no warm pool). Base-template rows
        // now DO carry a real `fc_snapshot_version`
        // (`enabled_images.rs::capture_and_record_base_snapshot`), but
        // this `PreparedBoot` assembly only has `enabled.
        // base_snapshot_memory_manifest`, not the base row's recorded
        // version — the query that builds `enabled` would need a new
        // column threaded through before a create could pair against it.
        // Deferred as a follow-up; not done here to keep this review-fix
        // pass scoped to the two `record_snapshot` call sites (PR #564
        // review findings 2/3).
        caps: crate::placement::CapabilityRequirements {
            needs_uffd_substrate,
            needs_live_substrate: false,
            fc_snapshot_version: None,
        },
        // Fresh create: the harness resolves against the target's own
        // current stamp — nothing pinned yet to prefer.
        prefer_bundles: &[],
    };
    let candidates = crate::placement::candidates_for(
        state.services.meta.as_ref(),
        &ctx,
        state.services.clock.now_utc(),
    )
    .await
    .map_err(engram_core::SandboxError::from)?;
    // ADR 0068 (core-ops-batch correction pass): this path used to fall
    // silently into the `Queued` disposition below with zero visibility
    // into why every host was excluded — the same "no capacity with free
    // hosts" mystery mode `pick_for_session` already fixed on the
    // resume/evac path. Mirror it here.
    if candidates.hosts.is_empty() {
        crate::placement::log_empty_candidates(
            state.services.meta.as_ref(),
            &ctx,
            "create",
            state.services.clock.now_utc(),
        )
        .await;
    }

    // -------- Seal secrets + serialize the policy BEFORE the transaction --------
    // Issue #535 (b): the KEK seal is async crypto with no place inside a DB
    // transaction — do it here, once, and hand the SEALED row (not the
    // plaintext) to `reserve_and_persist_create`.
    // Managed retries use the complete original environment, never current image secrets.
    let creation_secrets = if managed_creation.is_some() {
        Some(
            &inputs
                .agent
                .as_ref()
                .ok_or_else(|| ApiError::Unavailable("managed harness unavailable".into()))?
                .session_env,
        )
    } else {
        inputs.deferred_session_secrets.as_ref()
    };
    let sealed_secrets = match creation_secrets {
        Some(overrides) => Some(seal_session_secrets(state, session_id, overrides).await?),
        None => None,
    };
    let sealed_credential_values = match inputs.credential_values.take() {
        Some(values) => Some(crate::session_credentials::seal(state, session_id, &values).await?),
        None => None,
    };
    let integration_policy_json = match inputs.integration_policy.as_ref() {
        Some(policy) => Some(
            serde_json::to_string(policy)
                .map_err(|e| ApiError::Internal(format!("serialize integration policy: {e}")))?,
        ),
        None => None,
    };

    if mcp_creation.is_some()
        && (!matches!(inputs.selected_harness.as_deref(), Some("claude" | "codex"))
            || inputs.spec.mode != SessionMode::Agent)
    {
        return Err(ApiError::BadRequest(
            "external write policy requires a supported agent harness".into(),
        ));
    }
    let write_set = engram_core::traits::SessionCreateWriteSet {
        managed_boot_selection: if managed_creation.is_some() {
            let selection = managed_selection.ok_or_else(|| {
                ApiError::Unavailable("approved cold boot inputs unavailable".into())
            })?;
            selection.validate()?;
            Some(selection)
        } else {
            None
        },
        managed_initial_prompt: if managed_creation.is_some() {
            crate::api::prompt::managed_initial_prompt(
                state,
                session_id,
                inputs.prompt.clone(),
                inputs.harness_mode.clone(),
            )?
        } else {
            None
        },
        managed_creation: managed_creation.clone(),
        mcp_policy: mcp_creation,
        session_id,
        spec: inputs.spec.clone(),
        mem_budget_mib: memory_mib as i64,
        cpu_budget_vcpus: cpu_budget_vcpus as i32,
        sealed_secrets,
        sealed_credential_values,
        capabilities: inputs.capabilities.clone(),
        integration_policy_json,
        // ADR 0077 phase 3: the session's boot inputs as ONE persisted
        // document, written into `session_runtime_specs` inside the create
        // transaction (subsumes the retired `sessions.selected_skills`
        // column). `reserve_and_persist_create` also mirrors the harness key
        // into the pre-existing `sessions.harness` column.
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            inputs.selected_skills.clone(),
            inputs.selected_harness.clone(),
            // workdir re-derives from the stable image manifest at boot; it is
            // not a re-derivation-drift source, so it is not persisted here.
            None,
            // ADR 0118: apps are minted BEFORE the session exists and can never
            // be re-derived — a resume that re-minted them would produce fresh
            // hostnames while the guest's env, fixed at the first bind, still
            // pointed at the originals.
            inputs.apps.clone(),
        ),
        oauth_binding: oauth_credential
            .map(|key| engram_core::types::oauth::SessionOAuthBinding { session_id, key }),
        labels,
    };

    let disposition = state
        .services
        .meta
        .reserve_and_persist_create(write_set, &candidates.hosts, candidates.affinity_len)
        .await
        .map_err(|e| ApiError::Internal(format!("reserve_and_persist_create: {e}")))?;

    // Held managed creates cannot reach prompt delivery or ordinary boot. The
    // later physical boot consumer must claim this same durable reservation.
    if managed_creation.is_some() {
        return Ok(CreateSessionResponse {
            session_id,
            status: SessionState::Queued.as_str(),
            image_version: image_tag,
            kind: "queued",
        });
    }

    // ADR 0073 → ADR 0108 A6: the create-time initial prompt gets its
    // durable accept here (receipt + user echo + outbox row, committed
    // before any boot), but its DELIVERY rides the spawn:
    // `boot_on_reserved_host` peeks this row, stamps the
    // `ENGRAM_INITIAL_PROMPT*` env (the #542 rail, revived now that the
    // harness consumer exists — #1309 — and WITH a durable record this
    // time), and marks it delivered once `start_agent` returns; the
    // harness's `run_started{prompt_id}` acks it. `RidesBoot` mints no
    // Deliver op and defers the row's due-ness one ACK_TIMEOUT, so
    // nothing chases a prompt that is already riding the boot — the row
    // is purely the at-least-once backstop (a stale-bundle host that
    // ignores the env, a boot that dies pre-stamp, an oversize prompt).
    // Covers BOTH dispositions below (the queued lane's eventual boot
    // runs the same fn). Deterministic `prompt_id` so a create retry
    // dedups against the same outbox row. Best-effort: a failure here
    // logs + proceeds (the session is still usable via a follow-up
    // prompt); we never fail the create over the initial-prompt accept.
    if let Some(text) = inputs.prompt.clone().filter(|s| !s.is_empty()) {
        if let Err(e) = crate::api::prompt::send_prompt_core(
            state,
            session_id,
            format!("create:{session_id}"),
            text,
            inputs.harness_mode.clone(),
            crate::api::prompt::PromptDelivery::RidesBoot,
        )
        .await
        {
            tracing::warn!(%session_id, error = %e, "accept create-time prompt failed");
        }
    }

    let host_id = match disposition {
        // ADR 0048: no host fits → QUEUE (FIFO) instead of 503 — the row +
        // every satellite already committed above, so there is nothing left
        // to persist here; just tell the caller. The queue scanner
        // re-attempts placement as capacity frees / the fleet scales up, and
        // drives the same boot path (`prepare_from_row` → `boot_on_reserved_
        // host`) once a host fits.
        engram_core::traits::CreateDisposition::Queued => {
            if let Err(e) = state
                .emit(
                    session_id,
                    SessionEvent::StatusChanged {
                        from: SessionState::Pending,
                        to: SessionState::Queued,
                        at: state.services.clock.now_utc(),
                    },
                )
                .await
            {
                tracing::warn!(%session_id, error = %e, "emit pending→queued failed; continuing");
            }
            tracing::info!(%session_id, "no capacity — session queued for placement (ADR 0048)");
            // ADR 0068 gap closed (2026-07-11 campaign): this branch —
            // candidates ranked but none fit the 2D budget — used to be
            // the LAST silent placement rejection. Per-host reasons, or
            // this is the "no capacity with free hosts" mystery again.
            crate::placement::log_reserve_no_fit(
                state.services.meta.as_ref(),
                &ctx,
                "create",
                &candidates.hosts,
                memory_mib as i64,
                cpu_budget_vcpus as i32,
                state.services.clock.now_utc(),
            )
            .await;
            return Ok(CreateSessionResponse {
                session_id,
                status: SessionState::Queued.as_str(),
                image_version: image_tag,
                kind: "queued",
            });
        }
        engram_core::traits::CreateDisposition::Placed(host_id) => host_id,
    };

    // -------- Boot on the reserved host --------
    //
    // Issue #210: DETACH the boot pipeline from the cancellable request
    // future. `boot_on_reserved_host` makes a LIVE sandbox in
    // `restore_base_on_host` (session_boot.rs) and only later records it via
    // `transition_session_created`; the compensating `host.destroy` runs
    // solely on that update's `Err` arm, never on a dropped future. Awaited
    // INLINE, a client disconnect between the restore and the update (a slow
    // restore, up to a 240s deadline) drops the future: a running sandbox is
    // left with no recorded binding AND the disposition below — which
    // releases the `pending` reservation / fails the session — never runs,
    // so the reserved capacity stays pinned too.
    //
    // Mirror the resume lane (and ADR 0034 / the #208 teleport detachment):
    // run the boot AND its full disposition in a `tokio::spawn`ed task so the
    // sandbox is always recorded or torn down and the reservation is always
    // released, regardless of the request's fate. The handler awaits the
    // JoinHandle only to shape the connected client's response.
    //
    // Issue #535 (observability): `coord_prepare` ends HERE — everything
    // from `create_session_core` entry through the write-set commit, right
    // before the restore RPC dispatches inside the spawned task.
    metrics::histogram!(crate::metrics::SESSION_BOOT_SECONDS, "phase" => "coord_prepare").record(
        state
            .services
            .clock
            .now_mono()
            .saturating_sub(create_start)
            .as_secs_f64(),
    );
    // ADR 0019 / telemetry restoration (#526): `tokio::spawn` severs the
    // tracing context — a span created inside this future would otherwise
    // become a new orphaned trace root instead of a child of
    // `session.create.grpc`. `.instrument(Span::current())` re-parents the
    // detached body onto the request span; it changes span context only,
    // not task lifetime, so the detach-for-cancellation-safety property
    // from #210 is unaffected.
    let st = state.clone();
    let boot_span = tracing::Span::current();
    let boot_handle = tokio::spawn(
        async move {
            // ADR 0079: the direct (capacity-available) create pipeline is
            // deliberately out-of-op — see the epoch-0 disposition note in
            // the host's `check_session_epoch`. Keep the session identity
            // with epoch zero; this does not claim an op epoch. The
            // queued-create path fences via the create_boot verb.
            match crate::session_boot::boot_on_reserved_host(
                &st,
                inputs,
                host_id,
                SessionFence::new(session_id, 0),
            )
            .await
            {
                Ok(()) => Ok(()),
                Err(crate::session_boot::BootError::NotStarted(e)) => {
                    // The sandbox never came up; release the reservation row so
                    // the host's free capacity is restored at once (reconcile
                    // would also reap it). No Failed transition — nothing usable
                    // ever existed.
                    if let Err(de) = st.services.meta.delete_pending_session(session_id).await {
                        tracing::warn!(%session_id, error = %de,
                            "delete_pending_session after boot failure failed; reconcile will reap");
                    }
                    Err(e)
                }
                Err(crate::session_boot::BootError::Started(e)) => {
                    // The sandbox booted but a later step failed — fail the
                    // session (the sandbox was already unbound by the boot pipeline).
                    let _ = st
                        .services
                        .meta
                        .transition_session(session_id, SessionState::Failed, BindingDisposition::Detach)
                        .await;
                    Err(e)
                }
            }
        }
        .instrument(boot_span),
    );

    let boot_result = boot_handle.await.map_err(|join_err| {
        // The boot task panicked: it did NOT run its disposition, so the
        // pending reservation may still be pinned. The placement reconcile /
        // stale-pending guard (10 min) reclaims it; surface a 500 so the
        // client doesn't believe the session is live.
        ApiError::Internal(format!("session boot task panicked: {join_err}"))
    })?;

    boot_result.map(|()| CreateSessionResponse {
        session_id,
        status: SessionState::Active.as_str(),
        image_version: image_tag,
        // ADR 0020: every session is a base-snapshot restore now.
        kind: "restored",
    })
}

/// ADR 0051: resolve a session's boot inputs for the app-gRPC create. The
/// orchestrator owns auth/authz, so there is no human `Principal` — it passes
/// an `identity_env` carrying any harness-secret injection (e.g.
/// `CLAUDE_CODE_OAUTH_TOKEN`) the SecretService unsealed. Strict image lookup
/// (a create may only target a LIVE enabled image). Shares [`prepare_inner`]
/// with the queue scanner's [`prepare_from_row`] so the two paths can't drift.
pub(crate) async fn prepare_from_grpc(
    state: &SharedState,
    identity_env: HashMap<String, String>,
    req: &CreateSessionRequest,
) -> Result<crate::session_boot::PreparedBoot, ApiError> {
    // The values that inject entries name leave `secrets` here, so they are
    // never set in the session env or sealed with its env overrides.
    let mut secrets = req.secrets.clone();
    let credential_values =
        crate::session_credentials::take(req.integration_policy.as_ref(), &mut secrets)?;
    // Issue #535 (a): the cache always resolves the soft-delete-TOLERANT
    // (`_any`) view — this, the strict live-create path, rejects a
    // soft-deleted row itself instead of forking the cache's fill logic
    // (the queued path's `prepare_from_row` accepts it below).
    let bundle = state
        .boot_bundles
        .bundle_for(state.services.meta.as_ref(), &req.image)
        .await?;
    if bundle.enabled.soft_deleted_at.is_some() {
        return Err(ApiError::BadRequest(format!(
            "image `{}` is not enabled. Operators enable images via \
             POST /api/enabled-images before sessions can reference them.",
            req.image
        )));
    }
    prepare_inner(
        state,
        identity_env,
        &req.image,
        req.mode,
        req.prompt.clone(),
        req.harness_mode.clone(),
        secrets,
        // ADR 0109: the trusted orchestrator reserves the ID before boot so it
        // can persist the immutable authorization snapshot first. Other create
        // paths keep using injected entropy for deterministic replay.
        req.requested_session_id
            .unwrap_or_else(|| SessionId::from(state.services.entropy.uuid())),
        bundle,
        req.selected_skills.clone(),
        req.apps.clone(),
        req.capabilities.clone(),
        req.integration_policy.clone(),
        credential_values,
        req.selected_harness.clone(),
    )
    .await
}

/// ADR 0048 C6: resolve the same boot inputs from a durable `queued` row,
/// so the queue scanner can boot a session no live request is holding.
/// Secret overrides come from the sealed `session_secrets` row. The
/// create-time prompt is NOT re-delivered here — it was enqueued to the
/// durable outbox when the session was first created (ADR 0073), so the
/// delivery driver forwards it once this boot brings the harness up.
/// Tolerant image lookup (the image may have been soft-deleted while the
/// session waited — the lineage is still pinned).
pub(crate) async fn prepare_from_row(
    state: &SharedState,
    session: &Session,
) -> Result<crate::session_boot::PreparedBoot, ApiError> {
    let overrides = load_session_secrets(state, session.id).await?;
    // Issue #535 (a): the queued path stays tolerant of a soft-deleted image
    // (the lineage is still pinned) — the cache's `_any` fill is exactly this.
    // Propagate the cache's own error verbatim (missing row / bad manifest /
    // missing snapshot each carry a distinct message already).
    let bundle = state
        .boot_bundles
        .bundle_for(state.services.meta.as_ref(), &session.image)
        .await?;
    // ADR 0056 (B′): re-read the persisted integration policy so the queued
    // boot re-injects (`resolve_inject_entries` resolves its refs again on the
    // new host, via `boot_on_reserved_host`'s overlapped env/egress leg).
    // Read and parse errors block boot; a missing policy is valid absence.
    let integration_policy = load_session_policy(state, session.id).await?;
    // ADR 0077 phase 3: read the persisted RuntimeSpec so the queued /
    // resumed boot re-resolves the session's dynamic skill NAMES against
    // the current fleet stamp — fixing the ADR 0055 TODO(P1-D) where the
    // scanner booted queued sessions with base skills only. A pre-0077
    // session (no spec row) yields an empty list, i.e. the old behavior —
    // but a READ ERROR (PG blip, spec decode failure) must PROPAGATE, not
    // degrade to "no skills": FC needs skills pre-staged at boot, so a
    // swallowed error here boots the session's whole life without its
    // mounts, silently. The caller's retry (queue scanner tick / resume
    // re-dispatch) is the correct recovery.
    let persisted_skills = state
        .services
        .meta
        .get_session_runtime_spec(session.id)
        .await
        .map_err(|e| {
            ApiError::Internal(format!(
                "runtime spec read for {} failed (retryable — refusing to boot skill-less): {e}",
                session.id
            ))
        })?
        .map(|rs| (rs.selected_skills, rs.apps))
        .unwrap_or_default();
    let (persisted_skills, persisted_apps) = persisted_skills;
    prepare_inner(
        state,
        HashMap::new(),
        &session.image,
        session.mode,
        // The initial prompt already lives in the outbox (enqueued at create);
        // the queued reboot only needs to bring the harness up so the delivery
        // driver can forward it. Same for its mode directive.
        None,
        None,
        overrides,
        session.id,
        bundle,
        // ADR 0077 phase 3: the persisted skill NAMES from the RuntimeSpec
        // (the TODO(P1-D) fix) — re-resolved against the current fleet catalog
        // below, since the sha may have rolled while queued.
        persisted_skills,
        // ADR 0118: the persisted app hostnames, replayed VERBATIM. Re-minting
        // them here would publish fresh addresses while the guest's env, fixed
        // at its first bind, still pointed at the originals.
        persisted_apps,
        // ADR 0056: a queued session's capabilities were already bound to
        // `session_capabilities` at create/enqueue (issue #535 (b): now in
        // the SAME transaction as the row); the re-prepare carries an empty
        // set purely because `capabilities` is no longer read by the boot
        // pipeline at all (see `BootInputs::capabilities` docs).
        Vec::new(),
        // ADR 0056 (B′): the integration policy persisted at create/enqueue,
        // re-read above so the queued boot re-injects on the new host.
        integration_policy,
        // Sealed at create; `resolve_inject_entries` opens them from PG.
        None,
        // ADR 0062: the harness persisted at create/enqueue, re-read so the
        // queued boot mounts + execs the same harness.
        state
            .services
            .meta
            .get_session_harness(session.id)
            .await
            .map_err(|e| ApiError::Internal(format!("get_session_harness: {e}")))?,
    )
    .await
}

/// Shared resolution for both boot entry points (ADR 0048 C5/C6). Mirrors
/// the original create phases: harness-launchable gate → resolve secrets →
/// build spec_env / session_env / agent / network → resolve the base
/// snapshot + budgets. `identity_env` (ADR 0051) carries an
/// orchestrator-resolved harness-secret injection (e.g.
/// `CLAUDE_CODE_OAUTH_TOKEN`) folded into the session env — empty for the
/// queue path, populated only on the gRPC create.
#[allow(clippy::too_many_arguments)]
/// ADR 0055: resolve profile-selected skill bundle names to reserved-slot mount
/// specs. A name resolves against the **fleet stamp ∪ the org-shared upload
/// catalog** (ADR 0055 P2): the fleet bakes identical bundles, so any active
/// host's `current_bundles` (name -> staged sha) is the baked admin catalog, and
/// a name the fleet doesn't carry is looked up in the `mount_catalog` table.
/// Each skill gets a reserved slot (dyn_0..) + the staged sha the host
/// `patch_drive`s in.
pub(crate) async fn resolve_selected_skills(
    state: &SharedState,
    names: &[String],
) -> Result<Vec<engram_core::types::sandbox::AuxRoDrive>, ApiError> {
    use engram_core::types::sandbox::AuxRoDrive;
    if names.is_empty() {
        return Ok(Vec::new());
    }
    // Cap up front so an over-cap request doesn't trigger N catalog lookups.
    // Slots 0-2 are the harness / agentd / guest-tools (ADR 0062/0080), so
    // skills get RESERVED_SLOTS - 3.
    if names.len() > AuxRoDrive::MAX_SKILL_SLOTS {
        return Err(ApiError::BadRequest(format!(
            "session requested {} skills but only {} skill slots exist \
             (slots 0-2 are the harness / agentd / guest-tools)",
            names.len(),
            AuxRoDrive::MAX_SKILL_SLOTS,
        )));
    }
    // Start from the fleet stamp (baked admin bundles)…
    let mut catalog = fleet_bundle_catalog(state).await?;
    // …then fall through to the org-shared upload catalog for any selected name
    // the fleet doesn't carry (ADR 0055 P2).
    for name in names {
        if catalog.contains_key(name) {
            continue;
        }
        if let Some(skill) = state
            .services
            .meta
            .get_skill_by_name(name)
            .await
            .map_err(|e| ApiError::Internal(format!("catalog lookup for skill `{name}`: {e}")))?
        {
            catalog.insert(name.clone(), skill.sha256);
        }
    }
    let view: std::collections::HashMap<&str, &str> = catalog
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    assign_skill_slots(&view, names)
}

/// ADR 0080 §D: the guest-tools bundle's reserved-slot mount for a fresh
/// create, pinned to the fleet's current `guest-tools` generation. Carries
/// engrams-owned in-guest tooling (today: the static `ttyd` agentd's
/// `shell.rs` spawns for the SHELL tab) so session images no longer bake it.
/// `None` (with a LOUD warn) when no host reports one — soft like agentd.
/// The dev Process fleet stages only harness and skill bundles, so a session
/// without this mount degrades to whatever `ttyd` the image itself carries
/// (agentd warns again at StartShell when it falls back), never to a failed
/// create.
pub(crate) async fn resolve_guest_tools_mount(
    state: &SharedState,
) -> Result<Option<engram_core::types::sandbox::AuxRoDrive>, ApiError> {
    use engram_core::types::sandbox::AuxRoDrive;
    let catalog = fleet_bundle_catalog(state).await?;
    let Some(sha) = catalog.get(AuxRoDrive::GUEST_TOOLS_STAMP_KEY) else {
        tracing::warn!(
            "ADR 0080: no host reports a staged `{}` bundle — new sessions get \
             no guest-tools mount; the SHELL tab only works if the image itself \
             bakes ttyd (stage bundle-guest-tools via node-assets / \
             `just bundles-squashfs`)",
            AuxRoDrive::GUEST_TOOLS_STAMP_KEY,
        );
        return Ok(None);
    };
    Ok(Some(AuxRoDrive {
        drive_id: AuxRoDrive::slot_drive_id(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX),
        guest_mount: AuxRoDrive::slot_guest_mount(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX),
        fs_type: "squashfs".into(),
        sha256: Some(sha.clone()),
    }))
}

/// ADR 0080: the agentd bundle's reserved-slot mount for a fresh create,
/// pinned to the fleet's current `agentd` generation. `None` (with a LOUD
/// warn) when no host reports one: the restore then keeps the snapshot's
/// pinned agentd — which the host's restore staging hard-checks — so the
/// session runs a stale-but-working agentd instead of failing the create.
/// Deliberately soft, unlike skills: the Process backend runs no guest
/// agentd at all, and on FC the *capture* path already hard-fails a fleet
/// that stages no agentd bundle, so mis-staging can't compound silently.
pub(crate) async fn resolve_agentd_mount(
    state: &SharedState,
) -> Result<Option<engram_core::types::sandbox::AuxRoDrive>, ApiError> {
    use engram_core::types::sandbox::AuxRoDrive;
    let catalog = fleet_bundle_catalog(state).await?;
    let Some(sha) = catalog.get(AuxRoDrive::AGENTD_STAMP_KEY) else {
        tracing::warn!(
            "ADR 0080: no host reports a staged `{}` bundle — new sessions keep \
             their base snapshot's pinned agentd generation (agentd rolls are \
             NOT reaching this fleet; stage bundle-agentd via node-assets / \
             `just bundles-squashfs`)",
            AuxRoDrive::AGENTD_STAMP_KEY,
        );
        return Ok(None);
    };
    Ok(Some(AuxRoDrive {
        drive_id: AuxRoDrive::slot_drive_id(AuxRoDrive::AGENTD_SLOT_INDEX),
        guest_mount: AuxRoDrive::slot_guest_mount(AuxRoDrive::AGENTD_SLOT_INDEX),
        fs_type: "squashfs".into(),
        sha256: Some(sha.clone()),
    }))
}

/// The fleet's baked bundle catalog: any active host's `current_bundles`
/// (name -> staged sha256). All hosts bake the same generations, so the first
/// non-empty report is authoritative; empty if no host has reported yet. Shared
/// by the session-create resolver and `RegisterSkill`'s fleet-name collision
/// check (ADR 0055 P2: catalog names may not shadow a fleet bundle name).
pub(crate) async fn fleet_bundle_catalog(
    state: &SharedState,
) -> Result<std::collections::HashMap<String, String>, ApiError> {
    // Issue #535 (a): read-through the cache instead of a fresh
    // `list_active_hosts` scan every call — invalidated by `pg_listener` on
    // an actual `current_bundles` stamp change (host roll), not per create.
    let catalog = state
        .boot_bundles
        .fleet_catalog(state.services.meta.as_ref())
        .await?;
    Ok((*catalog).clone())
}

/// Pure half of skill resolution (no I/O): assign each selected skill name to a
/// reserved slot (dyn_0..) carrying its staged content sha from `catalog` (the
/// combined fleet ∪ upload-catalog view). Caps at `RESERVED_SLOTS`; a name in
/// neither source is a 400.
fn assign_skill_slots(
    catalog: &std::collections::HashMap<&str, &str>,
    names: &[String],
) -> Result<Vec<engram_core::types::sandbox::AuxRoDrive>, ApiError> {
    use engram_core::types::sandbox::AuxRoDrive;
    if names.len() > AuxRoDrive::MAX_SKILL_SLOTS {
        return Err(ApiError::BadRequest(format!(
            "session requested {} skills but only {} skill slots exist \
             (slots 0-2 are the harness / agentd / guest-tools)",
            names.len(),
            AuxRoDrive::MAX_SKILL_SLOTS,
        )));
    }
    let mut mounts = Vec::with_capacity(names.len());
    for (i, name) in names.iter().enumerate() {
        // Skills occupy dyn_3.. — slot 0 is the harness (ADR 0062), slot 1
        // is agentd, slot 2 is guest-tools (ADR 0080).
        let slot = AuxRoDrive::FIRST_SKILL_SLOT_INDEX + i;
        let sha = catalog.get(name.as_str()).ok_or_else(|| {
            ApiError::BadRequest(format!(
                "skill `{name}` is unknown (not a staged fleet bundle and not in the \
                 upload catalog), or no host has reported its bundle yet"
            ))
        })?;
        mounts.push(AuxRoDrive {
            drive_id: AuxRoDrive::slot_drive_id(slot),
            guest_mount: AuxRoDrive::slot_guest_mount(slot),
            fs_type: "squashfs".into(),
            sha256: Some((*sha).to_string()),
        });
    }
    Ok(mounts)
}

#[allow(clippy::too_many_arguments)] // cohesive session-create inputs; threading a struct buys nothing
async fn prepare_inner(
    state: &SharedState,
    identity_env: HashMap<String, String>,
    image_uri: &str,
    mode: SessionMode,
    prompt: Option<String>,
    // ADR 0107: the mode directive riding the create-time prompt.
    harness_mode: Option<String>,
    secret_overrides: Option<HashMap<String, String>>,
    session_id: SessionId,
    // Issue #535 (a): the per-enabled-image boot bundle (manifest already
    // parsed, base snapshot already fetched) — a read-through cache fill,
    // not per-create I/O. `Arc` because the cache hands out shared handles.
    bundle: std::sync::Arc<crate::boot_bundle::BootBundle>,
    // ADR 0055: profile-selected skill names; resolved to reserved-slot mounts.
    selected_skills: Vec<String>,
    // ADR 0118: the session's apps, already resolved to public hostnames.
    apps: Vec<engram_core::types::egress::AppEndpoint>,
    // ADR 0056: profile-granted "provider:action[@resource]" capability strings.
    capabilities: Vec<String>,
    // ADR 0056 (B′): the orchestrator-compiled integration policy, if any.
    integration_policy: Option<engram_core::types::IntegrationPolicy>,
    // The values named by `session_value` entries, still to be sealed (create only).
    credential_values: Option<crate::session_credentials::CredentialValues>,
    // ADR 0062: the selected harness name (catalog key) — resolved to the dyn_0
    // catalog mount + argv, and persisted so queue/resume can reconstruct it.
    selected_harness: Option<String>,
) -> Result<crate::session_boot::PreparedBoot, ApiError> {
    // ADR 0021 P1.3: a dev-VM session leaves any baked harness undriven,
    // so a prompt is meaningless — reject it explicitly.
    if mode.is_dev_vm() && !prompt.as_deref().map(str::is_empty).unwrap_or(true) {
        return Err(ApiError::BadRequest(
            "`prompt` requires `mode = agent` — a dev-VM session has no agent to receive it".into(),
        ));
    }

    // ADR 0056: parse + validate the capability strings now (a malformed one
    // is a create-time 400, mirroring the skills cap check). Nothing enforces
    // them yet; they are bound to the session after its row exists.
    let capabilities = capabilities
        .iter()
        .map(|s| engram_core::types::Capability::parse(s))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| ApiError::BadRequest(format!("invalid capability: {e}")))?;

    let (image_repo, image_tag) = {
        let (r, t) = split_image_ref(image_uri);
        (r.to_string(), t.to_string())
    };
    // Issue #535 (a): the effective config was computed ONCE at
    // bundle-fill time (enable or cache-refresh), not per create.
    let config = &bundle.config;
    // ADR 0062: the harness is no longer baked into the image — it's selected
    // per session and resolved from the catalog below (`resolve_harness`). The
    // image's `[harness]` block, if any legacy one survives, is ignored here.

    // -------- Resolve the session policy's secrets --------
    // Literal secrets fold into the guest env; broker secrets become egress
    // substitution entries (placeholder in env).
    let secret_ctx = SecretContext {
        repo: &image_repo,
        image_tag: &image_tag,
    };
    let (policy_secret_env, egress_secrets) =
        resolve_policy_secrets(state, integration_policy.as_ref(), &secret_ctx, session_id).await?;

    let spec = SessionSpec {
        image: image_uri.to_string(),
        mode,
    };

    // -------- Build the sandbox env --------
    // Base = image manifest `[env]`; then the policy's secrets (literal values /
    // broker placeholders) layered on.
    let mut spec_env: HashMap<String, String> = config.env.clone();
    spec_env.extend(policy_secret_env);

    // The map that gets sealed into `session_secrets` and replayed on resume.
    // It folds together (a) Literal-mode per-request user overrides and (b) the
    // orchestrator-resolved `identity_env` (ADR 0051) — independent of
    // `secret_mode`, because identity_env is the trusted orchestrator's harness
    // injection, NOT a user override. identity_env wins on key collision.
    // `deferred_session_secrets` stays `None` when the merged map is empty, so
    // the queue path (empty identity_env, no Literal overrides) keeps exactly
    // today's behavior.
    let mut deferred_map: HashMap<String, String> = HashMap::new();
    // Per-request `secrets` overrides are literal env, injected verbatim and
    // sealed for resume. The values that inject entries name are already
    // gone from this map (`session_credentials::take`).
    if let Some(overrides) = secret_overrides.as_ref() {
        for (name, value) in overrides {
            spec_env.insert(name.clone(), value.clone());
            deferred_map.insert(name.clone(), value.clone());
        }
    }

    let mut session_env = spec_env.clone();
    session_env.insert("ENGRAM_SESSION_ID".into(), session_id.to_string());

    // ADR 0051: fold the orchestrator-resolved harness identity env (e.g.
    // CLAUDE_CODE_OAUTH_TOKEN) into the session env for the live launch, AND
    // into the deferred map so it is sealed into `session_secrets` and
    // replayed on resume. identity_env wins on key collision (over Literal
    // overrides). Empty for the queue path; populated only on the gRPC create
    // where the orchestrator resolved it. NEVER log these values.
    for (k, v) in identity_env {
        session_env.insert(k.clone(), v.clone());
        deferred_map.insert(k, v);
    }

    // App committer identity (deployment config): stamped after every other
    // layer with `or_insert`, so anything explicit above wins. Resume takes
    // the same stamp via `resolve_session_env` for ordinary sessions. Managed
    // reservations seal the complete original environment in `boot_prepared`.
    stamp_committer_env(&state.cfg, &mut session_env);

    let deferred_session_secrets: Option<HashMap<String, String>> = if deferred_map.is_empty() {
        None
    } else {
        Some(deferred_map)
    };

    // The forge/upload broker-token injection is NOT done here: minting is a
    // per-spawn, not a durable, write, so it's deferred to `boot_on_reserved_
    // host`'s overlapped env/egress leg (issue #535 (c)) — by the time that
    // runs, the row has existed since `reserve_and_persist_create` committed
    // the whole write-set transactionally (issue #535 (b)), so the FK it
    // mints against (`session_broker_tokens` → `sessions.id`) is always
    // satisfiable. The git config rides `BootInputs` so the deferred
    // injection can stamp the forge owner.
    // ADR 0062: resolve the per-session harness from the catalog → the AgentSpec
    // the backend execs + the `dyn_0` mount carrying the current catalog
    // generation. `None` for a dev VM (no harness, dyn_0 stays sentinel).
    let (agent, harness_mount, harness_egress, managed_launch) = match resolve_harness(
        state,
        selected_harness.as_deref(),
        mode,
        session_id,
        session_env.clone(),
        config.workdir.clone(),
        harness_mode.as_deref(),
    )
    .await?
    {
        // CREATE retains the launch metadata with dyn_0 and merges its egress
        // into the session policy before reservation.
        Some(h) => (Some(h.agent), Some(h.mount), h.egress, Some(h.launch)),
        None => (None, None, Default::default(), None),
    };

    // ADR 0063 addendum: fold the selected harness's declared egress
    // (`harness.toml [egress]` — route-independent hosts) into the session policy
    // BEFORE the boot network is read and the policy is persisted, so queued
    // boots / resume / recovery all re-read the merged value. Profiles never
    // list LLM-provider hosts themselves.
    let integration_policy =
        engram_core::types::merge_harness_egress(integration_policy, &harness_egress);

    // ADR 0057: egress network comes from the session policy (deny-all when the
    // session has no policy — e.g. a direct/CLI create), never the manifest.
    let network = integration_policy
        .as_ref()
        .map(|p| p.network.clone())
        .unwrap_or_default();

    // -------- Base snapshot + budgets --------
    // Issue #535 (a): the record was fetched ONCE at bundle-fill time
    // (`bundle_for` already errors if the enabled image has no base
    // snapshot) — no per-create `get_snapshot` on this path.
    let base_snapshot_id = bundle.base_snapshot.id;
    // ADR 0116: slot assembly (skills dyn_3.., agentd dyn_1, guest-tools
    // dyn_2, harness dyn_0 — ADR 0055/0080/0062) lives in the boot
    // materializer, shared with the disk-only cold-boot recovery so the two
    // paths can never disagree about what rides the reserved slots. The
    // per-slot semantics (soft agentd/guest-tools, hard skills) are
    // documented on the resolvers.
    let harness_slot = match (harness_mount, agent.as_ref()) {
        (Some(mount), Some(spec)) => Some((spec.argv[0].clone(), mount)),
        _ => None,
    };
    let selected_mounts =
        crate::boot_materializer::slot_plan_for_create(state, harness_slot, &selected_skills)
            .await?
            .into_mounts();
    // Issue #535 (a): already resolved at bundle-fill time; reuse rather
    // than recompute (identical inputs, so identical outputs).
    let memory_mib = bundle.memory_mib;
    let cpu_budget_vcpus = bundle.cpu_budget_vcpus;
    // ADR 0036 amendment (issue #538): carried so `boot_prepared` can gate
    // the reserve-side `ScheduleContext` on `required_image_digest`.
    let manifest_digest = bundle.enabled.manifest_digest.clone();

    let managed_selection =
        bundle
            .base_snapshot
            .disk_manifest
            .zip(managed_launch)
            .map(|(base_manifest, launch)| {
                let mut mounts = selected_mounts.clone();
                mounts.sort_by_key(|d| {
                    (0..engram_core::types::sandbox::AuxRoDrive::RESERVED_SLOTS)
                        .position(|i| {
                            d.drive_id == engram_core::types::sandbox::AuxRoDrive::slot_drive_id(i)
                        })
                        .unwrap_or(usize::MAX)
                });
                engram_core::types::managed_bridge::ManagedBootSelection {
                    launch,
                    image: image_uri.into(),
                    image_digest: manifest_digest.clone(),
                    base_manifest,
                    aux_ro_drives: mounts,
                    vcpus: cpu_budget_vcpus,
                    memory_mib,
                    disk_gib: config
                        .resources
                        .suggested_disk_gib
                        .unwrap_or(DEFAULT_DISK_GIB),
                }
            });
    Ok(crate::session_boot::PreparedBoot {
        managed_selection,
        inputs: crate::session_boot::BootInputs {
            session_id,
            spec,
            base_snapshot_id,
            base_snapshot: bundle.base_snapshot.clone(),
            spec_env,
            agent,
            session_env,
            egress_secrets,
            network,
            selected_mounts,
            // ADR 0077 phase 3: the raw skill names, persisted in the
            // RuntimeSpec so a queued re-prepare / resume re-resolves them.
            selected_skills,
            // ADR 0118: persisted verbatim in the RuntimeSpec — unlike skills
            // these are never RE-resolved, because the guest's env was built
            // from these exact hostnames before the first boot.
            apps,
            capabilities,
            integration_policy,
            selected_harness,
            deferred_session_secrets,
            credential_values,
            prompt: prompt.filter(|s| !s.is_empty()),
            harness_mode,
        },
        memory_mib,
        cpu_budget_vcpus,
        image_repo,
        image_tag,
        manifest_digest,
        // ADR 0068: this create restores the enabled image's base
        // snapshot — the placement gate needs the UFFD substrate iff
        // that base snapshot carries a memory manifest (an FC image;
        // VZ/Process enabled-image rows never set this).
        needs_uffd_substrate: bundle.enabled.base_snapshot_memory_manifest.is_some(),
    })
}
/// ADR 0051: fetch a session by id (gRPC `GetSession`). 404 on unknown id.
pub(crate) async fn get_session_core(
    state: &SharedState,
    id: SessionId,
) -> Result<Session, ApiError> {
    Ok(state.services.meta.get_session(id).await?)
}

/// ADR 0051: the trusted-caller session list (gRPC `ListSessions`): ALL
/// active sessions whose labels match `selector`, no owner scoping. Owner
/// annotation (`owner_email` / `owner_name`) is left empty — the
/// orchestrator resolves identities from its own task model.
pub(crate) async fn list_sessions_core(
    state: &SharedState,
    selector: &engram_core::types::labels::SessionLabels,
) -> Result<ListSessionsResponse, ApiError> {
    let all = state
        .services
        .meta
        .list_active_sessions_with_labels(selector)
        .await?;
    let sessions = all
        .into_iter()
        .map(|session| SessionListItem {
            session,
            owner_email: None,
            owner_name: None,
        })
        .collect();
    Ok(ListSessionsResponse { sessions })
}

/// One row of the session list. Flattens the `Session` (so existing
/// consumers see the same fields) and adds the owner's identity for the
/// admin "All sessions" view's owner chips. `owner_*` is `None` in the
/// "mine" view (the owner is implicit — you).
#[derive(Serialize)]
pub struct SessionListItem {
    #[serde(flatten)]
    pub session: Session,
    pub owner_email: Option<String>,
    pub owner_name: Option<String>,
}

#[derive(Serialize)]
pub struct ListSessionsResponse {
    pub sessions: Vec<SessionListItem>,
}

/// ADR 0079: how long `delete_session_core` observes its just-enqueued
/// destroy op before returning the retryable "teardown in flight" 409.
/// Short: the destroy verb's user-visible work (terminal flip + destroy
/// RPC dispatch) lands in seconds; only an op queued behind a slow
/// in-flight resume/evict outlasts this, and the retry is idempotent.
const DESTROY_OBSERVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// ADR 0051: terminate a session + tear down its sandbox (gRPC
/// `DeleteSession`). Idempotent: an already-terminal or unknown-then-raced
/// session returns `Ok(())`.
///
/// ADR 0079: the teardown body (the terminate-first / fenced-teardown
/// pipeline) is the DESTROY VERB (`session_verbs::destroy`); this handler
/// only enqueues (idempotency key `"destroy"` — one destroy per session,
/// ever) and bounded-observes the op. An in-flight resume/evict op ahead
/// in the queue runs first — the terminate-races-resume #211 interleaving
/// is closed by ordering, and the destroy claim's epoch bump fences any
/// stale predecessor's writes.
pub(crate) async fn delete_session_core(
    state: &SharedState,
    id: SessionId,
) -> Result<(), ApiError> {
    use engram_core::types::session_op::{EnqueueOutcome, OpKind, OpState};
    // An unknown id surfaces as 404 before any enqueue — matching the
    // get/exec contract (and the retired inline body's `terminate_session`
    // lookup).
    state.services.meta.get_session(id).await?;

    let outcome = crate::session_ops::enqueue(
        state,
        id,
        OpKind::Destroy,
        serde_json::json!({}),
        Some("destroy"),
    )
    .await
    .map_err(|e| ApiError::Internal(format!("destroy enqueue failed: {e}")))?;
    // `Duplicate` = a prior DELETE's destroy op is still queued or running
    // (the keyed row) — observe that op.
    let op_id = match outcome {
        EnqueueOutcome::Claimed(op) | EnqueueOutcome::Queued(op) => Some(op.id),
        EnqueueOutcome::Duplicate => state
            .services
            .meta
            .op_latest_for_kind(id, OpKind::Destroy)
            .await
            .ok()
            .flatten()
            .map(|op| op.id),
    };

    crate::session_ops::observe_op(
        state,
        op_id,
        DESTROY_OBSERVE_TIMEOUT,
        "session teardown in flight (destroy op enqueued behind an in-flight op); retry \
         shortly",
        |op| async move {
            // The terminal flip is the user-visible outcome; it lands before
            // the (best-effort, can-take-seconds) sandbox destroy finishes.
            match state.services.meta.get_session(id).await {
                Ok(s) if s.status.is_terminal() => return Ok(Some(())),
                Ok(_) => {}
                // Row hard-deleted (FK cascade) — idempotent 204.
                Err(engram_core::MetaError::NotFound) => return Ok(Some(())),
                Err(e) => return Err(e.into()),
            }
            let Some(op) = op else { return Ok(None) };
            match op.state {
                OpState::Done => Ok(Some(())),
                OpState::Failed => Err(ApiError::Internal(format!(
                    "session teardown failed: {}",
                    op.error.as_deref().unwrap_or("destroy op failed")
                ))),
                OpState::Cancelled => Err(ApiError::Conflict(
                    "session teardown was cancelled; retry the delete".into(),
                )),
                OpState::Queued | OpState::Running => Ok(None),
            }
        },
    )
    .await
}

/// ADR 0023: when a forge is configured and the image declares `[git]`,
/// mint a per-session credential-broker token (stored in
/// `state.git_broker_tokens`) and inject the forge env so the in-session
/// `GIT_ASKPASS` helper can fetch credentials + open PRs. No-op when no
/// forge is configured or the image has no `[git]` block. Re-minting on
/// resume is fine — the latest token wins.
/// Mint-or-reuse the session's broker token (stored in
/// `state.git_broker_tokens`). Idempotent: a later call from the
/// `/exec` path returns the SAME token rather than orphaning a fresh
/// one. ADR 0023 minted it for the forge seam; ADR 0026 reuses it for
/// the artifact-upload seam (the name is historical). The
/// `loopback_endpoint` (`http://127.0.0.1:<port>`) is returned for the
/// HostTcp/ProcessBackend path so the in-guest helper can reach the
/// coord on loopback; `None` on the vsock (Firecracker) path.
pub(crate) async fn get_or_mint_broker_token(
    state: &SharedState,
    session_id: SessionId,
) -> Option<String> {
    // Fast path: this pod already unsealed it.
    if let Some(existing) = state.git_broker_tokens.get(&session_id) {
        return Some(existing.value().clone());
    }
    // Read-through: another replica (or a prior life of this pod)
    // minted it — the PG row is the authority.
    match load_broker_token(state, session_id).await {
        Ok(Some(token)) => {
            state.git_broker_tokens.insert(session_id, token.clone());
            return Some(token);
        }
        Ok(None) => {}
        Err(e) => {
            tracing::warn!(%session_id, error = %e, "broker token read-through failed");
            return None;
        }
    }
    // Mint, seal, insert first-writer-wins; on a lost race read the
    // winner's token so every replica injects the SAME value.
    let minted = format!(
        "{}{}",
        state.services.entropy.uuid().simple(),
        state.services.entropy.uuid().simple()
    );
    let cipher = engram_crypto::CredCipher::new(state.services.kek.as_ref());
    let sealed = match cipher.seal(minted.as_bytes()).await {
        Ok(s) => s,
        Err(e) => {
            tracing::warn!(%session_id, error = %e, "broker token seal failed");
            return None;
        }
    };
    let row = engram_core::types::registry::SessionBrokerToken {
        session_id,
        wrapped_dek: sealed.wrapped_dek,
        nonce: sealed.nonce.to_vec(),
        ciphertext: sealed.ciphertext,
        key_id: sealed.key_id,
    };
    match state.services.meta.insert_broker_token(row).await {
        Ok(true) => {
            state.git_broker_tokens.insert(session_id, minted.clone());
            Some(minted)
        }
        Ok(false) => match load_broker_token(state, session_id).await {
            Ok(Some(token)) => {
                state.git_broker_tokens.insert(session_id, token.clone());
                Some(token)
            }
            Ok(None) | Err(_) => {
                tracing::warn!(%session_id, "lost the mint race but the winner's row is unreadable");
                None
            }
        },
        Err(e) => {
            tracing::warn!(%session_id, error = %e, "insert_broker_token failed");
            None
        }
    }
}

/// Load + unseal the session's broker token from PG, if a row exists.
pub(crate) async fn load_broker_token(
    state: &SharedState,
    session_id: SessionId,
) -> Result<Option<String>, String> {
    let Some(row) = state
        .services
        .meta
        .get_broker_token(session_id)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    let nonce: [u8; 12] = row
        .nonce
        .as_slice()
        .try_into()
        .map_err(|_| "broker token nonce is not 12 bytes".to_string())?;
    let sealed = engram_crypto::SealedCred {
        wrapped_dek: row.wrapped_dek,
        nonce,
        ciphertext: row.ciphertext,
        key_id: row.key_id,
    };
    let cipher = engram_crypto::CredCipher::new(state.services.kek.as_ref());
    let plain = cipher.open(&sealed).await.map_err(|e| e.to_string())?;
    String::from_utf8(plain)
        .map(Some)
        .map_err(|_| "broker token is not utf-8".to_string())
}

fn loopback_endpoint(state: &SharedState) -> Option<String> {
    if matches!(
        state.services.host.harness_dial(),
        engram_core::traits::HarnessDial::HostTcp
    ) {
        state
            .cfg
            .bind_addr
            .rsplit_once(':')
            .map(|(_host, port)| format!("http://127.0.0.1:{port}"))
    } else {
        None
    }
}

/// Every env a freshly-spawned harness needs beyond `session_env`:
/// the forge broker token (git-gated) and the artifact-upload token
/// (universal — the `engram-share` skill is baked into every image).
///
/// This is THE injector for both harness-spawn paths — session
/// create and resume's harness rebuild. One shared entry point keeps
/// the two from drifting apart (a resume that misses the upload env
/// breaks `engram-share` until the next cold create). If you add an env here, both paths get it.
pub(crate) async fn inject_harness_env(
    state: &SharedState,
    session_id: SessionId,
    env: &mut HashMap<String, String>,
) -> Result<(), ApiError> {
    inject_forge_env(state, session_id, env).await?;
    // ADR 0026: artifact-upload token, injected for every image
    // (not git-gated) so the baked `engram-share` skill always works.
    inject_upload_env(state, session_id, env).await?;
    Ok(())
}

pub(crate) async fn inject_forge_env(
    state: &SharedState,
    session_id: SessionId,
    env: &mut HashMap<String, String>,
) -> Result<(), ApiError> {
    // ADR 0056 P2: forge env is injected when the session holds a capability for a
    // provider that (a) resolves a mint engine AND (b) declares a git-forge host
    // (`Integration::git_forge_host`). De-hardcodes the old `"github"` literal — any
    // git-forge integration (github today; gitlab/gitea later) gets the askpass env.
    // The manifest `[git]` block is retired — git binding rides the profile's caps.
    let caps = state
        .services
        .meta
        .get_session_capabilities(session_id)
        .await?;
    // The session's bound caps that belong to a git-forge provider.
    let mut git_caps: Vec<&engram_core::types::Capability> = Vec::new();
    let mut seen: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for provider in caps.iter().map(|c| c.provider.as_str()) {
        if !seen.insert(provider) {
            continue;
        }
        let is_git_forge = state
            .integrations
            .resolve(provider, &state.services.secrets)
            .await
            .and_then(|e| e.git_forge_host())
            .is_some();
        if is_git_forge {
            git_caps.extend(caps.iter().filter(|c| c.provider == provider));
        }
    }
    if git_caps.is_empty() {
        return Ok(());
    }
    let token = get_or_mint_broker_token(state, session_id)
        .await
        .ok_or_else(|| ApiError::Internal("session broker token resolution failed".into()))?;
    env.insert("ENGRAM_FORGE_TOKEN".into(), token);
    // Owner hint: the org segment of the first git-forge capability that scopes a
    // resource (`github:contents:write@owner/repo` → `owner`). Omitted otherwise —
    // the single-installation App resolves the installation without it.
    if let Some(owner) = git_caps.iter().find_map(|c| {
        c.resource
            .as_deref()
            .and_then(|r| r.split('/').next())
            .filter(|o| !o.is_empty())
    }) {
        env.insert("ENGRAM_FORGE_OWNER".into(), owner.to_string());
    }
    // Where the in-guest helper reaches the forge endpoints. HostTcp
    // (ProcessBackend / `--mode=all`): the guest shares host networking,
    // so it hits the coord on loopback. Vsock (Firecracker): the helper
    // uses the agentd forge-request bridge instead (ADR 0023 §5), so no
    // HTTP URL is injected here.
    if let Some(ep) = loopback_endpoint(state) {
        env.insert("ENGRAM_FORGE_ENDPOINT".into(), ep);
    }
    Ok(())
}

/// ADR 0026: inject the artifact-upload env so the in-guest
/// `engram-share` helper can stream files out. Unlike
/// [`inject_forge_env`] this is **NOT git-gated** — every image gets it
/// (the skill is baked unconditionally). Reuses the same per-session
/// broker token (a distinct env name, same secret value); the upload
/// auth check (`session_auth::authorize_broker_token`) doesn't require a
/// forge to be configured.
pub(crate) async fn inject_upload_env(
    state: &SharedState,
    session_id: SessionId,
    env: &mut HashMap<String, String>,
) -> Result<(), ApiError> {
    let token = get_or_mint_broker_token(state, session_id)
        .await
        .ok_or_else(|| ApiError::Internal("session broker token resolution failed".into()))?;
    env.insert("ENGRAM_UPLOAD_TOKEN".into(), token.clone());
    env.insert("ENGRAM_CREDENTIAL_BROKER_TOKEN".into(), token);
    if let Some(ep) = loopback_endpoint(state) {
        env.insert("ENGRAM_UPLOAD_ENDPOINT".into(), ep.clone());
        env.insert("ENGRAM_CREDENTIAL_ENDPOINT".into(), ep);
    }
    Ok(())
}

/// ADR 0062: resolve the session's **selected** harness into the [`AgentSpec`]
/// the backend spawns at `start_agent` + the `dyn_0` catalog mount it execs
/// from. Returns `None` for a dev VM (the catalog isn't mounted; any resident
/// agent stays undriven). For an agent-mode session it returns
/// `Some((agent_spec, harness_mount))`, where `harness_mount` is the current
/// catalog generation bound on `dyn_0` (the SAME sha for every session at a
/// given catalog version — selection lives in `argv`, not the drive content).
///
/// `argv[0] = /opt/engram/dyn/0/<name>/<exec>` (the selected harness's launch
/// entry within the shared catalog squashfs), with backend-specific dial flags:
/// - `HostTcp` (Process): `--connect <host:port>` against the coord-owned
///   harness listener.
/// - `Vsock` (FC/VZ): `--vsock-host <port>` for AF_VSOCK loopback into the host.
///
/// The harness's descriptor `args` ride after the standard flags.
/// Resolve a harness name to its parsed descriptor: built-in (embedded
/// harness.toml) first, then the `harness_catalog` row. Built-ins win, so a
/// custom row can never shadow one. Shared by `resolve_harness` (the full
/// launch resolution) and the ADR 0107 `harness_mode` validation in
/// `send_prompt_core`, so the two can never disagree on what a name means.
pub(crate) async fn resolve_descriptor(
    state: &SharedState,
    name: &str,
) -> Result<engram_core::types::harness::HarnessDescriptor, ApiError> {
    if let Some(builtin) = crate::builtin_harness::builtin(name) {
        return builtin
            .descriptor()
            .map_err(|e| ApiError::Internal(format!("built-in harness `{name}` descriptor: {e}")));
    }
    if let Some(row) = state
        .services
        .meta
        .get_harness_by_name(name)
        .await
        .map_err(|e| ApiError::Internal(format!("harness catalog lookup for `{name}`: {e}")))?
    {
        return row.descriptor().map_err(|e| {
            ApiError::Internal(format!(
                "stored harness.toml for `{name}` failed to parse: {e}"
            ))
        });
    }
    Err(ApiError::BadRequest(format!(
        "harness `{name}` is not a built-in and is not registered in the catalog"
    )))
}

/// ADR 0107: is `requested` a mode this harness declares?
///
/// Both entry points share it: `send_prompt_core` (every prompt) and
/// `resolve_harness` (the create path, BEFORE the session row is committed —
/// the create enqueues its first prompt best-effort so an infra failure never
/// fails the create, which means a validation error raised there would be
/// swallowed and the prompt lost behind a 200).
pub(crate) fn validate_harness_mode(
    descriptor: &engram_core::types::harness::HarnessDescriptor,
    harness: &str,
    requested: Option<&str>,
) -> Result<(), ApiError> {
    let Some(mode) = requested.filter(|m| !m.is_empty()) else {
        return Ok(());
    };
    if descriptor.mode(mode).is_none() {
        return Err(ApiError::BadRequest(format!(
            "harness `{harness}` does not declare mode `{mode}`"
        )));
    }
    Ok(())
}

pub(crate) async fn resolve_harness(
    state: &SharedState,
    selected_harness: Option<&str>,
    session_mode: SessionMode,
    session_id: SessionId,
    session_env: HashMap<String, String>,
    workdir: Option<String>,
    // ADR 0107: the create-time mode directive, validated HERE — before the
    // session row is committed. `send_prompt_core` validates it too, but the
    // create path enqueues the first prompt best-effort (an infra failure must
    // not fail the create), so a validation error there would be swallowed and
    // the user's first prompt would vanish with a 200. Resume passes None: its
    // mode was validated when the prompt that carried it was accepted.
    harness_mode: Option<&str>,
) -> Result<Option<ResolvedHarness>, ApiError> {
    if session_mode.is_dev_vm() {
        return Ok(None);
    }
    let Some(name) = selected_harness else {
        return Err(ApiError::BadRequest(
            "an agent-mode session requires a harness selection (none provided)".into(),
        ));
    };

    let (descriptor, _exec, mount) = resolve_harness_mount(state, name).await?;
    let launch = engram_core::types::managed_bridge::ManagedHarnessLaunch {
        descriptor,
        workdir,
    };
    Ok(Some(resolve_pinned_harness(
        state,
        launch,
        mount,
        session_id,
        session_env,
        harness_mode,
    )?))
}

pub(crate) fn resolve_pinned_harness(
    state: &SharedState,
    launch: engram_core::types::managed_bridge::ManagedHarnessLaunch,
    mount: engram_core::types::sandbox::AuxRoDrive,
    session_id: SessionId,
    session_env: HashMap<String, String>,
    harness_mode: Option<&str>,
) -> Result<ResolvedHarness, ApiError> {
    let descriptor = &launch.descriptor;
    validate_harness_mode(descriptor, &descriptor.name, harness_mode)?;
    let exec = format!("{}/{}", mount.guest_mount.display(), descriptor.exec_path());
    let workdir = launch.workdir.clone();

    // Harness-only extras, layered on top of `session_env` for the harness
    // child. `session_env` already carries ENGRAM_SESSION_ID + the image env +
    // secrets, so they aren't repeated here; the forge broker token is added by
    // the caller (per-spawn, kept out of the cached env).
    //
    // ADR 0073 (completion): the create-time initial prompt is NOT stamped into
    // the spawn env — it rides the durable outbox exactly like every follow-up
    // (enqueued in `create_session_core` right after the session row commits;
    // the delivery driver forwards it once the harness attaches). #542 stamped
    // an `ENGRAM_INITIAL_PROMPT` here that no in-guest consumer ever read, so
    // create-time prompts were silently dropped — that env var is retired.
    let mut env: HashMap<String, String> = HashMap::new();
    // The manifest `workdir` reaches agentd as a reserved env entry so the
    // harness child starts there instead of `/`. See `HARNESS_CWD_ENV` for why
    // this isn't a wire-struct field.
    if let Some(cwd) = workdir {
        env.insert(engram_harness_proto::HARNESS_CWD_ENV.to_string(), cwd);
    }

    let mut argv = match state.services.host.harness_dial() {
        engram_core::traits::HarnessDial::HostTcp => {
            let addr = match *state.harness_listen_addr.lock() {
                Some(addr) => addr,
                None => {
                    return Err(ApiError::Internal(
                        "harness listener not bound (HostTcp backend)".into(),
                    ));
                }
            };
            env.insert("ENGRAM_HARNESS_ADDR".into(), addr.to_string());
            vec![
                exec,
                "--connect".into(),
                addr.to_string(),
                "--session-id".into(),
                session_id.to_string(),
            ]
        }
        engram_core::traits::HarnessDial::Vsock => {
            let port = engram_harness_proto::HARNESS_VSOCK_PORT;
            vec![
                exec,
                "--vsock-host".into(),
                port.to_string(),
                "--session-id".into(),
                session_id.to_string(),
            ]
        }
    };
    // Harness descriptor `args` ride after the standard dial flags so they can
    // specialise the adapter without overriding the SDK contract.
    argv.extend(descriptor.args.iter().cloned());

    let agent = engram_core::types::sandbox::AgentSpec {
        // ADR 0073: stamped with the real minted epoch in session_boot
        // (the mint happens once the sessions row exists); 0 = unstamped.
        binding_epoch: 0,
        argv,
        env,
        session_env,
        host_ca_pem: None,
    };
    Ok(ResolvedHarness {
        agent,
        mount,
        egress: descriptor.egress.clone(),
        launch,
    })
}

/// ADR 0116 B2: `resolve_harness`'s output, with NAMED fields so each
/// boot flavor consumes exactly what it needs by name — positional
/// tuple-dropping (`let (agent, _mount, _egress) = …`) is how the
/// cold-boot harness wedge survived review, and it is retired.
pub(crate) struct ResolvedHarness {
    pub launch: engram_core::types::managed_bridge::ManagedHarnessLaunch,
    /// The spec the backend execs (argv points into `dyn_0`).
    pub agent: engram_core::types::sandbox::AgentSpec,
    /// The `dyn_0` catalog mount. Consumed by the CREATE flavor's slot
    /// plan (and, via `resolve_harness_mount`, the cold-boot flavor).
    /// A snapshot RESUME structurally has no use for it: the eviction
    /// snapshot's `aux_bundles` pins re-anchor the slot host-side, and
    /// the restore staging hard-checks them (fc restore: "resumes never
    /// swap").
    pub mount: engram_core::types::sandbox::AuxRoDrive,
    /// The harness's declared egress. Merged into the session policy at
    /// CREATE (ADR 0063 addendum) and persisted; a resume re-reads the
    /// merged policy rather than re-merging.
    pub egress: engram_core::types::harness::HarnessEgress,
}

/// Resolve a harness name to its `dyn_0` mount + the in-guest exec path the
/// agent argv points at, against the fleet stamp ∪ the harness catalog
/// (built-ins win, so a custom row can never shadow one). Shared by the
/// create path ([`resolve_harness`], which also builds the `AgentSpec`) and
/// the cold-boot materializer (ADR 0116, `crate::boot_materializer`), so
/// the two can never disagree about what rides slot 0.
pub(crate) async fn resolve_harness_mount(
    state: &SharedState,
    name: &str,
) -> Result<
    (
        engram_core::types::harness::HarnessDescriptor,
        String,
        engram_core::types::sandbox::AuxRoDrive,
    ),
    ApiError,
> {
    use engram_core::types::sandbox::AuxRoDrive;

    let descriptor = resolve_descriptor(state, name).await?;
    let harness_sha = if let Some(builtin) = crate::builtin_harness::builtin(name) {
        fleet_bundle_catalog(state)
            .await?
            .get(builtin.stamp_key)
            .cloned()
            .ok_or_else(|| {
                ApiError::BadRequest(format!(
                    "built-in harness `{name}` squashfs (`{}`) is not staged on any host yet",
                    builtin.stamp_key
                ))
            })?
    } else if let Some(row) = state
        .services
        .meta
        .get_harness_by_name(name)
        .await
        .map_err(|e| ApiError::Internal(format!("harness catalog lookup for `{name}`: {e}")))?
    {
        row.squashfs_sha256
    } else {
        return Err(ApiError::BadRequest(format!(
            "harness `{name}` is not a built-in and is not registered in the catalog"
        )));
    };

    // The harness's launch entry within its own squashfs on dyn_0.
    let exec = format!(
        "{}/{}",
        AuxRoDrive::slot_guest_mount(AuxRoDrive::HARNESS_SLOT_INDEX).display(),
        descriptor.exec_path(),
    );
    let mount = AuxRoDrive {
        drive_id: AuxRoDrive::slot_drive_id(AuxRoDrive::HARNESS_SLOT_INDEX),
        guest_mount: AuxRoDrive::slot_guest_mount(AuxRoDrive::HARNESS_SLOT_INDEX),
        fs_type: "squashfs".into(),
        sha256: Some(harness_sha),
    };
    Ok((descriptor, exec, mount))
}

#[cfg(test)]
mod tests {
    use super::*;
    use engram_core::SandboxId;

    fn seed_boot_image(meta: &engram_sim::SimMetadataStore, session: &Session) {
        let id = engram_core::SnapshotId::from(uuid::Uuid::from_u128(72));
        let now = session.created_at;
        meta.with_db_mut(|db| {
            db.enabled_images.insert(
                session.image.clone(),
                (
                    engram_core::types::EnabledImage {
                        id: uuid::Uuid::from_u128(73),
                        image_uri: session.image.clone(),
                        image_config: Default::default(),
                        oci_defaults: Default::default(),
                        manifest_digest: "sha256:test".into(),
                        disk_manifest: None,
                        base_snapshot_id: Some(id),
                        base_snapshot_disk_manifest: None,
                        base_snapshot_memory_manifest: None,
                        last_refreshed_at: now,
                        created_at: now,
                        updated_at: None,
                        soft_deleted_at: None,
                    },
                    None,
                ),
            );
            db.snapshots.insert(
                id,
                engram_core::types::SnapshotRecord {
                    id,
                    session_id: None,
                    host_id: None,
                    image_version: "test".into(),
                    size_bytes: 0,
                    created_at: now,
                    last_accessed_at: now,
                    swap_manifest: None,
                    disk_manifest: None,
                    memory_manifest: None,
                    recoverable: true,
                    aux_bundles: Vec::new(),
                    events_cursor: None,
                    fc_snapshot_version: None,
                },
            );
        });
    }

    #[tokio::test(start_paused = true)]
    async fn queued_boot_propagates_secret_lookup_failure() {
        let (state, meta, session, _dir) = crate::session_boot::credential_tests::fixture();
        meta.set_outage(true);
        let expected = load_session_secrets(&state, session.id)
            .await
            .unwrap_err()
            .to_string();
        let error = prepare_from_row(&state, &session)
            .await
            .err()
            .expect("must reject failed secret read");
        assert_eq!(
            error.to_string(),
            expected,
            "do not proceed to image lookup after a failed secret read"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn queued_boot_rejects_unreadable_sealed_secrets() {
        let (state, meta, session, _dir) = crate::session_boot::credential_tests::fixture();
        let cipher = engram_crypto::CredCipher::new(state.services.kek.as_ref());
        // A valid envelope containing the wrong JSON shape exercises decoding;
        // corrupting its ciphertext exercises authentication/decryption.
        let sealed = cipher.seal(b"[]").await.unwrap();
        let mut row = engram_core::types::SessionSecrets {
            session_id: session.id,
            wrapped_dek: sealed.wrapped_dek,
            nonce: sealed.nonce.to_vec(),
            ciphertext: sealed.ciphertext,
            key_id: sealed.key_id,
            created_at: session.created_at,
        };
        for failure in [
            "deserialize session secrets",
            "open session secrets",
            "nonce wrong length",
        ] {
            meta.with_db_mut(|db| {
                db.session_secrets.insert(session.id, row.clone());
            });
            let error = prepare_from_row(&state, &session)
                .await
                .err()
                .expect("must reject unreadable secrets");
            assert!(error.to_string().contains(failure), "{error}");
            row.ciphertext[0] ^= 1;
            if failure == "open session secrets" {
                row.nonce.clear();
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn queued_boot_rejects_malformed_policy_and_preserves_absence() {
        let (state, meta, session, _dir) = crate::session_boot::credential_tests::fixture();
        seed_boot_image(&meta, &session);
        meta.with_db_mut(|db| {
            db.session_integration_policy.insert(session.id, "{".into());
        });
        let error = prepare_from_row(&state, &session)
            .await
            .err()
            .expect("must reject malformed policy");
        assert!(error.to_string().contains("session policy:"), "{error}");
        meta.with_db_mut(|db| {
            db.session_integration_policy.remove(&session.id);
        });
        let prepared = prepare_from_row(&state, &session)
            .await
            .expect("absent secrets and policy are valid");
        assert!(prepared.inputs.integration_policy.is_none());
        assert!(prepared.inputs.deferred_session_secrets.is_none());

        let overrides = HashMap::from([("API_TOKEN".into(), "session-token".into())]);
        let sealed = seal_session_secrets(&state, session.id, &overrides)
            .await
            .unwrap();
        meta.with_db_mut(|db| {
            db.session_secrets.insert(session.id, sealed);
            db.session_integration_policy
                .insert(session.id, "{}".into());
        });
        let prepared = prepare_from_row(&state, &session)
            .await
            .expect("valid credentials and policy still prepare");
        assert_eq!(
            prepared.inputs.session_env.get("API_TOKEN"),
            overrides.get("API_TOKEN")
        );
        assert_eq!(prepared.inputs.deferred_session_secrets, Some(overrides));
        assert!(prepared.inputs.integration_policy.is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn persisted_policy_lookup_failure_is_not_absence() {
        let (state, meta, session, _dir) = crate::session_boot::credential_tests::fixture();
        assert!(load_session_policy(&state, session.id)
            .await
            .unwrap()
            .is_none());
        meta.set_outage(true);
        assert!(load_session_policy(&state, session.id).await.is_err());
    }

    struct ExplicitRefStore;

    #[async_trait::async_trait]
    impl engram_core::traits::SecretStore for ExplicitRefStore {
        async fn get(
            &self,
            _ctx: &SecretContext<'_>,
            name: &str,
            schema: &engram_core::types::SecretSchema,
        ) -> Result<Option<String>, engram_core::SecretError> {
            assert_eq!(name, "gcp-sm://projects/p/secrets/cache/versions/latest");
            assert_eq!(schema.r#ref.as_deref(), Some(name));
            assert!(!schema.required);
            Ok(Some("resolved-value".into()))
        }
    }

    #[tokio::test]
    async fn profile_secret_resolution_passes_explicit_ref_to_backend() {
        let ctx = SecretContext {
            repo: "cortexapps/engrams",
            image_tag: "dogfood",
        };
        let value = resolve_explicit_secret_ref(
            &ExplicitRefStore,
            &ctx,
            "gcp-sm://projects/p/secrets/cache/versions/latest",
            false,
        )
        .await
        .unwrap();
        assert_eq!(value.as_deref(), Some("resolved-value"));
    }

    struct PanicStore;

    #[async_trait::async_trait]
    impl engram_core::traits::SecretStore for PanicStore {
        async fn get(
            &self,
            _ctx: &SecretContext<'_>,
            name: &str,
            _schema: &engram_core::types::SecretSchema,
        ) -> Result<Option<String>, engram_core::SecretError> {
            panic!("an empty ref must never reach the secret store (got {name:?})");
        }
    }

    /// An empty `secret_ref` sent to the GCP backend becomes
    /// `projects/<p>/secrets//versions/latest` and 400s on every call —
    /// a persistent config defect that reads as a transient failure.
    /// An empty ref is "not configured": it
    /// resolves to `None` with ZERO store calls.
    #[tokio::test]
    async fn empty_secret_ref_is_not_configured_never_a_store_call() {
        let ctx = SecretContext {
            repo: "cortexapps/engrams",
            image_tag: "dogfood",
        };
        for empty in ["", "   ", "\t"] {
            let value = resolve_explicit_secret_ref(&PanicStore, &ctx, empty, false)
                .await
                .unwrap();
            assert_eq!(value, None);
        }
    }

    /// ADR 0055: memory is purely the image's `suggested_memory_mib` (or the
    /// default) — the base snapshot is sized once per image and skills bind via
    /// `patch_drive` without resizing it. Capture and restore both call this so
    /// FC's "restore mem_size must equal snapshot mem_size" holds.
    #[test]
    fn resolved_memory_mib_is_suggested_or_default() {
        let mk = |mem: Option<u32>| {
            let mut m = ImageConfig {
                name: "x".into(),
                ..Default::default()
            };
            m.resources.suggested_memory_mib = mem;
            m
        };
        // Unset → default.
        assert_eq!(
            mk(None).resolved_memory_mib(),
            engram_core::types::image::DEFAULT_MEMORY_MIB
        );
        // Set → honored verbatim, both below and above the default.
        assert_eq!(mk(Some(256)).resolved_memory_mib(), 256);
        assert_eq!(mk(Some(8192)).resolved_memory_mib(), 8192);
    }

    /// The app committer stamp: applied only when configured, both keys as a
    /// pair, and `or_insert` semantics so an explicit env value (image
    /// manifest / caller override) beats the deployment default.
    #[test]
    fn stamp_committer_env_pairs_and_defers_to_explicit_values() {
        let mut cfg = crate::config::CoordinatorConfig::default();
        let mut env = HashMap::new();

        // Unconfigured → untouched.
        stamp_committer_env(&cfg, &mut env);
        assert!(env.is_empty());

        // Configured → both keys stamped as a pair.
        cfg.git_committer_email = Some("1+engrams[bot]@users.noreply.github.com".into());
        stamp_committer_env(&cfg, &mut env);
        assert_eq!(
            env.get("GIT_COMMITTER_EMAIL").map(String::as_str),
            Some("1+engrams[bot]@users.noreply.github.com")
        );
        assert_eq!(
            env.get("GIT_COMMITTER_NAME").map(String::as_str),
            Some("engrams")
        );

        // An explicit value survives the stamp (or_insert).
        let mut env = HashMap::from([("GIT_COMMITTER_EMAIL".to_string(), "own@x".to_string())]);
        stamp_committer_env(&cfg, &mut env);
        assert_eq!(
            env.get("GIT_COMMITTER_EMAIL").map(String::as_str),
            Some("own@x")
        );
        assert_eq!(
            env.get("GIT_COMMITTER_NAME").map(String::as_str),
            Some("engrams")
        );
    }

    /// ADR 0057: broker substitution authenticates only because the placeholder
    /// `install_policy_secret` writes into the guest env is the SAME string it
    /// puts on the egress entry the proxy substitutes against. Built once in one
    /// function now (no longer split across modules), but locked here regardless.
    /// The proxy half (placeholder → real_value on an allowed host) is covered by
    /// `engram-egress-proxy/tests/intercept_e2e.rs`.
    #[test]
    fn broker_policy_secret_env_placeholder_matches_egress_entry() {
        use engram_core::types::{image::SecretMode, IntegrationSecret};
        let session = SessionId::new();

        // Broker: env carries a placeholder (never the real value); the egress
        // entry carries the SAME placeholder + the real value + allow_hosts.
        let broker = IntegrationSecret {
            secret_ref: "openai-key".into(),
            env_var: "OPENAI_API_KEY".into(),
            mode: SecretMode::Broker,
            allow_hosts: vec!["api.openai.com".into()],
            allow_host_patterns: vec![],
        };
        let mut env = HashMap::new();
        let mut entries = Vec::new();
        install_policy_secret(
            &mut env,
            &mut entries,
            &broker,
            "sk-real-value".into(),
            session,
        );
        let env_ph = env.get("OPENAI_API_KEY").expect("placeholder injected");
        assert_ne!(
            env_ph, "sk-real-value",
            "broker must not leak the real value into env"
        );
        assert!(env_ph.starts_with("engram_ph_"));
        assert_eq!(entries.len(), 1);
        assert_eq!(
            &entries[0].placeholder, env_ph,
            "the proxy's substitution target must equal the env placeholder"
        );
        assert_eq!(entries[0].real_value, "sk-real-value");
        assert_eq!(entries[0].allow_hosts, vec!["api.openai.com".to_string()]);

        // Literal: env carries the real value; no egress entry (the guest holds it).
        let literal = IntegrationSecret {
            secret_ref: "db-url".into(),
            env_var: "DATABASE_URL".into(),
            mode: SecretMode::Literal,
            allow_hosts: vec![],
            allow_host_patterns: vec![],
        };
        let mut env_lit = HashMap::new();
        let mut entries_lit = Vec::new();
        install_policy_secret(
            &mut env_lit,
            &mut entries_lit,
            &literal,
            "postgres://x".into(),
            session,
        );
        assert_eq!(env_lit.get("DATABASE_URL").unwrap(), "postgres://x");
        assert!(
            entries_lit.is_empty(),
            "literal secrets produce no egress entry"
        );
    }

    /// ADR 0055: the pure half of skill resolution assigns each selected name a
    /// reserved slot (dyn_0..) carrying its staged sha, caps at RESERVED_SLOTS,
    /// and rejects unknown names. The host-list → catalog half is exercised by
    /// the e2e stack; this covers the slot-assignment + validation logic.
    #[test]
    fn assign_skill_slots_maps_caps_and_rejects() {
        use engram_core::types::sandbox::AuxRoDrive;
        let catalog: std::collections::HashMap<&str, &str> =
            [("skills", "sha_a"), ("browser", "sha_b")]
                .into_iter()
                .collect();

        // Empty selection → empty mounts.
        assert!(assign_skill_slots(&catalog, &[]).unwrap().is_empty());

        // ADR 0062/0080: slot 0 is the harness, slot 1 is agentd, slot 2 is
        // guest-tools, so skills start at dyn_3. Two skills → two drives at
        // dyn_3 / dyn_4 with the catalog shas, in request order.
        let mounts = assign_skill_slots(&catalog, &["skills".into(), "browser".into()]).unwrap();
        assert_eq!(mounts.len(), 2);
        assert_eq!(
            mounts[0].drive_id,
            AuxRoDrive::slot_drive_id(AuxRoDrive::FIRST_SKILL_SLOT_INDEX)
        );
        assert_eq!(
            mounts[0].guest_mount,
            AuxRoDrive::slot_guest_mount(AuxRoDrive::FIRST_SKILL_SLOT_INDEX)
        );
        assert_eq!(mounts[0].fs_type, "squashfs");
        assert_eq!(mounts[0].sha256.as_deref(), Some("sha_a"));
        assert_eq!(
            mounts[1].drive_id,
            AuxRoDrive::slot_drive_id(AuxRoDrive::FIRST_SKILL_SLOT_INDEX + 1)
        );
        assert_eq!(mounts[1].sha256.as_deref(), Some("sha_b"));

        // Unknown skill → 400.
        let err = assign_skill_slots(&catalog, &["nope".into()]).unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "got {err:?}");

        // Over the skill-slot cap (RESERVED_SLOTS - 3: harness slot 0,
        // agentd slot 1, guest-tools slot 2) → 400, even if every name is
        // known.
        let too_many: Vec<String> = (0..AuxRoDrive::MAX_SKILL_SLOTS + 1)
            .map(|_| "skills".to_string())
            .collect();
        let err = assign_skill_slots(&catalog, &too_many).unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "got {err:?}");
    }

    /// ADR 0016 §A.1.7 / ADR 0057 regression guard. The pure assembly path must
    /// stamp the real `guest_ip` (was UNSPECIFIED pre-fix), carry the policy's
    /// `network.allow_*` lists, and pass the precomputed broker egress entries
    /// (placeholder + real value + per-secret allow lists) straight through.
    #[test]
    fn assemble_resume_egress_policy_uses_real_guest_ip_and_allow_lists() {
        use engram_core::types::egress::EgressSecretEntry;
        use engram_core::types::image::{NetworkDefault, NetworkPolicy};
        let session_id = SessionId::new();
        let sandbox_id = SandboxId::new();
        let guest_ip: std::net::Ipv4Addr = "10.200.0.7".parse().unwrap();

        let network = NetworkPolicy {
            default: NetworkDefault::Deny,
            allow_hosts: vec!["registry.npmjs.org".into()],
            allow_host_patterns: vec!["*.openai.com".into()],
        };
        let egress_secrets = vec![EgressSecretEntry {
            placeholder: "engram_ph_test_abcd1234".into(),
            real_value: "sk-real-secret-do-not-leak".into(),
            allow_hosts: vec!["api.anthropic.com".into()],
            allow_host_patterns: vec!["*.anthropic.com".into()],
        }];

        let policy = assemble_resume_egress_policy(
            session_id,
            sandbox_id,
            guest_ip,
            egress_secrets,
            &network,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        );

        // Real IP, not UNSPECIFIED.
        assert_eq!(policy.guest_ip, guest_ip);
        assert_ne!(policy.guest_ip, std::net::Ipv4Addr::UNSPECIFIED);
        assert_eq!(policy.session_id, session_id);
        assert_eq!(policy.sandbox_id, sandbox_id);
        // Network allow lists come from the policy, not the manifest.
        assert_eq!(policy.network_allow_hosts, vec!["registry.npmjs.org"]);
        assert_eq!(policy.network_allow_host_patterns, vec!["*.openai.com"]);
        // The broker entry passes through verbatim.
        assert_eq!(policy.secrets.len(), 1);
        let entry = &policy.secrets[0];
        assert_eq!(entry.placeholder, "engram_ph_test_abcd1234");
        assert_eq!(entry.real_value, "sk-real-secret-do-not-leak");
        assert_eq!(entry.allow_hosts, vec!["api.anthropic.com"]);
        assert_eq!(entry.allow_host_patterns, vec!["*.anthropic.com"]);
    }

    /// ADR 0057: a session with no policy (e.g. a direct/CLI create) resumes to
    /// a deny-all network with no secrets — the secure default, no manifest.
    #[test]
    fn assemble_resume_egress_policy_empty_policy_is_deny_all() {
        use engram_core::types::image::NetworkPolicy;
        let session_id = SessionId::new();
        let sandbox_id = SandboxId::new();
        let guest_ip: std::net::Ipv4Addr = "10.200.0.8".parse().unwrap();
        let policy = assemble_resume_egress_policy(
            session_id,
            sandbox_id,
            guest_ip,
            Vec::new(),
            &NetworkPolicy::default(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(policy.guest_ip, guest_ip);
        assert!(policy.network_allow_hosts.is_empty());
        assert!(policy.network_allow_host_patterns.is_empty());
        assert!(policy.secrets.is_empty());
    }

    /// ADR 0107 (PR #927 review): the create path enqueues its first prompt
    /// best-effort — an infra failure must not fail the create. That means a
    /// mode-validation error raised from inside the enqueue would be swallowed
    /// and the user's first prompt would vanish behind a 200, so create
    /// validates the mode itself, before the session row is committed. Both
    /// entry points call this one function.
    #[test]
    fn harness_mode_is_validated_against_the_declared_modes() {
        let descriptor = engram_core::types::harness::HarnessDescriptor {
            name: "claude".into(),
            modes: vec![
                engram_core::types::harness::HarnessMode {
                    id: "default".into(),
                    label: None,
                    default: true,
                },
                engram_core::types::harness::HarnessMode {
                    id: "plan".into(),
                    label: Some("Plan".into()),
                    default: false,
                },
            ],
            ..Default::default()
        };
        assert!(validate_harness_mode(&descriptor, "claude", Some("plan")).is_ok());
        // Absent / empty = "no directive", not an invalid one.
        assert!(validate_harness_mode(&descriptor, "claude", None).is_ok());
        assert!(validate_harness_mode(&descriptor, "claude", Some("")).is_ok());
        let err = validate_harness_mode(&descriptor, "claude", Some("paln"))
            .expect_err("a typo'd mode is a caller error, not a silent default");
        assert!(
            matches!(err, ApiError::BadRequest(ref m) if m.contains("paln")),
            "the rejection names the mode: {err:?}"
        );
        // A harness that declares NO modes rejects every directive.
        let bare = engram_core::types::harness::HarnessDescriptor {
            name: "custom".into(),
            ..Default::default()
        };
        assert!(validate_harness_mode(&bare, "custom", Some("plan")).is_err());
    }
}
