use std::collections::HashMap;

use engram_core::traits::{SessionCreateWriteSet, SessionFence};
use engram_core::types::session::{split_image_ref, ImageRef, SessionMode};
use engram_core::types::BindingDisposition;
use engram_core::types::{Session, SessionSpec, SessionState};
use engram_core::SessionId;
use serde::{Deserialize, Serialize};
use tracing::Instrument;

use crate::boot_bundle::BootBundle;
use crate::error::ApiError;
use crate::placement::{RankedCandidates, ScheduleContext};
use crate::session_boot::BootPlan;
use crate::state::{SessionEvent, SharedState};

use crate::{
    session_secrets::seal_session_secrets,
    workload::prepare::{prepare_boot, Preparation},
};
#[derive(Deserialize)]
pub struct CreateSessionRequest {
    /// Only the pinned session-policy service can supply these authorities.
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
    /// Agent sessions launch the selected harness. Plain sessions only initialize the guest.
    #[serde(default)]
    pub mode: SessionMode,
    /// The initial prompt is valid only for an agent session.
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
    /// mounts at `prepare_boot` against the fleet's staged bundles. Empty for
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
    /// strings, parsed + validated at `prepare_boot` and bound to the session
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
    /// session — resolved at `prepare_boot` to the `dyn_0` catalog mount + the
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
    crate::admission::validate_create(&req, !identity_env.is_empty())?;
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
    let result = boot_prepared(state, prepared, start).await;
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

struct PreparedSession<'a> {
    placement: ScheduleContext<'a>,
    candidates: RankedCandidates,
    persistence: SessionCreateWriteSet,
    boot: BootPlan,
    #[cfg(feature = "harness")]
    prompt: Option<InitialPrompt>,
}

#[cfg(feature = "harness")]
struct InitialPrompt {
    text: String,
    mode: Option<String>,
}

/// Commit the full write set with the reservation before any host RPC.
async fn boot_prepared(
    state: &SharedState,
    prepared: PreparedSession<'_>,
    create_start: std::time::Duration,
) -> Result<CreateSessionResponse, ApiError> {
    let PreparedSession {
        placement,
        candidates,
        persistence,
        boot,
        #[cfg(feature = "harness")]
        prompt,
    } = prepared;
    let session_id = boot.session_id;
    let image_tag = placement.image_version.to_owned();
    let memory_mib = persistence.mem_budget_mib;
    let cpu_budget_vcpus = persistence.cpu_budget_vcpus;
    let managed = persistence.managed_creation.is_some();
    let disposition = state
        .services
        .meta
        .reserve_and_persist_create(persistence, &candidates.hosts, candidates.affinity_len)
        .await
        .map_err(|e| ApiError::Internal(format!("reserve_and_persist_create: {e}")))?;

    // A managed reservation and its prompt stay held until the dedicated
    // boot driver claims this session and verifies its physical authority.
    if managed {
        return Ok(CreateSessionResponse {
            session_id,
            status: SessionState::Queued.as_str(),
            image_version: image_tag,
            kind: "queued",
        });
    }

    // Accept the prompt before either boot path. The outbox owns retries.
    #[cfg(feature = "harness")]
    if let Some(InitialPrompt { text, mode }) = prompt {
        if let Err(e) = crate::api::prompt::send_prompt_core(
            state,
            session_id,
            format!("create:{session_id}"),
            text,
            mode,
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
                &placement,
                "create",
                &candidates.hosts,
                memory_mib,
                cpu_budget_vcpus,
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
            // at epoch zero. Queued create uses the create_boot verb's epoch.
            match crate::session_boot::boot_on_reserved_host(
                &st,
                boot,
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
/// (a create may only target a LIVE enabled image). Shares [`prepare_boot`]
/// with the queue scanner's [`prepare_from_row`] so the two paths can't drift.
async fn prepare_from_grpc<'a>(
    state: &SharedState,
    identity_env: HashMap<String, String>,
    req: &'a CreateSessionRequest,
) -> Result<PreparedSession<'a>, ApiError> {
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
    let session_id = req
        .requested_session_id
        .unwrap_or_else(|| SessionId::from(state.services.entropy.uuid()));
    if req.mode.is_dev_vm() && req.prompt.as_deref().is_some_and(|text| !text.is_empty()) {
        return Err(ApiError::BadRequest(
            "`prompt` requires `mode = agent` — a dev-VM session has no agent to receive it".into(),
        ));
    }
    let capabilities = req
        .capabilities
        .iter()
        .map(|s| engram_core::types::Capability::parse(s))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| ApiError::BadRequest(format!("invalid capability: {e}")))?;

    let (boot, launch) = prepare_boot(
        state,
        Preparation {
            session_id,
            image: &req.image,
            bundle: &bundle,
            mode: req.mode,
            overrides: secrets.as_ref(),
            identity_env: Some(&identity_env),
            skills: &req.selected_skills,
            harness: req.selected_harness.as_deref(),
            harness_mode: req.harness_mode.as_deref(),
            apps: req.apps.clone(),
            policy: req.integration_policy.clone(),
        },
    )
    .await?;

    // Rank against a fresh heartbeat view. An unstaged image queues like a capacity miss.
    let placement = placement_for_create(&req.image, &bundle);
    let candidates = crate::placement::candidates_for(
        state.services.meta.as_ref(),
        &placement,
        state.services.clock.now_utc(),
    )
    .await
    .map_err(engram_core::SandboxError::from)?;
    if candidates.hosts.is_empty() {
        crate::placement::log_empty_candidates(
            state.services.meta.as_ref(),
            &placement,
            "create",
            state.services.clock.now_utc(),
        )
        .await;
    }

    // Identity overrides win on replay, just as they do at the first bind.
    let mut overrides = secrets.unwrap_or_default();
    overrides.extend(identity_env);
    // Managed retries must use the original image environment and identity.
    let sealed_secrets = if req.managed_creation.is_some() {
        Some(seal_session_secrets(state, session_id, &boot.workload.guest.env).await?)
    } else if overrides.is_empty() {
        None
    } else {
        Some(seal_session_secrets(state, session_id, &overrides).await?)
    };
    let sealed_credential_values = match credential_values {
        Some(values) => Some(crate::session_credentials::seal(state, session_id, &values).await?),
        None => None,
    };
    let managed_boot_selection = if req.managed_creation.is_some() {
        use engram_core::types::{managed_bridge::ManagedBootSelection, sandbox::AuxRoDrive};
        let (base_manifest, launch) = bundle
            .base_snapshot
            .disk_manifest
            .zip(launch)
            .ok_or_else(|| ApiError::Unavailable("approved cold boot inputs unavailable".into()))?;
        let mut mounts = boot.workload.mounts.clone();
        mounts.sort_by_key(|d| {
            (0..AuxRoDrive::RESERVED_SLOTS)
                .position(|i| d.drive_id == AuxRoDrive::slot_drive_id(i))
                .unwrap_or(usize::MAX)
        });
        let selection = ManagedBootSelection {
            launch,
            image: req.image.clone(),
            image_digest: bundle.enabled.manifest_digest.clone(),
            base_manifest,
            aux_ro_drives: mounts,
            vcpus: bundle.cpu_budget_vcpus,
            memory_mib: bundle.memory_mib,
            disk_gib: bundle
                .config
                .resources
                .suggested_disk_gib
                .unwrap_or(crate::boot_materializer::DEFAULT_DISK_GIB),
        };
        selection.validate()?;
        Some(selection)
    } else {
        None
    };
    #[cfg(feature = "harness")]
    let managed_initial_prompt = if req.managed_creation.is_some() {
        crate::api::prompt::managed_initial_prompt(
            state,
            session_id,
            req.prompt.clone(),
            req.harness_mode.clone(),
        )?
    } else {
        None
    };
    #[cfg(not(feature = "harness"))]
    let managed_initial_prompt = None;
    let persistence = SessionCreateWriteSet {
        managed_boot_selection,
        managed_initial_prompt,
        managed_creation: req.managed_creation.clone(),
        mcp_policy: req.mcp_creation.clone(),
        session_id,
        spec: SessionSpec {
            image: req.image.clone(),
            mode: req.mode,
        },
        mem_budget_mib: i64::from(bundle.memory_mib),
        cpu_budget_vcpus: bundle.cpu_budget_vcpus as i32,
        sealed_secrets,
        sealed_credential_values,
        capabilities,
        integration_policy_json: boot
            .egress
            .policy
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| ApiError::Internal(format!("serialize integration policy: {e}")))?,
        // Resume must reuse the published hostnames and the selected bundles.
        runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
            req.selected_skills.clone(),
            req.selected_harness.clone(),
            None,
            req.apps.clone(),
        ),
        oauth_binding: req
            .oauth_credential
            .clone()
            .map(|key| engram_core::types::oauth::SessionOAuthBinding { session_id, key }),
        labels: req.labels.clone(),
    };
    Ok(PreparedSession {
        placement,
        candidates,
        persistence,
        boot,
        #[cfg(feature = "harness")]
        prompt: req
            .prompt
            .clone()
            .filter(|text| !text.is_empty())
            .map(|text| InitialPrompt {
                text,
                mode: req.harness_mode.clone(),
            }),
    })
}

fn placement_for_create<'a>(image: &'a str, bundle: &BootBundle) -> ScheduleContext<'a> {
    let (repo, image_version) = split_image_ref(image);
    ScheduleContext {
        repo,
        image_version,
        snapshot_host: None,
        memory_mib: Some(bundle.memory_mib),
        cpu_budget_vcpus: Some(bundle.cpu_budget_vcpus),
        required_image_digest: Some(engram_protocol::heartbeat::ManifestDigest::new(
            bundle.enabled.manifest_digest.clone(),
        )),
        exclude_host: None,
        prefer_host: None,
        caps: crate::placement::CapabilityRequirements {
            needs_uffd_substrate: bundle.enabled.base_snapshot_memory_manifest.is_some(),
            needs_live_substrate: false,
            // The enabled image view has no Firecracker snapshot version.
            fc_snapshot_version: None,
        },
        prefer_bundles: &[],
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "harness")]
    use crate::workload::{agent::validate_harness_mode, mounts::assign_skill_slots};
    use crate::workload::{environment::stamp_committer_env, prepare::prepare_from_row};
    use crate::{egress::load_session_policy, session_secrets::load_session_secrets};
    use engram_core::types::image::ImageConfig;
    use engram_core::MetadataStore;

    async fn boot_fixture() -> (
        SharedState,
        std::sync::Arc<engram_sim::SimMetadataStore>,
        std::sync::Arc<engram_sim::ManualClock>,
        String,
        engram_core::SnapshotId,
    ) {
        use crate::boot_bundle::tests::{test_enabled_image, test_snapshot};
        use engram_core::types::SnapshotId;
        use std::sync::Arc;

        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock.clone());
        let base = SnapshotId::from(state.services.entropy.uuid());
        let mut image = test_enabled_image(clock.as_ref(), state.services.entropy.as_ref(), base);
        let mut snapshot = test_snapshot(clock.as_ref(), base);
        let manifest = || engram_core::types::manifest::ManifestRef {
            manifest_id: state.services.entropy.uuid(),
            version: 1,
        };
        snapshot.disk_manifest = Some(manifest());
        snapshot.memory_manifest = Some(manifest());
        image.base_snapshot_disk_manifest = snapshot.disk_manifest;
        image.base_snapshot_memory_manifest = snapshot.memory_manifest;
        let image_uri = image.image_uri.clone();
        meta.record_snapshot(snapshot).await.unwrap();
        meta.upsert_enabled_image(image).await.unwrap();
        (state, meta, clock, image_uri, base)
    }

    async fn queued_fixture() -> (
        SharedState,
        std::sync::Arc<engram_sim::SimMetadataStore>,
        Session,
    ) {
        let (state, meta, _, image_uri, _) = boot_fixture().await;
        let request = serde_json::from_value::<CreateSessionRequest>(serde_json::json!({
            "image": image_uri,
            "mode": "dev_vm"
        }))
        .unwrap();
        let prepared = prepare_from_grpc(&state, HashMap::new(), &request)
            .await
            .unwrap();
        let id = prepared.boot.session_id;
        meta.reserve_and_persist_create(prepared.persistence, &[], 0)
            .await
            .unwrap();
        let row = meta.get_session(id).await.unwrap();
        (state, meta, row)
    }

    #[tokio::test(start_paused = true)]
    async fn queued_boot_propagates_secret_lookup_failure() {
        let (state, meta, session) = queued_fixture().await;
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
        let (state, meta, session) = queued_fixture().await;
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
        let (state, meta, session) = queued_fixture().await;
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
        assert!(prepared.egress.policy.is_none());
        assert!(!prepared.workload.guest.env.contains_key("API_TOKEN"));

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
            prepared.workload.guest.env.get("API_TOKEN"),
            overrides.get("API_TOKEN")
        );
        assert_eq!(
            prepared.image.env.get("API_TOKEN"),
            overrides.get("API_TOKEN")
        );
        assert!(prepared.egress.policy.is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn persisted_policy_lookup_failure_is_not_absence() {
        let (state, meta, session) = queued_fixture().await;
        assert!(load_session_policy(&state, session.id)
            .await
            .unwrap()
            .is_none());
        meta.set_outage(true);
        assert!(load_session_policy(&state, session.id).await.is_err());
    }

    #[tokio::test]
    async fn queued_boot_reconstructs_guest_without_exposing_header_values() {
        let (state, meta, clock, image_uri, base) = boot_fixture().await;
        let request = serde_json::from_value::<CreateSessionRequest>(serde_json::json!({
            "image": image_uri,
            "mode": "dev_vm",
            "secrets": {"HEADER": "Bearer test-only", "COLOR": "blue"},
            "integration_policy": {
                "injects": [{
                    "hosts": ["api.example.test"],
                    "header_name": "Authorization",
                    "header_template": "{}",
                    "session_value": "HEADER"
                }],
                "network": {"allow_hosts": ["api.example.test"]}
            }
        }))
        .unwrap();
        let prepared = prepare_from_grpc(&state, HashMap::new(), &request)
            .await
            .unwrap();
        let fresh = prepared.boot;
        let id = fresh.session_id;
        assert!(prepared.candidates.hosts.is_empty());
        assert!(matches!(
            meta.reserve_and_persist_create(prepared.persistence, &[], 0)
                .await
                .unwrap(),
            engram_core::traits::CreateDisposition::Queued
        ));

        let restarted = crate::test_support::sim_state(meta.clone(), clock);
        let row = meta.get_session(id).await.unwrap();
        let queued = prepare_from_row(&restarted, &row).await.unwrap();
        assert_eq!(fresh.workload.guest.env, queued.workload.guest.env);
        assert_eq!(fresh.image.env, queued.image.env);
        assert_eq!(fresh.egress.policy, queued.egress.policy);
        for plan in [fresh, queued] {
            assert_eq!(plan.image.snapshot.id, base);
            assert_eq!(plan.image.env["COLOR"], "blue");
            assert!(!plan.image.env.contains_key("HEADER"));
            let frame = plan.workload.guest.into_bind_frame(1);
            assert_eq!(frame.session_env["ENGRAM_SESSION_ID"], id.to_string());
            assert_eq!(frame.session_env["COLOR"], "blue");
            assert!(!frame.session_env.contains_key("HEADER"));
            assert!(frame.env.is_empty() && frame.argv.is_empty());
            let bound = plan
                .egress
                .resolve(&restarted, id)
                .await
                .unwrap()
                .bind_create(
                    id,
                    engram_core::SandboxId::new(),
                    engram_core::HostId::new(),
                    Some(std::net::Ipv4Addr::LOCALHOST),
                )
                .unwrap();
            assert_eq!(bound.injects.len(), 1);
            assert_eq!(bound.injects[0].secret, "Bearer test-only");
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

    /// ADR 0055: the pure half of skill resolution assigns each selected name a
    /// reserved slot (dyn_0..) carrying its staged sha, caps at RESERVED_SLOTS,
    /// and rejects unknown names. The host-list → catalog half is exercised by
    /// the e2e stack; this covers the slot-assignment + validation logic.
    #[cfg(feature = "harness")]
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

    /// ADR 0107 (PR #927 review): the create path enqueues its first prompt
    /// best-effort — an infra failure must not fail the create. That means a
    /// mode-validation error raised from inside the enqueue would be swallowed
    /// and the user's first prompt would vanish behind a 200, so create
    /// validates the mode itself, before the session row is committed. Both
    /// entry points call this one function.
    #[test]
    #[cfg(feature = "harness")]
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
