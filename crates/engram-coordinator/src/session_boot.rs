//! ADR 0048 C5: the boot pipeline, factored out of `create_session` so
//! the queue scanner (C6) can boot a session from its durable row, not
//! just from a live HTTP request.
//!
//! `create_session` does request-parse → resolve (manifest / secrets /
//! env / harness, from the boot-bundle cache — issue #535 (a)) →
//! transactionally reserve-and-persist the WHOLE write-set (issue #535
//! (b)) → **boot on that host**. This module owns the last step —
//! everything after a host is reserved AND the row/satellites already
//! committed: overlap the restore RPC with the sandbox-independent
//! env/egress leg (issue #535 (c)) → flip the row to `Created` + bind
//! `sandbox_id` → ship egress → `start_agent` → `Active` + events →
//! deliver the (possibly initial) prompt over the wire (issue #535 (d)).
//! Both the create handler and the queue scanner build a [`BootInputs`]
//! and call [`boot_on_reserved_host`], so the launch env, the egress
//! policy, and the lifecycle events can't drift between the two paths.
//!
//! Failure disposition is the CALLER's, not this module's: a boot can
//! fail [`BootError::NotStarted`] (sandbox never came up / was torn down,
//! the row is still `pending` — requeue or release the reservation) or
//! [`BootError::Started`] (the sandbox booted but a later step failed,
//! the row reached `Created` — terminal, fail the session). The create
//! handler maps these to 503/500; the scanner to requeue/Failed. A
//! prompt-delivery failure past the reattach budget is also `Started`
//! (terminal) — a session that can't receive the prompt that created it
//! is broken.

use std::collections::HashMap;

use engram_core::traits::SessionFence;
use engram_core::types::integration::GuestService;
use engram_core::types::integration::{CredentialMintSource, CredentialPurpose};
use engram_core::types::sandbox::AgentSpec;
use engram_core::types::session::{SessionSpec, SessionState};
use engram_core::types::BindingDisposition;
use engram_core::types::SnapshotId;
use engram_core::{HostId, SandboxId, SessionId};

use crate::error::ApiError;
use crate::state::{SessionEvent, SharedState};

/// ADR 0108 A6: the spawn-env eligibility cutoff for the create-time
/// prompt. Linux caps a single env string at 128 KiB (`MAX_ARG_STRLEN`)
/// and the whole environ shares the spawn budget with everything agentd
/// already stamps — 24 KiB leaves wide headroom. An oversize prompt
/// silently rides the outbox rail instead (the API-level cap in
/// `send_prompt_core` is far above this on purpose).
const INITIAL_PROMPT_ENV_MAX_BYTES: usize = 24 * 1024;

/// Everything [`boot_on_reserved_host`] needs once a host is reserved —
/// the product of resolving a session's manifest, secrets, env, and
/// harness. Built by the create handler from the request, or by the
/// queue scanner from the durable row.
pub(crate) struct BootInputs {
    pub session_id: SessionId,
    pub spec: SessionSpec,
    /// The image's base snapshot to restore from.
    pub base_snapshot_id: SnapshotId,
    /// Issue #535 (a): the snapshot row itself, resolved ONCE at boot-bundle
    /// fill time (bake or cache-refresh) rather than per create — subsumes
    /// the `get_snapshot` call `boot_on_reserved_host` used to make here.
    pub base_snapshot: engram_core::types::SnapshotRecord,
    /// The env baked into the restored sandbox (manifest `[env]` +
    /// resolved secrets + `ENGRAM_SESSION_ID`). Also the placeholder
    /// source for the egress policy.
    pub spec_env: HashMap<String, String>,
    /// The resolved harness to spawn. `None` for dev-VM / harness-less
    /// images — a readiness-probe `AgentSpec` is synthesized from
    /// `session_env`.
    pub agent: Option<AgentSpec>,
    /// The durable session env agentd applies to harness, `/exec`, and
    /// the shell. Used to synthesize the readiness-probe agent when
    /// `agent` is `None`.
    pub session_env: HashMap<String, String>,
    /// ADR 0057: the broker secret-substitution entries the proxy enforces
    /// (placeholder → real value, gated by allow_hosts), precomputed in
    /// `prepare_inner` from the session policy's secrets. Literal secrets are
    /// already folded into `spec_env`/`session_env` and don't appear here.
    pub egress_secrets: Vec<engram_core::types::egress::EgressSecretEntry>,
    /// ADR 0057: the egress network allow-list, sourced from the session
    /// policy (deny-all when the session has no policy). No longer the manifest.
    pub network: engram_core::types::image::NetworkPolicy,
    /// ADR 0055: per-session skills resolved from the profile + assigned to
    /// reserved slots (dyn_0..). Patched into the restored VM load-paused.
    pub selected_mounts: Vec<engram_core::types::sandbox::AuxRoDrive>,
    /// ADR 0077 phase 3: the RAW selected skill names (before slot
    /// resolution). `boot_prepared` folds these into the RuntimeSpec written
    /// by `reserve_and_persist_create` in the create transaction, so a queued
    /// create's boot re-prepare (`prepare_from_row`) reconstructs the
    /// selection from the persisted RuntimeSpec (the `selected_mounts` above
    /// are already-resolved-to-slots and re-derived fresh on every prepare —
    /// the sha may have rolled while queued).
    pub selected_skills: Vec<String>,
    /// ADR 0118: the session's apps, as `(hostname, port)`. Sourced from the
    /// create request on a live create and from the persisted RuntimeSpec on a
    /// queued re-prepare or a resume, so every boot of the session publishes
    /// the SAME hostnames — the guest's env was built from them once, before
    /// the first boot, and never rebuilt.
    pub apps: Vec<engram_core::types::egress::AppEndpoint>,
    /// ADR 0056: the profile-granted capabilities (parsed + validated).
    /// Issue #535 (b): bound to `session_capabilities` by `reserve_and_
    /// persist_create` BEFORE `boot_on_reserved_host` ever runs — this field
    /// is carried on `BootInputs` only because `prepare_inner` is shared by
    /// both the live-request and queued-re-prepare paths, not because the
    /// boot pipeline binds it (it doesn't any more).
    pub capabilities: Vec<engram_core::types::Capability>,
    /// A queued boot reloads the saved policy and resolves its injects on the host.
    pub integration_policy: Option<engram_core::types::IntegrationPolicy>,
    /// ADR 0062: the selected harness name (catalog key). Issue #535 (b):
    /// persisted by `reserve_and_persist_create`, not the boot pipeline.
    /// `None` for a dev-VM session.
    pub selected_harness: Option<String>,
    /// Per-request `secrets` overrides. Issue #535 (b): sealed (KEK, pure
    /// crypto) by `boot_prepared` BEFORE `reserve_and_persist_create`, which
    /// persists the sealed row in the same transaction as everything else —
    /// this field only carries the PLAINTEXT overrides through `prepare_
    /// inner`'s shared shape; nothing downstream of `boot_prepared` reads it
    /// any more.
    pub deferred_session_secrets: Option<HashMap<String, String>>,
    /// The PLAINTEXT values named by the policy's `session_value` entries, carried like
    /// `deferred_session_secrets`: `boot_prepared` takes and seals them into
    /// the write set. The boot reads the sealed row, never this field.
    pub credential_values: Option<crate::session_credentials::CredentialValues>,
    /// The create-time initial prompt. Read ONCE by `create_session_core`
    /// (right after the session row commits) to enqueue it onto the durable
    /// outbox via `send_prompt_core` — the same path every follow-up uses
    /// (ADR 0073). The boot pipeline itself no longer reads it.
    pub prompt: Option<String>,
    /// ADR 0107: the session-mode directive riding the create-time initial
    /// prompt (e.g. `plan`). Read together with `prompt` — meaningless
    /// without one.
    pub harness_mode: Option<String>,
}

/// The product of resolving a session's manifest / secrets / env /
/// harness — [`BootInputs`] plus the reserve-side figures the caller
/// needs to place a host (and, for the create handler, the image tag for
/// its response). Built by `sessions::prepare_from_request` (from a live
/// request) or `sessions::prepare_from_row` (from a durable queued row).
pub(crate) struct PreparedBoot {
    pub managed_selection: Option<engram_core::types::managed_bridge::ManagedBootSelection>,
    pub inputs: BootInputs,
    pub memory_mib: u32,
    pub cpu_budget_vcpus: u32,
    pub image_repo: String,
    pub image_tag: String,
    /// ADR 0036 amendment (issue #538): the enabled image's OCI manifest
    /// digest, so the reserve-side `ScheduleContext.required_image_digest`
    /// gates placement onto hosts that have actually prefetched this
    /// image's base snapshot — the per-host half of the fleet chunk-
    /// prestage invariant (the enable-scanner's `prestaging` stage is the
    /// other half).
    pub manifest_digest: String,
    /// ADR 0068: the enabled image's base snapshot carries a memory
    /// manifest — this create needs a host reporting a healthy FC UFFD
    /// substrate (`placement::CapabilityRequirements::needs_uffd_substrate`).
    pub needs_uffd_substrate: bool,
}

/// Why a boot failed, carrying the caller-facing error and — crucially —
/// whether the sandbox/row advanced past the reservation.
pub(crate) enum BootError {
    /// The sandbox never came up (restore failed) or was torn down
    /// before the row left `pending` (row-insert failed). The `pending`
    /// reservation is still the row's state — the caller may requeue it
    /// or release the reservation. No orphaned sandbox.
    NotStarted(ApiError),
    /// The sandbox booted and the row reached `Created`, but a later
    /// step failed (`start_agent`). Terminal: the caller fails the
    /// session. The sandbox has been unbound (host reconcile GCs it).
    Started(ApiError),
}

/// Restore + launch a session on an ALREADY-RESERVED host (the create path
/// reserved it via `reserve_and_persist_create`; the queue scanner via
/// `place_queued_session`). Drives the row `pending → created → active` and
/// emits the matching lifecycle events. See the module docs for the failure
/// contract.
///
/// Issue #535 (b): the row AND every satellite (secrets, capabilities,
/// integration policy, harness, selected skills) are already committed by
/// the time this runs — `reserve_and_persist_create` wrote them all in one
/// transaction before any host RPC. This function does exactly ONE write of
/// its own before `start_agent`: `transition_session_created` (a slim
/// `pending → created` + `sandbox_id` bind), because the sandbox doesn't
/// exist until the restore RPC returns. The FK-ordering bug class this
/// replaces (a satellite write racing the row's own insert) is dead by
/// construction, not by "call it after the row" convention.
pub(crate) async fn boot_on_reserved_host(
    state: &SharedState,
    inputs: BootInputs,
    host_id: HostId,
    // ADR 0079: the caller's fencing epoch, stamped into every session-
    // scoped host RPC below. The create_boot verb threads its op fence;
    // the direct (capacity-available) create pipeline preserves the
    // session identity with epoch zero, without claiming an op epoch.
    fence: SessionFence,
) -> Result<(), BootError> {
    crate::managed_boot::gate(state, inputs.session_id, false)
        .await
        .map_err(BootError::NotStarted)?;

    let BootInputs {
        session_id,
        spec,
        base_snapshot_id,
        base_snapshot: record,
        spec_env,
        agent,
        session_env,
        egress_secrets,
        network,
        selected_mounts,
        selected_skills: _,
        apps,
        capabilities: _,
        integration_policy,
        selected_harness: _,
        deferred_session_secrets: _,
        credential_values: _,
        // The create-time prompt was enqueued to the outbox by
        // `create_session_core`; the boot pipeline no longer delivers it.
        prompt: _,
        harness_mode: _,
    } = inputs;

    // ADR 0056: the image ref doubles as the SecretContext for resolving the
    // integration policy's inject `secret_ref`s.
    let image_ref = spec.image.clone();

    // API credentials can require a remote mint. Resolve them in parallel
    // with VM restore. The proxy mints Git credentials on first use.
    let metadata = engram_core::types::snapshot::SnapshotMetadata {
        base_memory_manifest: None,
        base_disk_manifest: None,
        migration_source: None,
        id: base_snapshot_id,
        size_bytes: record.size_bytes,
        created_at: record.created_at,
        image_version: record.image_version,
        swap_manifest: record.swap_manifest,
        disk_manifest: record.disk_manifest,
        memory_manifest: record.memory_manifest,
        source_sandbox_id: None,
        state_blob_key: Some(engram_chunk_store::snapshot_blob::state_blob_key(
            base_snapshot_id,
        )),
        sidecar_blob_key: Some(engram_chunk_store::snapshot_blob::sidecar_blob_key(
            base_snapshot_id,
        )),
        rootfs_blob_key: None,
        // The canonical working-set trace is never produced, so the host
        // always falls back to full-manifest memory-chunk prefetch.
        working_set_blob_key: None,
        aux_bundles: record.aux_bundles,
        // Issue #529: restore-side reconstruction, not a fresh capture.
        paused_at: None,
        // ADR 0095: fresh create from the image base: ready_images-gated placement means the chunks are already pinned local.
        peer_hints: Vec::new(),
    };
    let restore_leg = state.host_registry.restore_base_on_host(
        host_id,
        metadata,
        spec_env.clone(),
        selected_mounts,
        fence,
    );
    let egress_leg =
        resolve_inject_entries(state, session_id, integration_policy.as_ref(), &image_ref);
    // The prepare and finalize timers both exclude this join.
    let overlap_start = state.services.clock.now_mono();
    let (restore_result, injects) = tokio::join!(restore_leg, egress_leg);
    ::metrics::histogram!(crate::metrics::COORD_BOOT_OVERLAP_SECONDS).record(
        state
            .services
            .clock
            .now_mono()
            .saturating_sub(overlap_start)
            .as_secs_f64(),
    );
    // Issue #535 (observability): `coord_finalize` starts HERE — restore
    // returned, whatever its outcome. The phase ends at the Active
    // transition below (a failure returns before recording it — this phase
    // measures the successful tail only, matching `coord_prepare`'s
    // success-path framing).
    let finalize_start = state.services.clock.now_mono();

    let sandbox_id = match restore_result {
        Ok(sb) => sb,
        Err(e) => {
            return Err(BootError::NotStarted(map_restore_error(e)));
        }
    };

    let injects = match injects {
        Ok(injects) => injects,
        Err(e) => {
            if let Err(teardown) = state.services.host.destroy(sandbox_id, fence).await {
                tracing::warn!(%session_id, error = %teardown, "teardown after egress policy failure failed");
            }
            return Err(BootError::NotStarted(e));
        }
    };

    // ---- flip the (already-committed) row to Created + bind sandbox_id ----
    // Issue #535 (c): the row itself, and every satellite, are already
    // committed (by `reserve_and_persist_create`, before this function ever
    // ran) — this is a single slim UPDATE, not an upsert.
    let binding_epoch = match state
        .services
        .meta
        .transition_session_created(session_id, sandbox_id)
        .await
    {
        Ok(epoch) => epoch,
        Err(e) => {
            tracing::error!(
                %session_id, %sandbox_id, %host_id, error = %e,
                "session row transition-to-created failed after sandbox create; tearing sandbox down",
            );
            if let Err(de) = state.services.host.destroy(sandbox_id, fence).await {
                tracing::error!(
                    %session_id, %sandbox_id, error = %de,
                    "sandbox teardown after transition failure also failed — host reconcile will GC",
                );
            }
            return Err(BootError::NotStarted(e.into()));
        }
    };

    // Egress policy from the resolved guest IP (None on backends without
    // one) + the injects/observes already resolved by the overlapped leg.
    let observes = build_observe_entries(integration_policy.as_ref());
    // Counted before the vecs move into the assembly — the degraded-policy
    // warning below reports what a missing guest IP costs this session.
    let egress_secret_count = egress_secrets.len();
    let inject_count = injects.len();
    let resolved_policy = ResolvedEgressPolicy {
        managed_deny: integration_policy
            .as_ref()
            .and_then(|p| p.managed_deny.clone()),
        secrets: egress_secrets,
        injects,
        observes,
        guest_services: integration_policy
            .as_ref()
            .map(|policy| policy.guest_services.clone())
            .unwrap_or_default(),
        tunnels: integration_policy
            .as_ref()
            .map(|policy| policy.tunnels.clone())
            .unwrap_or_default(),
        apps,
    };
    let egress_policy = assemble_egress_policy(
        state,
        session_id,
        sandbox_id,
        fence,
        &network,
        resolved_policy,
    )
    .await?;

    // ADR 0099 H6 (site 1): a freshly minted epoch is threaded into BOTH
    // the AgentSpec stamp and the durable bind RPC below, and every fence
    // downstream compares against it. It must clear the floor: the column
    // defaults to 0 and the binding write is an atomic `+1 RETURNING`,
    // so a mint yields >= 1 by construction. A 0 here would mean the
    // counter never advanced — the spawned harness would lose every
    // fence and never validate. (Strict pairwise monotonicity is enforced
    // fail-closed one layer down, at the host-agent binding record's
    // `bindings::bind`, which refuses an `existing > presented` write; the
    // coordinator's fresh-spawn mint sites don't co-locate a prior epoch,
    // so this floor check is the assertion available without an added DB
    // read.)
    engram_core::invariant!(
        binding_epoch >= 1,
        "minted binding epoch must be positive for session {session_id}, got {binding_epoch}",
    );
    crate::api::snapshot::bind_harness_generation(state, session_id, sandbox_id, binding_epoch)
        .await
        .map_err(BootError::Started)?;

    // ---- start the agent ----
    let mut agent = agent.unwrap_or_else(|| AgentSpec {
        argv: Vec::new(),
        env: HashMap::new(),
        session_env,
        host_ca_pem: None,
        binding_epoch: 0,
    });
    agent.binding_epoch = binding_epoch;

    // ADR 0108 A6: the create-time initial prompt rides the spawn.
    // Peek the session's `create:{sid}` outbox row — its durable accept
    // committed before any boot began (`create_session_core`,
    // `PromptDelivery::RidesBoot`) — and stamp it into the spawn env
    // when it fits the E2BIG budget. The PEEK, not `BootInputs.prompt`,
    // is the source of truth: env text equals durable text (including a
    // pre-boot edit), and the queued lane's eventual boot gets the same
    // rail with zero extra plumbing. Resume/reattach specs never pass
    // through this fn (`materialize_snapshot_resume` builds prompt-less
    // specs by construction), so a respawn cannot re-inject the prompt.
    // An undelivered check guards the re-boot-after-partial-failure
    // case; every fallback path (oversize, missing consumer, peek
    // error) leaves the row to the ordinary outbox rail.
    let mut spawn_prompt_id: Option<String> = None;
    {
        let create_pid = format!("create:{session_id}");
        match state.services.meta.outbox_get(&create_pid).await {
            Ok(Some(row))
                if row.kind == engram_core::types::outbox::OutboxKind::Prompt
                    && row.delivered_at.is_none()
                    && row.acked_at.is_none() =>
            {
                let text = row
                    .payload
                    .get("text")
                    .and_then(|t| t.as_str())
                    .unwrap_or_default();
                if !text.is_empty() && text.len() <= INITIAL_PROMPT_ENV_MAX_BYTES {
                    agent.env.insert(
                        engram_harness_proto::INITIAL_PROMPT_ENV.to_string(),
                        text.to_string(),
                    );
                    agent.env.insert(
                        engram_harness_proto::INITIAL_PROMPT_ID_ENV.to_string(),
                        create_pid.clone(),
                    );
                    if let Some(mode) = row.payload.get("mode").and_then(|m| m.as_str()) {
                        agent.env.insert(
                            engram_harness_proto::INITIAL_PROMPT_MODE_ENV.to_string(),
                            mode.to_string(),
                        );
                    }
                    spawn_prompt_id = Some(create_pid);
                    ::metrics::counter!(crate::metrics::INITIAL_PROMPT_ENV_STAMPED_TOTAL)
                        .increment(1);
                } else if !text.is_empty() {
                    ::metrics::counter!(
                        crate::metrics::INITIAL_PROMPT_ENV_FALLBACK_TOTAL,
                        "reason" => "oversize",
                    )
                    .increment(1);
                    tracing::info!(
                        %session_id,
                        bytes = text.len(),
                        "create-time prompt exceeds the spawn-env budget; riding the outbox rail",
                    );
                }
            }
            Ok(_) => {} // no create-time prompt (or already delivered/acked)
            Err(e) => {
                ::metrics::counter!(
                    crate::metrics::INITIAL_PROMPT_ENV_FALLBACK_TOTAL,
                    "reason" => "peek_error",
                )
                .increment(1);
                tracing::debug!(%session_id, error = %e,
                    "create-prompt peek failed; the outbox rail delivers instead");
            }
        }
    }
    // `assemble_egress_policy` returned `None` — the backend could not
    // name this sandbox's guest IP. ADR 0013 bundled the policy into
    // `start_agent` so the host applies it BEFORE spawning the agent
    // ("atomic by construction"), which makes the parameter non-optional,
    // which is why there is a stub here at all. It is a poor stub: an
    // UNSPECIFIED IP matches no packet the guest will ever send, so the
    // proxy answers every request with `UnknownGuest`, and it drops the
    // resolved secrets and injects on the floor. The session boots looking
    // healthy and 401s on its first upstream call.
    //
    // Never silently. A degraded session must be visible in the log, or
    // the next thing that trips this is as invisible as the VZ boot race
    // was (a 2s guest-IP timeout that lost to a 2.5s guest boot; fixed in
    // `engram-sandbox-vz`'s `guest_endpoints`, which now waits).
    let policy = egress_policy.unwrap_or_else(|| {
        tracing::warn!(
            %session_id,
            %sandbox_id,
            %host_id,
            dropped_secrets = egress_secret_count,
            dropped_injects = inject_count,
            "no guest IP for this sandbox; registering a DEGRADED egress policy \
             (unspecified IP, no secrets, no injects) — the proxy will reject all \
             guest traffic as UnknownGuest and brokered credentials will not substitute",
        );
        engram_core::types::egress::SessionEgressPolicy {
            managed_deny: None,
            session_id,
            sandbox_id,
            guest_ip: std::net::Ipv4Addr::UNSPECIFIED,
            network_allow_hosts: network.allow_hosts.clone(),
            network_allow_host_patterns: network.allow_host_patterns.clone(),
            allow_all: false,
            secrets: Vec::new(),
            injects: Vec::new(),
            observes: Vec::new(),
            guest_services: integration_policy
                .as_ref()
                .map(|policy| policy.guest_services.clone())
                .unwrap_or_default(),
            tunnels: Vec::new(),
            // No guest IP means no iptables REDIRECT for this sandbox, so the
            // SNI short circuit can never fire — carrying the apps here would
            // be inert.
            apps: Vec::new(),
            // ADR 0057: vestigial wire field; substitution is per-entry.
            secret_mode: engram_core::types::image::SecretMode::Broker,
        }
    });

    // Emit pending → created (the row materialized at Created above).
    if let Err(e) = state
        .emit(
            session_id,
            SessionEvent::StatusChanged {
                from: SessionState::Pending,
                to: SessionState::Created,
                at: state.services.clock.now_utc(),
            },
        )
        .await
    {
        // The row is at Created; an event-emit hiccup shouldn't unwind
        // the boot. Log and press on (subscribers reconcile from the row).
        tracing::warn!(%session_id, error = %e, "emit pending→created failed; continuing");
    }

    if let Err(e) = state
        .services
        .host
        .start_agent(sandbox_id, agent, policy, fence)
        .await
    {
        tracing::error!(
            %session_id, %sandbox_id, %host_id, error = %e,
            "start_agent failed",
        );
        state.services.host.unbind_session(session_id).await;
        return Err(BootError::Started(e.into()));
    }
    // ADR 0108 A6: the spawn WAS the relay handoff for the stamped
    // prompt — demote the row to the at-least-once backstop. It
    // redelivers only if the harness's `run_started{prompt_id}` ack
    // never lands (a stale-bundle host that ignored the env; the guest
    // dedups every other shape). A failure here just means the shim may
    // forward one redundant copy sooner — also deduped.
    if let Some(prompt_id) = &spawn_prompt_id {
        if let Err(e) = state
            .services
            .meta
            .outbox_mark_delivered(prompt_id, crate::session_verbs::ACK_TIMEOUT)
            .await
        {
            tracing::warn!(%session_id, prompt_id, error = %e,
                "mark spawn-carried prompt delivered failed (redelivery dedups)");
        }
    }

    // ---- created → active ----
    let prev = match state
        .services
        .meta
        .transition_session(session_id, SessionState::Active, BindingDisposition::Retain)
        .await
    {
        Ok(p) => p,
        Err(e) => {
            return Err(BootError::Started(ApiError::Internal(format!(
                "transition to Active failed after start_agent: {e}"
            ))));
        }
    };
    if let Err(e) = state
        .emit(
            session_id,
            SessionEvent::StatusChanged {
                from: prev,
                to: SessionState::Active,
                at: state.services.clock.now_utc(),
            },
        )
        .await
    {
        tracing::warn!(%session_id, error = %e, "emit created→active failed; continuing");
    }

    // Issue #535 (observability): `coord_finalize` ends here — restore
    // returned → Active, the coordinator-owned tail after the host handed
    // back a live sandbox.
    ::metrics::histogram!(crate::metrics::SESSION_BOOT_SECONDS, "phase" => "coord_finalize")
        .record(
            state
                .services
                .clock
                .now_mono()
                .saturating_sub(finalize_start)
                .as_secs_f64(),
        );

    // ADR 0073 (completion): the create-time prompt's user echo + outbox row
    // are written by `send_prompt_core` in `create_session_core` when the
    // session is first created (the same path every follow-up uses), so the
    // boot finalize records nothing prompt-related here.
    //
    // ADR 0094: wake the sibling DELIVER op now that the boot is done. The
    // create-time DELIVER was enqueued while the session was still `pending`,
    // so it deferred ("not deliverable yet") on the 1 s known-wait cadence
    // (ADR 0108 A5). The boot runs longer than that cadence, so by this
    // point the op is usually ALREADY due — just unclaimed, because op
    // requeues never NOTIFY. The wake must therefore count already-due ops
    // too: this lane is out-of-op (no completion re-drive claims the
    // queue), so its NOTIFY is the ONLY wake, and the pre-widening
    // `not_before > now` guard skipped it here for the common case —
    // stranding every fresh create's prompt on the executor's 5 s rescan
    // (prod: run_started pinned at prompt+5.3 s while the harness idled
    // from ~2.3 s). This is the SAME wake ADR 0079 established for resumes
    // and PR #676 wired onto the `CreateBoot` op. Idempotent: harmless if
    // the executor already claimed the DELIVER or there is no create-time
    // prompt (0 rows matched → no NOTIFY). The 5 s fallback poll still
    // backstops a missed NOTIFY.
    if let Err(e) = state
        .services
        .meta
        .op_wake_queued_kind(session_id, engram_core::types::session_op::OpKind::Deliver)
        .await
    {
        tracing::debug!(%session_id, error = %e, "sibling deliver wake after boot failed (5s poll backstops)");
    }

    Ok(())
}

/// Map a restore-side `SandboxError` to the user-facing 503 the create
/// path returned (kept identical so the API contract is unchanged).
fn map_restore_error(e: engram_core::SandboxError) -> ApiError {
    match e {
        engram_core::SandboxError::ImageNotReady(d) => ApiError::Unavailable(format!(
            "image (digest {d}) is not ready on any host yet; retry shortly"
        )),
        other => ApiError::Unavailable(format!(
            "no host could restore this session's base snapshot right now: {other}. \
             Retry shortly; capacity recovers as hosts register or sessions drain."
        )),
    }
}

/// Egress inputs resolved before the host provides the guest IP.
#[derive(Default)]
struct ResolvedEgressPolicy {
    managed_deny: Option<engram_core::types::managed_deny::ManagedDenyPolicy>,
    secrets: Vec<engram_core::types::egress::EgressSecretEntry>,
    injects: Vec<engram_core::types::egress::EgressInjectEntry>,
    observes: Vec<engram_core::types::egress::EgressObserveEntry>,
    guest_services: Vec<GuestService>,
    tunnels: Vec<engram_core::types::integration::SessionTunnel>,
    /// ADR 0118: the session's own app hostnames, for the SNI short circuit.
    apps: Vec<engram_core::types::egress::AppEndpoint>,
}

async fn assemble_egress_policy(
    state: &SharedState,
    session_id: SessionId,
    sandbox_id: SandboxId,
    fence: SessionFence,
    network: &engram_core::types::image::NetworkPolicy,
    resolved: ResolvedEgressPolicy,
) -> Result<Option<engram_core::types::egress::SessionEgressPolicy>, BootError> {
    let Some(guest_ip) = state.services.host.guest_ip(sandbox_id).await else {
        if resolved.managed_deny.is_none() {
            return Ok(None);
        }
        // The row is already Created. Fail it before binding the harness.
        if let Err(error) = state.services.host.destroy(sandbox_id, fence).await {
            tracing::warn!(%session_id, %sandbox_id, %error, "teardown after missing guest identity failed");
        }
        return Err(BootError::Started(ApiError::BadRequest(
            "managed policy requires an enforceable guest identity".into(),
        )));
    };
    Ok(Some(engram_core::types::egress::SessionEgressPolicy {
        managed_deny: resolved.managed_deny,
        session_id,
        sandbox_id,
        guest_ip,
        network_allow_hosts: network.allow_hosts.clone(),
        network_allow_host_patterns: network.allow_host_patterns.clone(),
        allow_all: false,
        // ADR 0057: precomputed in `prepare_inner`/resume from the policy secrets
        // (broker entries only; literals are already in the guest env).
        secrets: resolved.secrets,
        injects: resolved.injects,
        observes: resolved.observes,
        guest_services: resolved.guest_services,
        tunnels: resolved.tunnels,
        apps: resolved.apps,
        // ADR 0057: per-secret mode replaces a session-level mode; the proxy
        // substitutes per `EgressSecretEntry`. Kept Broker for the (vestigial)
        // wire field — substitution is driven by the entries, not this flag.
        secret_mode: engram_core::types::image::SecretMode::Broker,
    }))
}

/// ADR 0080 (wire v13): the capture flavor of egress assembly — build the
/// `SessionEgressPolicy` a `[warm]` hook runs under from the image
/// config's `warm.network`, or `None` when the image grants no egress (→
/// the capture stays egress-less; the default for every non-opted-in
/// image). One builder for sessions and captures alike: the host's own
/// `capture_egress_policy` (which duplicated this posture mapping from
/// `WarmConfig.network`) is retired.
///
/// `default = "allow"` → allow-all (dev posture: no agent runs at
/// capture, so the in-session threat model doesn't apply); `default =
/// "deny"` + non-empty lists → a scoped allowlist; `deny` with no hosts →
/// `None`. `SecretMode::Literal` = SNI-filter only (no MITM): the warm
/// hook talks to the real upstreams over unbroken TLS; no secrets /
/// injects / observes — those are session policy, never capture policy.
///
/// The sandbox-dependent identity half is left as placeholders: the
/// capture VM is created INSIDE the host's `build_base_snapshot`, so the
/// host stamps `sandbox_id` + `guest_ip` at registration.
///
/// ADR 0084 P1b: `session_id` is now the CALLER's to supply (was
/// `SessionId::new()` — a fresh random id every call). Capture is a
/// durable job that can be reassigned/retried under the SAME `job_id`;
/// the claim endpoint calls this with [`synthetic_capture_session_id`]
/// so every claim of the same job registers (and tears down) under the
/// identical host-registry key instead of leaking one egress entry per
/// attempt.
pub(crate) fn assemble_capture_egress_policy(
    network: &engram_core::types::image::NetworkPolicy,
    session_id: SessionId,
) -> Option<engram_core::types::egress::SessionEgressPolicy> {
    let allow_all = matches!(
        network.default,
        engram_core::types::image::NetworkDefault::Allow
    );
    // A deny-default policy that lists no hosts grants nothing — there's
    // no egress to register, so leave the capture egress-less.
    if !allow_all && network.allow_hosts.is_empty() && network.allow_host_patterns.is_empty() {
        return None;
    }
    Some(engram_core::types::egress::SessionEgressPolicy {
        managed_deny: None,
        session_id,
        // Stamped by the host at registration (the capture VM doesn't
        // exist yet when this is assembled).
        sandbox_id: SandboxId(uuid::Uuid::nil()),
        guest_ip: std::net::Ipv4Addr::UNSPECIFIED,
        network_allow_hosts: network.allow_hosts.clone(),
        network_allow_host_patterns: network.allow_host_patterns.clone(),
        allow_all,
        secrets: Vec::new(),
        injects: Vec::new(),
        observes: Vec::new(),
        guest_services: Vec::new(),
        tunnels: Vec::new(),
        // A capture VM hosts no session apps.
        apps: Vec::new(),
        secret_mode: engram_core::types::image::SecretMode::Literal,
    })
}

/// ADR 0084 P1b: deterministic synthetic `SessionId` for a capture job's
/// egress registration, stable across every claim of the same `job_id`
/// (a stage-deadline reassign bumps `epoch` but keeps `job_id` fixed, and
/// a retried claim of the SAME epoch — e.g. the host retrying a failed
/// HTTP round trip — must key identically too). Derived via truncated
/// SHA-256 of the job id (same recipe as [`HostId::from_node_name`]), not
/// an RFC-4122 v5 UUID — this crate has no v5 dependency and `SessionId`
/// is opaque, so any stable derivation is equally valid.
pub(crate) fn synthetic_capture_session_id(job_id: engram_core::types::CaptureJobId) -> SessionId {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("engram-capture-session:{job_id}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    SessionId(uuid::Uuid::from_bytes(bytes))
}

/// ADR 0056 (Phase 4): translate an integration policy's response-observation
/// specs into host-side egress entries. Unlike injections these carry no
/// secret (the asset map operates on the response), so this is a pure copy —
/// no `SecretStore` lookup, hence sync.
pub(crate) fn build_observe_entries(
    integration_policy: Option<&engram_core::types::IntegrationPolicy>,
) -> Vec<engram_core::types::egress::EgressObserveEntry> {
    let Some(policy) = integration_policy else {
        return Vec::new();
    };
    policy
        .observes
        .iter()
        .map(|o| engram_core::types::egress::EgressObserveEntry {
            allow_hosts: o.hosts.clone(),
            allow_host_patterns: Vec::new(),
            methods: o.methods.clone(),
            path_globs: o.path_globs.clone(),
            provider: o.provider.clone(),
            asset_kind: o.asset_kind.clone(),
            surface: o.surface.clone(),
            success_status_class: o.success_status_class.clone(),
            // ADR 0059: GraphQL observe gating/success ride straight through (no
            // secret to resolve — the asset map is pure).
            success_no_graphql_errors: o.success_no_graphql_errors,
            graphql_operation: o.graphql_operation.clone(),
            graphql_field: o.graphql_field.clone(),
            data: o.data.clone(),
            fetchable: o.fetchable.clone(),
            url_fallback: o.url_fallback.clone(),
        })
        .collect()
}

/// Resolve the host-side inject entries: the stored policy's entries, then a
/// git host twin of each forge API credential (derived on every build, never
/// stored). Capability read errors and a session value the session does not
/// hold stop the boot. Other invalid entries and unavailable credentials are
/// logged and omitted.
pub(crate) async fn resolve_inject_entries(
    state: &SharedState,
    session_id: SessionId,
    integration_policy: Option<&engram_core::types::IntegrationPolicy>,
    image: &str,
) -> Result<Vec<engram_core::types::egress::EgressInjectEntry>, ApiError> {
    let stored: &[engram_core::types::IntegrationInject] =
        integration_policy.map_or(&[], |p| p.injects.as_slice());
    let has_no_source = |i: &engram_core::types::IntegrationInject| {
        i.mint_source.is_none() && i.session_value.is_none() && i.secret_ref.trim().is_empty()
    };
    let structurally_invalid = stored.iter().filter(|i| has_no_source(i)).count();
    if structurally_invalid > 0 {
        tracing::warn!(
            %session_id,
            entries = structurally_invalid,
            "integration policy carries inject entries with no mint_source, \
             session_value, or secret_ref; skipping them (policy-shape defect)",
        );
    }
    // Opened only when an entry names one, so other sessions pay no KEK call.
    let session_values = if stored.iter().any(|i| i.session_value.is_some()) {
        Some(
            crate::session_credentials::load(state, session_id)
                .await?
                .ok_or_else(|| {
                    ApiError::Internal(
                        "session policy names header values the session does not hold".into(),
                    )
                })?,
        )
    } else {
        None
    };
    let (repo, image_tag) = {
        let (r, t) = engram_core::types::session::split_image_ref(image);
        (r.to_string(), t.to_string())
    };
    let ctx = engram_core::traits::SecretContext {
        repo: &repo,
        image_tag: &image_tag,
    };
    // ADR 0056 amendment: mint entries scope their token to the session's bound
    // capabilities. Fetch them once, only when a mint entry is actually present.
    let caps = if stored.iter().any(|i| i.mint_source.is_some()) {
        state
            .services
            .meta
            .get_session_capabilities(session_id)
            .await?
    } else {
        Vec::new()
    };
    let derived = git_twins(&state.integrations, integration_policy);
    let entries = stored
        .iter()
        .map(|inj| (inj, CredentialPurpose::api()))
        .chain(derived.iter().map(|inj| (inj, CredentialPurpose::git())));
    let mut out = Vec::with_capacity(stored.len() + derived.len());
    // One mint per source in one build: every API entry of a source shares
    // the result, a failure included.
    let mut minted: Vec<(&CredentialMintSource, Option<MintedHeader>)> = Vec::new();
    for (inj, purpose) in entries {
        let entry = |secret: String,
                     header_name: String,
                     header_template: String,
                     mint_source: Option<CredentialMintSource>,
                     expires_at: Option<chrono::DateTime<chrono::Utc>>| {
            engram_core::types::egress::EgressInjectEntry {
                secret,
                header_name,
                header_template,
                allow_hosts: inj.hosts.clone(),
                allow_host_patterns: Vec::new(),
                methods: inj.methods.clone(),
                path_globs: inj.path_globs.clone(),
                // ADR 0059: GraphQL gating rides through for every source.
                graphql_operation: inj.graphql_operation.clone(),
                graphql_field: inj.graphql_field.clone(),
                // WS4: a minted entry is refreshable — the proxy re-mints via
                // its InjectRefresher near `expires_at`, for `purpose`.
                mint_source,
                expires_at,
                purpose: purpose.clone(),
            }
        };
        if let Some(mint_source) = &inj.mint_source {
            // Minted: the GATING is policy-owned (this entry's hosts/methods/paths).
            // The scoped credential never enters the guest.
            let (header, expires_at) = if purpose == CredentialPurpose::git() {
                // A git entry starts with no credential and already stale: the
                // proxy mints on first use, so boot and resume make no mint
                // call, and until a mint succeeds the proxy refuses the
                // entry's requests instead of sending them unauthenticated.
                (
                    engram_core::traits::InjectHeader {
                        name: String::new(),
                        value: String::new(),
                    },
                    state.services.clock.now_utc(),
                )
            } else {
                let result = match minted.iter().find(|(source, _)| *source == mint_source) {
                    Some((_, result)) => result.clone(),
                    None => {
                        let result =
                            mint_inject_header(state, session_id, mint_source, &purpose, &caps)
                                .await
                                .ok();
                        minted.push((mint_source, result.clone()));
                        result
                    }
                };
                match result {
                    Some(minted) => minted,
                    // Logged inside `mint_inject_header`.
                    None => continue,
                }
            };
            // An API-purpose `Connection` mint returns the provider's rendered
            // header (the template collapses to "{}"). Every other mint returns
            // the RAW token: the entry's own header name and template render
            // around it, and a refresh only has to supply a new raw token.
            let (header_name, header_template) = match mint_source {
                CredentialMintSource::Connection { .. } if purpose == CredentialPurpose::api() => {
                    (header.name, "{}".to_string())
                }
                CredentialMintSource::Connection { .. }
                | CredentialMintSource::OauthConnector { .. }
                | CredentialMintSource::OauthUser { .. }
                | CredentialMintSource::Federated { .. } => {
                    (inj.header_name.clone(), inj.header_template.clone())
                }
            };
            out.push(entry(
                header.value,
                header_name,
                header_template,
                Some(mint_source.clone()),
                Some(expires_at),
            ));
        } else if let Some(key) = &inj.session_value {
            // A value the API caller gave at create, from the sealed row.
            let secret = session_values
                .as_ref()
                .and_then(|values| values.get(key))
                .ok_or_else(|| {
                    ApiError::Internal(format!(
                        "session policy names header value `{key}`, which the session \
                         does not hold"
                    ))
                })?;
            out.push(entry(
                secret.to_string(),
                inj.header_name.clone(),
                inj.header_template.clone(),
                None,
                None,
            ));
        } else if !inj.secret_ref.trim().is_empty() {
            // Static secret: value from the SecretStore, header from the config.
            let secret = match crate::api::sessions::resolve_explicit_secret_ref(
                state.services.secrets.as_ref(),
                &ctx,
                &inj.secret_ref,
                false,
            )
            .await
            {
                Ok(Some(v)) => v,
                Ok(None) => {
                    tracing::warn!(
                        secret_ref = %inj.secret_ref,
                        "integration inject secret_ref not resolvable; skipping injection",
                    );
                    continue;
                }
                Err(e) => {
                    tracing::warn!(
                        secret_ref = %inj.secret_ref, error = %e,
                        "integration inject secret_ref resolution failed; skipping injection",
                    );
                    continue;
                }
            };
            out.push(entry(
                secret,
                inj.header_name.clone(),
                inj.header_template.clone(),
                None,
                None,
            ));
        }
        // Otherwise structurally invalid: aggregated warn above; never a store
        // call (an empty ref can resolve to nothing).
    }
    Ok(out)
}

/// The git host twin of each forge API credential in the session's policy:
/// one entry per distinct credential source on a forge's API host, on the
/// forge's git host, with the same source rendered as git's Basic form. It
/// matches every request to the git host; the forge decides what the
/// credential may do. A twin is derived only when the stored network policy
/// already reaches the git host, because the entry makes its host reachable,
/// and only when no other entry sets `Authorization` on every request there.
fn git_twins(
    integrations: &crate::integrations::IntegrationBroker,
    policy: Option<&engram_core::types::IntegrationPolicy>,
) -> Vec<engram_core::types::IntegrationInject> {
    let Some(policy) = policy else {
        return Vec::new();
    };
    let reaches = |host: &str| {
        // Boot and refresh must both honor the retained managed deny list.
        if policy
            .managed_deny
            .as_ref()
            .is_some_and(|deny| deny.denies(host))
        {
            return false;
        }
        matches!(
            policy.network.default,
            engram_core::types::image::NetworkDefault::Allow
        ) || engram_egress_proxy::HostList::from_manifest(
            &policy.network.allow_hosts,
            &policy.network.allow_host_patterns,
        )
        .is_ok_and(|allowed| allowed.matches(host))
    };
    let mut twins: Vec<engram_core::types::IntegrationInject> = Vec::new();
    for inj in &policy.injects {
        // A session value is a whole header value, with no token to render.
        if inj.mint_source.is_none() && inj.secret_ref.trim().is_empty() {
            continue;
        }
        let Some(git) = inj.hosts.iter().find_map(|h| integrations.git_host(h)) else {
            continue;
        };
        let twin = engram_core::types::IntegrationInject {
            hosts: vec![git.host.to_string()],
            header_name: "Authorization".into(),
            header_template: engram_core::types::header_template::basic_template(git.basic_user),
            secret_ref: inj.secret_ref.clone(),
            mint_source: inj.mint_source.clone(),
            session_value: None,
            methods: Vec::new(),
            path_globs: Vec::new(),
            graphql_operation: String::new(),
            graphql_field: String::new(),
        };
        // An entry that sets the header on every request to the git host (a
        // stored one, or an earlier twin) leaves the twin nothing to do. Where
        // a stored entry covers only some requests, the proxy lets it win on
        // those and sends the twin on the rest.
        let taken = policy
            .injects
            .iter()
            .chain(&twins)
            .filter(|other| covers_every_request(other))
            .any(|other| crate::session_credentials::sets_same_header(&twin, other));
        if reaches(git.host) && !taken {
            twins.push(twin);
        }
    }
    twins
}

/// An entry with no method, path or GraphQL rule matches every request to its
/// hosts.
fn covers_every_request(entry: &engram_core::types::IntegrationInject) -> bool {
    entry.methods.is_empty()
        && entry.path_globs.is_empty()
        && entry.graphql_operation.is_empty()
        && entry.graphql_field.is_empty()
}

/// Whether the session's stored policy holds `source` for `purpose`: a git
/// purpose needs a git host twin with that source, any other purpose an
/// inject entry or a tunnel with it. A host can ask only for credentials its
/// session's policy names.
pub(crate) fn policy_holds_source(
    integrations: &crate::integrations::IntegrationBroker,
    policy: Option<&engram_core::types::IntegrationPolicy>,
    source: &CredentialMintSource,
    purpose: &CredentialPurpose,
) -> bool {
    let Some(stored) = policy else {
        return false;
    };
    if *purpose == CredentialPurpose::git() {
        return git_twins(integrations, policy)
            .iter()
            .any(|twin| twin.mint_source.as_ref() == Some(source));
    }
    stored
        .injects
        .iter()
        .filter_map(|inj| inj.mint_source.as_ref())
        .chain(stored.tunnels.iter().filter_map(|t| t.mint_source.as_ref()))
        .any(|held| held == source)
}

/// A minted credential: the header (or the raw token, with an empty name) and
/// when the proxy mints it again.
type MintedHeader = (
    engram_core::traits::InjectHeader,
    chrono::DateTime<chrono::Utc>,
);

/// The reason a broker mint failed; the broker client logs the details.
const BROKER_MINT_FAILED: &str = "the connection broker could not mint the credential";

/// Mint the credential of one inject entry. A local engine mints a credential
/// scoped to the session's caps. For the API purpose it renders the credential
/// into a header (`Integration::inject_header`, e.g. github → `Bearer`); for
/// the git purpose it gives the raw Basic password, which the entry's template
/// renders. The orchestrator mints every other source; the OAuth and
/// `Federated` sources give the raw token with an empty header name. The
/// credential never enters the guest. The `expires_at` lets the egress proxy
/// mint again before the token goes stale. The error says why the provider
/// isn't resolvable, minting failed, or the credential isn't
/// header-injectable (e.g. AWS SigV4).
async fn mint_inject_header(
    state: &SharedState,
    session_id: SessionId,
    source: &CredentialMintSource,
    purpose: &CredentialPurpose,
    caps: &[engram_core::types::Capability],
) -> Result<MintedHeader, String> {
    let git = *purpose == CredentialPurpose::git();
    let (connection_id, provider) = match source {
        CredentialMintSource::Connection {
            connection_id,
            provider,
        } => (connection_id, provider),
        // ADR 0106 addendum: connector OAuth — resolve the sealed, refreshed
        // access token. The raw token is the inject value; the entry's own
        // header template renders around it.
        CredentialMintSource::OauthConnector {
            connection_id,
            provider,
        } => {
            let key = engram_core::types::oauth::OAuthCredentialKey {
                subject_kind: engram_core::types::oauth::OAuthSubjectKind::Connector,
                subject_id: connection_id.clone(),
                provider: provider.clone(),
            };
            return match state.oauth.resolve_connector_token(&key).await {
                Ok(token) => Ok((
                    engram_core::traits::InjectHeader {
                        name: String::new(),
                        value: token.secret,
                    },
                    // A non-expiring org bundle never needs a proxy re-ask;
                    // park the refresh far out.
                    token.expires_at.unwrap_or_else(|| {
                        state.services.clock.now_utc() + chrono::Duration::days(3650)
                    }),
                )),
                Err(error) => {
                    tracing::warn!(
                        %session_id,
                        provider = %provider,
                        code = error.code(),
                        "connector OAuth token could not be resolved for inject"
                    );
                    Err(format!(
                        "the connector OAuth token could not be resolved ({})",
                        error.code()
                    ))
                }
            };
        }
        // ADR 0115: a user's personal connector credential (OAuth or static
        // token). Same delivery seam as `OauthConnector`; only the subject
        // differs, stamped into the policy at compile time.
        CredentialMintSource::OauthUser {
            user_id,
            connection_id: _,
            provider,
        } => {
            let key = engram_core::types::oauth::OAuthCredentialKey {
                subject_kind: engram_core::types::oauth::OAuthSubjectKind::UserConnector,
                subject_id: user_id.clone(),
                provider: provider.clone(),
            };
            return match state.oauth.resolve_connector_token(&key).await {
                Ok(token) => Ok((
                    engram_core::traits::InjectHeader {
                        name: String::new(),
                        value: token.secret,
                    },
                    // A personal non-expiring token (PAT) re-resolves daily
                    // so a Disconnect or replacement reaches live sessions
                    // within a day — unlike org statics, this is personal
                    // credential material the user can revoke.
                    token.expires_at.unwrap_or_else(|| {
                        state.services.clock.now_utc() + chrono::Duration::hours(24)
                    }),
                )),
                Err(error) => {
                    tracing::warn!(
                        %session_id,
                        provider = %provider,
                        code = error.code(),
                        "user connector credential could not be resolved for inject"
                    );
                    Err(format!(
                        "the user's connector credential could not be resolved ({})",
                        error.code()
                    ))
                }
            };
        }
        CredentialMintSource::Federated { connection_id, .. } => {
            let (token, expires_at) = mint_remote_connection_credential(
                state,
                session_id,
                connection_id,
                engram_core::types::integration::CredentialPurpose::api(),
            )
            .await
            .ok_or(BROKER_MINT_FAILED)?;
            return Ok((
                engram_core::traits::InjectHeader {
                    name: String::new(),
                    value: token,
                },
                expires_at,
            ));
        }
    };
    // The orchestrator mints a `Connection` entry of a provider with no local
    // engine. The entry holds no header template, so the header is rendered
    // here.
    if !state.integrations.has_local_provider(provider) {
        if git {
            let (token, expires_at) = mint_remote_connection_credential(
                state,
                session_id,
                connection_id,
                CredentialPurpose::api(),
            )
            .await
            .ok_or(BROKER_MINT_FAILED)?;
            return Ok((
                engram_core::traits::InjectHeader {
                    name: String::new(),
                    value: token,
                },
                expires_at,
            ));
        }
        return mint_remote_connection_inject_header(state, session_id, connection_id)
            .await
            .ok_or_else(|| BROKER_MINT_FAILED.to_string());
    }
    let engine = state
        .integrations
        .resolve(provider, &state.services.secrets)
        .await
        .ok_or_else(|| format!("the {provider} credentials are not configured"))?;
    // Scope the mint to this provider's caps; owner from a cap's `@owner/repo`.
    let scoped: Vec<engram_core::types::Capability> = caps
        .iter()
        .filter(|c| c.provider == *provider)
        .cloned()
        .collect();
    let owner = scoped
        .iter()
        .find_map(|c| c.resource.as_deref())
        .map(|r| r.split('/').next().unwrap_or(r).to_string());
    let hint = engram_core::traits::CredentialHint { owner };
    let cred = match engine.mint_credential(&scoped, &hint).await {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(provider, error = %e, "mint inject: minting failed; skipping injection");
            return Err(format!("minting failed: {e}"));
        }
    };
    let expires_at = cred.expires_at();
    if git {
        let raw = match cred {
            engram_core::traits::ScopedCredential::Basic { password, .. } => password,
            engram_core::traits::ScopedCredential::Bearer { token, .. } => token,
            engram_core::traits::ScopedCredential::AwsSts { .. } => {
                tracing::warn!(
                    provider,
                    "mint inject: credential has no raw token; skipping"
                );
                return Err("the credential has no raw token".into());
            }
        };
        return Ok((
            engram_core::traits::InjectHeader {
                name: String::new(),
                value: raw,
            },
            expires_at,
        ));
    }
    match engine.inject_header(&cred) {
        Some(h) => Ok((h, expires_at)),
        None => {
            tracing::warn!(
                provider,
                "mint inject: credential is not header-injectable (e.g. SigV4); skipping"
            );
            Err("the credential is not header-injectable".into())
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionBrokerRequest<'a> {
    session_id: String,
    connection_id: &'a str,
    purpose: engram_core::types::integration::CredentialPurpose,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionBrokerResponse {
    kind: String,
    token: String,
    expires_at: String,
}

/// How long a mint may take before the caller gives up.
///
/// A re-mint is awaited inside the per-entry single-flight guard, so every
/// other guest request for that credential waits behind it. Without a timeout a
/// hung orchestrator stalls them all until the TCP connection dies. Well above
/// a real mint (one STS exchange plus one IAM call).
const CONNECTION_BROKER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The shared HTTP client for credential minting.
///
/// One client, built once. `reqwest::Client` owns a connection pool, so a fresh
/// one per mint threw the pool away and paid a new TCP + TLS handshake on every
/// call — while holding the single-flight guard.
fn connection_broker_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        engram_tls::client_builder()
            .timeout(CONNECTION_BROKER_TIMEOUT)
            .build()
            .expect("the connection broker client builds from static settings")
    })
}

/// Ask the orchestrator's generic connection broker for a short-lived
/// credential. Provider-specific exchange stays behind that broker. The
/// credential travels only between host-side processes.
async fn mint_remote_connection_inject_header(
    state: &SharedState,
    session_id: SessionId,
    connection_id: &str,
) -> Option<(
    engram_core::traits::InjectHeader,
    chrono::DateTime<chrono::Utc>,
)> {
    let (token, expires_at) = mint_remote_connection_credential(
        state,
        session_id,
        connection_id,
        engram_core::types::integration::CredentialPurpose::api(),
    )
    .await?;
    Some((
        engram_core::traits::InjectHeader {
            name: "Authorization".into(),
            value: format!("Bearer {token}"),
        },
        expires_at,
    ))
}

/// Mint one raw connection credential for a fixed host-only use.
pub(crate) async fn mint_remote_connection_credential(
    state: &SharedState,
    session_id: SessionId,
    connection_id: &str,
    purpose: engram_core::types::integration::CredentialPurpose,
) -> Option<(String, chrono::DateTime<chrono::Utc>)> {
    let Some(broker) = state.integrations.remote() else {
        tracing::warn!(
            "connection credential mint requested but the orchestrator broker is not configured \
             (ENGRAM_ORCHESTRATOR_INTERNAL_URL, ENGRAM_CONNECTION_BROKER_BEARER)"
        );
        return None;
    };
    let response = match connection_broker_client()
        .post(broker.mint_url())
        .bearer_auth(broker.bearer())
        .json(&ConnectionBrokerRequest {
            session_id: session_id.to_string(),
            connection_id,
            purpose,
        })
        .send()
        .await
    {
        Ok(response) if response.status().is_success() => response,
        Ok(response) => {
            tracing::warn!(
                %session_id,
                connection_id,
                status = %response.status(),
                "connection credential broker rejected mint request"
            );
            return None;
        }
        Err(error) => {
            tracing::warn!(
                %session_id,
                connection_id,
                %error,
                "connection credential broker request failed"
            );
            return None;
        }
    };
    let payload = match response.json::<ConnectionBrokerResponse>().await {
        Ok(payload) => payload,
        Err(error) => {
            tracing::warn!(%session_id, %error, "connection credential broker returned an invalid response");
            return None;
        }
    };
    let expires_at = match payload.expires_at.parse::<chrono::DateTime<chrono::Utc>>() {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!(%session_id, %error, "connection credential broker returned an invalid expiry");
            return None;
        }
    };
    match payload.kind.as_str() {
        "bearer" => Some((payload.token, expires_at)),
        kind => {
            tracing::warn!(%session_id, kind, "connection broker returned an unsupported credential kind");
            None
        }
    }
}

/// Refresh an inject credential with the session's bound capabilities.
/// Metadata errors stop the refresh before any credential is minted.
pub(crate) async fn refresh_inject_header(
    state: &SharedState,
    session_id: SessionId,
    source: &CredentialMintSource,
    purpose: &CredentialPurpose,
) -> Result<Result<MintedHeader, String>, ApiError> {
    let caps = state
        .services
        .meta
        .get_session_capabilities(session_id)
        .await?;
    Ok(mint_inject_header(state, session_id, source, purpose, &caps).await)
}

#[cfg(test)]
mod capture_egress_tests {
    use engram_core::types::image::{NetworkDefault, NetworkPolicy, SecretMode};

    use super::assemble_capture_egress_policy;

    /// Ported from the host's retired `capture_egress_policy` (ADR 0080
    /// moved the posture decision coordinator-side): a deny-default
    /// policy that lists no hosts grants nothing, so the capture stays
    /// egress-less (the default for every non-opted-in image — "no
    /// [warm.network]" never reaches this builder at all).
    #[test]
    fn capture_egress_none_when_no_egress_granted() {
        assert!(
            assemble_capture_egress_policy(
                &NetworkPolicy {
                    default: NetworkDefault::Deny,
                    allow_hosts: vec![],
                    allow_host_patterns: vec![],
                },
                engram_core::SessionId::new(),
            )
            .is_none(),
            "deny-default with no hosts grants nothing → no policy",
        );
    }

    /// A `deny` default + declared hosts becomes a scoped allowlist policy
    /// (`allow_all = false`, SNI-filter only, no secrets/injects/observes),
    /// with placeholder identity for the host to stamp.
    #[test]
    fn capture_egress_scopes_declared_allowlist() {
        let policy = assemble_capture_egress_policy(
            &NetworkPolicy {
                default: NetworkDefault::Deny,
                allow_hosts: vec!["accounts.google.com".into()],
                allow_host_patterns: vec!["*.auth0.com".into()],
            },
            engram_core::SessionId::new(),
        )
        .expect("allowlist must produce a policy");

        assert!(!policy.allow_all);
        assert_eq!(policy.network_allow_hosts, vec!["accounts.google.com"]);
        assert_eq!(policy.network_allow_host_patterns, vec!["*.auth0.com"]);
        assert!(matches!(policy.secret_mode, SecretMode::Literal));
        assert!(policy.secrets.is_empty());
        assert!(policy.injects.is_empty());
        assert!(policy.observes.is_empty());
        // Identity half is a placeholder — the host stamps sandbox_id +
        // guest_ip at registration (the capture VM doesn't exist yet).
        assert!(policy.sandbox_id.0.is_nil());
        assert!(policy.guest_ip.is_unspecified());
    }

    /// An `allow` default becomes an allow-all policy (`allow_all = true`);
    /// the dev posture for an image whose warm boot needs unrestricted
    /// network.
    #[test]
    fn capture_egress_allow_all_for_allow_default() {
        let policy = assemble_capture_egress_policy(
            &NetworkPolicy {
                default: NetworkDefault::Allow,
                allow_hosts: vec![],
                allow_host_patterns: vec![],
            },
            engram_core::SessionId::new(),
        )
        .expect("allow-default must produce a policy");
        assert!(policy.allow_all, "default=allow → allow_all");
    }

    /// ADR 0084 P1b: the synthetic session id must be a pure function of
    /// `job_id` — stable across every claim of the same job (a reassign
    /// bumps `epoch`, not `job_id`), and distinct across different jobs
    /// (otherwise two unrelated captures would collide on one egress
    /// registry entry).
    #[test]
    fn synthetic_capture_session_id_is_deterministic_and_distinct() {
        let job_a = engram_core::types::CaptureJobId::new();
        let job_b = engram_core::types::CaptureJobId::new();
        assert_eq!(
            super::synthetic_capture_session_id(job_a),
            super::synthetic_capture_session_id(job_a),
            "same job_id must derive the same session_id every time",
        );
        assert_ne!(
            super::synthetic_capture_session_id(job_a),
            super::synthetic_capture_session_id(job_b),
            "distinct job_ids must derive distinct session_ids",
        );
    }
}

#[cfg(test)]
pub(crate) mod credential_tests {
    use super::*;
    use engram_core::traits::{Clock, CredentialHint, Integration, ScopedCredential};
    use engram_core::types::integration::{IntegrationInject, IntegrationPolicy};
    use engram_core::types::{Capability, Session, SessionMode, SessionState};
    use engram_core::MetadataStore;
    use engram_sim::{SimClock, SimEntropy, SimMetadataStore};
    use parking_lot::Mutex;
    use std::sync::Arc;

    pub(crate) fn fixture() -> (
        SharedState,
        Arc<SimMetadataStore>,
        Session,
        tempfile::TempDir,
    ) {
        let clock = SimClock::new();
        let entropy = Arc::new(SimEntropy::seeded(71));
        let meta = SimMetadataStore::new(clock.clone(), entropy.clone());
        let session = Session {
            id: SessionId::from(uuid::Uuid::from_u128(71)),
            status: SessionState::Queued,
            host_id: None,
            sandbox_id: None,
            image: "test/credential-scope:v1".into(),
            mode: SessionMode::DevVm,
            created_at: clock.now_utc(),
            last_active_at: clock.now_utc(),
            last_event_at: None,
            park_rung: 0,
            parked_at: None,
            suggested_title: None,
            labels: Default::default(),
        };
        let (mut state, _, dir) = crate::state::tests::build_state_for_session(session.clone());
        let app = Arc::get_mut(&mut state).unwrap();
        app.services.meta = meta.clone();
        app.services.clock = clock.clone();
        app.services.entropy = entropy;
        app.boot_bundles = Arc::new(crate::boot_bundle::BootBundleCache::new(clock));
        (state, meta, session, dir)
    }

    #[tokio::test(start_paused = true)]
    async fn missing_guest_identity_is_terminal_for_a_created_session_with_managed_denies() {
        let (state, _meta, session, _dir) = fixture();
        // The host lost the sandbox after restore. Its route still exists.
        let sandbox = SandboxId::from(uuid::Uuid::from_u128(72));
        let host = state.host_registry.host_ids()[0];
        state.host_registry.record_sandbox_owner(sandbox, host);
        let fence = SessionFence::new(session.id, 1);
        let network = Default::default();
        let assemble = |managed_deny| {
            assemble_egress_policy(
                &state,
                session.id,
                sandbox,
                fence,
                &network,
                ResolvedEgressPolicy {
                    managed_deny,
                    ..Default::default()
                },
            )
        };
        assert!(matches!(assemble(None).await, Ok(None)));
        assert_eq!(state.host_registry.host_of(sandbox), Some(host));
        let deny =
            engram_core::types::managed_deny::ManagedDenyPolicy::new(1, ["managed.example".into()])
                .unwrap();
        assert!(matches!(
            assemble(Some(deny)).await,
            Err(BootError::Started(ApiError::BadRequest(_)))
        ));
        assert_eq!(state.host_registry.host_of(sandbox), None);
    }

    #[derive(Default)]
    struct RecordingMint(Mutex<Vec<Vec<Capability>>>);

    #[async_trait::async_trait]
    impl Integration for RecordingMint {
        fn provider(&self) -> &str {
            "github"
        }

        async fn mint_credential(
            &self,
            caps: &[Capability],
            _: &CredentialHint,
        ) -> Result<ScopedCredential, engram_core::error::IntegrationError> {
            self.0.lock().push(caps.to_vec());
            Ok(ScopedCredential::Bearer {
                token: "minted-token".into(),
                expires_at: chrono::DateTime::from_timestamp(1_800_000_000, 0).unwrap(),
            })
        }
    }

    fn mint_source() -> CredentialMintSource {
        CredentialMintSource::Connection {
            connection_id: "test-connection".into(),
            provider: "github".into(),
        }
    }

    fn policy() -> IntegrationPolicy {
        serde_json::from_value(serde_json::json!({
            "injects": [
                {
                    "hosts": ["api.github.com"], "header_name": "Authorization",
                    "header_template": "Bearer {}", "mint_source": mint_source()
                },
                {
                    "hosts": ["static.example.com"], "header_name": "X-Api-Key",
                    "header_template": "{}", "secret_ref": "static-key"
                }
            ]
        }))
        .unwrap()
    }

    fn install_mint(state: &mut SharedState) -> Arc<RecordingMint> {
        let mint = Arc::new(RecordingMint::default());
        let app = Arc::get_mut(state).unwrap();
        app.integrations = crate::integrations::IntegrationBroker::with(mint.clone());
        app.services.secrets = Arc::new(engram_secrets_dev::InMemorySecretStore::with_secrets([(
            "static-key",
            "static-token",
        )]));
        mint
    }

    #[tokio::test(start_paused = true)]
    async fn capability_read_failure_stops_boot_and_refresh_mints() {
        let (mut state, meta, session, _dir) = fixture();
        let mint = install_mint(&mut state);
        meta.set_outage(true);
        assert!(matches!(
            resolve_inject_entries(&state, session.id, Some(&policy()), &session.image).await,
            Err(ApiError::Internal(_))
        ));
        assert!(matches!(
            refresh_inject_header(
                &state,
                session.id,
                &mint_source(),
                &CredentialPurpose::api()
            )
            .await,
            Err(ApiError::Internal(_))
        ));
        assert!(mint.0.lock().is_empty());

        meta.set_outage(false);
        let entries = resolve_inject_entries(&state, session.id, Some(&policy()), &session.image)
            .await
            .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].secret, "Bearer minted-token");
        assert_eq!(entries[1].secret, "static-token");
        let (header, _) = refresh_inject_header(
            &state,
            session.id,
            &mint_source(),
            &CredentialPurpose::api(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(header.value, entries[0].secret);
        assert_eq!(
            mint.0.lock().as_slice(),
            &[Vec::<Capability>::new(), Vec::new()]
        );
    }

    /// A session's `session_value` entries resolve from its sealed row, and every
    /// resolve (the first boot, a resume, or a teleport, on this coordinator
    /// or another one with the same KEK) gives the same entries.
    #[tokio::test]
    async fn session_values_resolve_from_the_sealed_row() {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let state = crate::test_support::sim_state(meta.clone(), clock.clone());
        let policy = IntegrationPolicy {
            injects: vec![IntegrationInject {
                hosts: vec!["git.example.test".into()],
                header_name: "Authorization".into(),
                header_template: "{}".into(),
                secret_ref: String::new(),
                mint_source: None,
                session_value: Some("GIT_AUTH".into()),
                methods: Vec::new(),
                path_globs: Vec::new(),
                graphql_operation: String::new(),
                graphql_field: String::new(),
            }],
            network: engram_core::types::image::NetworkPolicy {
                allow_hosts: vec!["git.example.test".into()],
                ..Default::default()
            },
            ..Default::default()
        };
        let mut secrets = Some(HashMap::from([(
            "GIT_AUTH".to_string(),
            "Basic dXNlcjp0MQ==".to_string(),
        )]));
        let values = crate::session_credentials::take(Some(&policy), &mut secrets).unwrap();
        let session = SessionId::from(uuid::Uuid::from_u128(11));

        // Before the row exists, a policy that names a value stops the boot.
        assert!(matches!(
            resolve_inject_entries(&state, session, Some(&policy), "test/image:v1").await,
            Err(ApiError::Internal(_))
        ));

        let sealed = crate::session_credentials::seal(&state, session, &values.unwrap())
            .await
            .unwrap();
        assert!(!sealed
            .ciphertext
            .windows(b"dXNlcjp0MQ==".len())
            .any(|w| w == b"dXNlcjp0MQ=="));
        let write_set =
            |session_id: SessionId, sealed: engram_core::types::registry::SessionSecrets| {
                engram_core::traits::SessionCreateWriteSet {
                    managed_boot_selection: None,
                    managed_initial_prompt: None,
                    managed_creation: None,
                    mcp_policy: None,
                    session_id,
                    spec: engram_core::types::SessionSpec {
                        image: "test/image:v1".into(),
                        mode: Default::default(),
                    },
                    mem_budget_mib: 1024,
                    cpu_budget_vcpus: 1,
                    sealed_secrets: None,
                    sealed_credential_values: Some(sealed),
                    capabilities: Vec::new(),
                    integration_policy_json: Some(serde_json::to_string(&policy).unwrap()),
                    runtime_spec: engram_core::types::runtime_spec::RuntimeSpec::new(
                        Vec::new(),
                        None,
                        None,
                        Vec::new(),
                    ),
                    oauth_binding: None,
                    labels: Default::default(),
                }
            };
        meta.reserve_and_persist_create(write_set(session, sealed.clone()), &[], 0)
            .await
            .unwrap();

        // The row is bound to its session: the same bytes stored under
        // another session's id do not open.
        let other = SessionId::from(uuid::Uuid::from_u128(12));
        let copied = engram_core::types::registry::SessionSecrets {
            session_id: other,
            ..sealed
        };
        meta.reserve_and_persist_create(write_set(other, copied), &[], 0)
            .await
            .unwrap();
        assert!(matches!(
            crate::session_credentials::load(&state, other).await,
            Err(ApiError::Internal(_))
        ));
        assert!(matches!(
            resolve_inject_entries(&state, other, Some(&policy), "test/image:v1").await,
            Err(ApiError::Internal(_))
        ));

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert_eq!(
            entries,
            vec![engram_core::types::egress::EgressInjectEntry {
                secret: "Basic dXNlcjp0MQ==".into(),
                header_name: "Authorization".into(),
                header_template: "{}".into(),
                allow_hosts: vec!["git.example.test".into()],
                allow_host_patterns: Vec::new(),
                methods: Vec::new(),
                path_globs: Vec::new(),
                graphql_operation: String::new(),
                graphql_field: String::new(),
                mint_source: None,
                expires_at: None,
                purpose: CredentialPurpose::api(),
            }]
        );

        // A second coordinator (fresh state, same store and KEK) rebuilds
        // the same entries from the persisted policy.
        let restarted = crate::test_support::sim_state(meta.clone(), clock.clone());
        let persisted = crate::api::sessions::load_session_policy(&restarted, session)
            .await
            .unwrap();
        assert_eq!(persisted.as_ref(), Some(&policy));
        assert_eq!(
            resolve_inject_entries(&restarted, session, persisted.as_ref(), "test/image:v1")
                .await
                .unwrap(),
            entries
        );

        // Once the session ends, its values are gone.
        meta.transition_session(
            session,
            engram_core::types::session::SessionState::Failed,
            engram_core::types::session::BindingDisposition::Detach,
        )
        .await
        .unwrap();
        assert!(matches!(
            resolve_inject_entries(&state, session, Some(&policy), "test/image:v1").await,
            Err(ApiError::Internal(_))
        ));
    }

    use crate::test_support::{FakeConnectionBroker, FAKE_BROKER_BEARER, FAKE_BROKER_EXPIRY};

    const SESSION: u128 = 7;

    fn state_with(integrations: crate::integrations::IntegrationBroker) -> SharedState {
        let clock = engram_sim::ManualClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(1)),
        );
        let mut state = crate::test_support::sim_state(meta, clock);
        Arc::get_mut(&mut state).unwrap().integrations = integrations;
        state
    }

    fn policy_with(
        source: &CredentialMintSource,
        header_name: &str,
        header_template: &str,
    ) -> IntegrationPolicy {
        IntegrationPolicy {
            injects: vec![IntegrationInject {
                hosts: vec!["api.example.com".into()],
                header_name: header_name.into(),
                header_template: header_template.into(),
                secret_ref: String::new(),
                mint_source: Some(source.clone()),
                session_value: None,
                methods: vec![],
                path_globs: vec![],
                graphql_operation: String::new(),
                graphql_field: String::new(),
            }],
            ..Default::default()
        }
    }

    fn api_mint_request(connection_id: &str) -> crate::test_support::FakeBrokerRequest {
        crate::test_support::FakeBrokerRequest {
            authorization: format!("Bearer {FAKE_BROKER_BEARER}"),
            body: serde_json::json!({
                "sessionId": SessionId::from(uuid::Uuid::from_u128(SESSION)).to_string(),
                "connectionId": connection_id,
                "purpose": "api",
            }),
        }
    }

    #[tokio::test]
    async fn federated_source_gets_the_raw_token_and_keeps_the_policy_header() {
        let broker = FakeConnectionBroker::start().await;
        let state = state_with(broker.integrations());
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        let source = CredentialMintSource::Federated {
            connection_id: "conn-entra".into(),
            provider: "entra_graph".into(),
        };
        let policy = policy_with(&source, "X-Api-Token", "Token {}");

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].secret, "tok-1");
        assert_eq!(entries[0].header_name, "X-Api-Token");
        assert_eq!(entries[0].header_template, "Token {}");
        assert_eq!(entries[0].mint_source, Some(source.clone()));
        assert_eq!(
            entries[0].expires_at,
            Some(
                FAKE_BROKER_EXPIRY
                    .parse::<chrono::DateTime<chrono::Utc>>()
                    .unwrap()
            )
        );

        // A refresh supplies a new raw token; the proxy keeps the template.
        let (header, expires_at) =
            refresh_inject_header(&state, session, &source, &CredentialPurpose::api())
                .await
                .unwrap()
                .unwrap();
        assert_eq!(header.name, "");
        assert_eq!(header.value, "tok-2");
        assert_eq!(
            expires_at,
            FAKE_BROKER_EXPIRY
                .parse::<chrono::DateTime<chrono::Utc>>()
                .unwrap()
        );

        assert_eq!(
            broker.requests(),
            vec![
                api_mint_request("conn-entra"),
                api_mint_request("conn-entra")
            ]
        );
    }

    /// A `Connection` entry for a provider the orchestrator mints has no
    /// template, so boot and refresh both give the rendered header.
    #[tokio::test]
    async fn connection_source_without_a_local_engine_gets_a_rendered_bearer_header() {
        let broker = FakeConnectionBroker::start().await;
        let state = state_with(broker.integrations());
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        let source = CredentialMintSource::Connection {
            connection_id: "conn-gcp".into(),
            provider: "gcp".into(),
        };
        let policy = policy_with(&source, "", "");

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].secret, "Bearer tok-1");
        assert_eq!(entries[0].header_name, "Authorization");
        assert_eq!(entries[0].header_template, "{}");

        let (header, _) =
            refresh_inject_header(&state, session, &source, &CredentialPurpose::api())
                .await
                .unwrap()
                .unwrap();
        assert_eq!(header.name, "Authorization");
        assert_eq!(header.value, "Bearer tok-2");

        assert_eq!(
            broker.requests(),
            vec![api_mint_request("conn-gcp"), api_mint_request("conn-gcp")]
        );
    }

    #[tokio::test]
    async fn a_provider_with_a_mint_kind_never_reaches_the_orchestrator_broker() {
        let broker = FakeConnectionBroker::start().await;
        // `github` has a mint kind and no configured secret.
        let state = state_with(broker.integrations());
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        let source = CredentialMintSource::Connection {
            connection_id: "conn-github".into(),
            provider: "github".into(),
        };
        let policy = policy_with(&source, "", "");

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert!(entries.is_empty());
        assert!(
            refresh_inject_header(&state, session, &source, &CredentialPurpose::api())
                .await
                .unwrap()
                .is_err()
        );
        assert!(broker.requests().is_empty());
    }

    #[tokio::test]
    async fn a_remote_mint_without_a_configured_broker_gives_no_entry() {
        let state = state_with(crate::integrations::IntegrationBroker::new());
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        for source in [
            CredentialMintSource::Federated {
                connection_id: "conn-entra".into(),
                provider: "entra_graph".into(),
            },
            CredentialMintSource::Connection {
                connection_id: "conn-gcp".into(),
                provider: "gcp".into(),
            },
        ] {
            let policy = policy_with(&source, "Authorization", "Bearer {}");
            // No entry means the upstream host stays unreachable.
            assert!(
                resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
                    .await
                    .unwrap()
                    .is_empty()
            );
            assert!(
                refresh_inject_header(&state, session, &source, &CredentialPurpose::api())
                    .await
                    .unwrap()
                    .is_err()
            );
        }
    }

    fn github_connection() -> CredentialMintSource {
        CredentialMintSource::Connection {
            connection_id: "github-default".into(),
            provider: "github".into(),
        }
    }

    fn api_entry(mint_source: Option<CredentialMintSource>, secret_ref: &str) -> IntegrationInject {
        IntegrationInject {
            hosts: vec!["api.github.com".into()],
            header_name: "Authorization".into(),
            header_template: "Bearer {}".into(),
            secret_ref: secret_ref.into(),
            mint_source,
            session_value: None,
            methods: vec!["GET".into()],
            path_globs: vec!["/repos/*".into()],
            graphql_operation: String::new(),
            graphql_field: String::new(),
        }
    }

    /// A stored policy with `injects` whose network reaches the git host.
    fn reaching_github(injects: Vec<IntegrationInject>) -> IntegrationPolicy {
        IntegrationPolicy {
            injects,
            network: engram_core::types::image::NetworkPolicy {
                default: engram_core::types::image::NetworkDefault::Deny,
                allow_hosts: vec!["api.github.com".into(), "github.com".into()],
                allow_host_patterns: vec![],
            },
            ..Default::default()
        }
    }

    fn broker() -> crate::integrations::IntegrationBroker {
        crate::integrations::IntegrationBroker::new()
    }

    /// Each kind of API credential gets one git host twin with the same
    /// source, rendered as git's Basic form, on every path of the host.
    #[test]
    fn every_api_credential_kind_gets_a_git_host_twin() {
        let user = CredentialMintSource::OauthUser {
            user_id: "u1".into(),
            connection_id: "github-default".into(),
            provider: "github".into(),
        };
        let connector = CredentialMintSource::OauthConnector {
            connection_id: "github-default".into(),
            provider: "github".into(),
        };
        let federated = CredentialMintSource::Federated {
            connection_id: "github-default".into(),
            provider: "github".into(),
        };
        for (source, secret_ref) in [
            (Some(github_connection()), ""),
            (Some(user), ""),
            (Some(connector), ""),
            (Some(federated), ""),
            (None, "github-pat"),
        ] {
            let mut graphql = api_entry(source.clone(), secret_ref);
            graphql.graphql_operation = "query".into();
            graphql.graphql_field = "viewer".into();
            let policy = reaching_github(vec![api_entry(source.clone(), secret_ref), graphql]);
            let twins = git_twins(&broker(), Some(&policy));
            assert_eq!(
                twins,
                vec![IntegrationInject {
                    hosts: vec!["github.com".into()],
                    header_name: "Authorization".into(),
                    header_template: "Basic {basic:x-access-token}".into(),
                    secret_ref: secret_ref.into(),
                    mint_source: source,
                    session_value: None,
                    methods: vec![],
                    path_globs: vec![],
                    graphql_operation: String::new(),
                    graphql_field: String::new(),
                }],
                "one twin per credential source"
            );
        }
    }

    /// No API entry, or a network policy that does not reach the git host,
    /// gives no twin: the session's reach does not change.
    #[test]
    fn no_api_credential_or_no_reach_means_no_twin() {
        let linear = IntegrationInject {
            hosts: vec!["api.linear.app".into()],
            ..api_entry(Some(github_connection()), "")
        };
        assert!(git_twins(&broker(), Some(&reaching_github(vec![linear]))).is_empty());
        assert!(git_twins(&broker(), None).is_empty());
        let mut no_reach = reaching_github(vec![api_entry(Some(github_connection()), "")]);
        no_reach.network.allow_hosts = vec!["api.github.com".into()];
        no_reach.network.allow_host_patterns = vec!["*.github.com".into()];
        assert!(git_twins(&broker(), Some(&no_reach)).is_empty());
        no_reach.network.default = engram_core::types::image::NetworkDefault::Allow;
        assert_eq!(git_twins(&broker(), Some(&no_reach)).len(), 1);
    }

    #[test]
    fn managed_deny_blocks_git_injection_and_refresh_even_when_the_network_allows_the_host() {
        use engram_core::types::managed_deny::{retain_in_policy_json, ManagedDenyPolicy};

        let broker = broker();
        let source = github_connection();
        let explicit = reaching_github(vec![api_entry(Some(source.clone()), "")]);
        let mut default_allow = explicit.clone();
        default_allow.network.default = engram_core::types::image::NetworkDefault::Allow;
        default_allow.network.allow_hosts.clear();
        let deny = ManagedDenyPolicy::new(1, ["GITHUB.COM.".into()]).unwrap();
        for policy in [explicit, default_allow] {
            let holds = |policy: &IntegrationPolicy, purpose| {
                policy_holds_source(&broker, Some(policy), &source, &purpose)
            };
            assert_eq!(git_twins(&broker, Some(&policy)).len(), 1);
            assert!(holds(&policy, CredentialPurpose::git()));

            let stored = serde_json::to_string(&policy).unwrap();
            let retained = retain_in_policy_json(Some(&stored), &deny).unwrap();
            let managed = IntegrationPolicy::parse(&retained).unwrap().unwrap();
            assert!(git_twins(&broker, Some(&managed)).is_empty());
            assert!(!holds(&managed, CredentialPurpose::git()));
            assert!(holds(&managed, CredentialPurpose::api()));
        }
    }

    /// A stored entry that sets `Authorization` on every request to the git
    /// host leaves no twin; one that covers only some requests keeps the twin
    /// (the proxy lets the stored entry win where it matches). The first of
    /// two API credentials gets the twin. A session value on the API host is
    /// a whole header value, so it gets no twin.
    #[test]
    fn the_twin_is_the_only_authorization_on_the_git_host() {
        let session_value = |hosts: &[&str]| IntegrationInject {
            hosts: hosts.iter().map(|h| h.to_string()).collect(),
            header_template: "{}".into(),
            session_value: Some("GIT_AUTH".into()),
            methods: vec![],
            path_globs: vec![],
            ..api_entry(None, "")
        };
        let api = api_entry(Some(github_connection()), "");

        let own_git_value = reaching_github(vec![api.clone(), session_value(&["github.com"])]);
        assert!(git_twins(&broker(), Some(&own_git_value)).is_empty());
        let push_only = reaching_github(vec![
            api.clone(),
            IntegrationInject {
                methods: vec!["POST".into()],
                path_globs: vec!["/*/git-receive-pack".into()],
                ..session_value(&["github.com"])
            },
        ]);
        assert_eq!(git_twins(&broker(), Some(&push_only)).len(), 1);
        let other_header = reaching_github(vec![
            api.clone(),
            IntegrationInject {
                header_name: "X-Trace".into(),
                ..session_value(&["github.com"])
            },
        ]);
        assert_eq!(git_twins(&broker(), Some(&other_header)).len(), 1);

        let api_value = reaching_github(vec![session_value(&["api.github.com"])]);
        assert!(git_twins(&broker(), Some(&api_value)).is_empty());

        let two = reaching_github(vec![api, api_entry(None, "github-pat")]);
        let twins = git_twins(&broker(), Some(&two));
        assert_eq!(twins.len(), 1);
        assert_eq!(twins[0].mint_source, Some(github_connection()));
    }

    /// Every API entry of one source shares one mint in one build.
    #[tokio::test]
    async fn one_build_mints_each_source_once() {
        let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github("ghs_test"));
        let mut integrations = broker();
        integrations.register(forge.clone());
        let state = state_with(integrations);
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        let mut graphql = api_entry(Some(github_connection()), "");
        graphql.graphql_operation = "query".into();
        graphql.graphql_field = "viewer".into();
        let policy = reaching_github(vec![
            api_entry(Some(github_connection()), ""),
            graphql,
            api_entry(Some(github_connection()), ""),
        ]);
        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert_eq!(entries.len(), 4, "three API entries and the git host entry");
        assert_eq!(forge.recorded_mint_caps().len(), 1);
    }

    /// The twin starts with no credential and already stale, so boot and
    /// resume make no mint call for it; the proxy's first request mints it
    /// through the refresh route, as the raw token.
    #[tokio::test]
    async fn the_git_twin_mints_on_first_use_not_at_boot() {
        let forge = Arc::new(engram_git_dev::StaticGitHubIntegration::github("ghs_test"));
        let mut integrations = broker();
        integrations.register(forge.clone());
        let state = state_with(integrations);
        let session = SessionId::from(uuid::Uuid::from_u128(SESSION));
        let policy = reaching_github(vec![api_entry(Some(github_connection()), "")]);

        let entries = resolve_inject_entries(&state, session, Some(&policy), "test/image:v1")
            .await
            .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(
            forge.recorded_mint_caps().len(),
            1,
            "only the API entry mints"
        );
        let twin = &entries[1];
        assert_eq!(twin.allow_hosts, vec!["github.com"]);
        assert!(twin.secret.is_empty());
        assert_eq!(twin.expires_at, Some(state.services.clock.now_utc()));
        assert_eq!(twin.purpose, CredentialPurpose::git());

        let (header, _) = refresh_inject_header(
            &state,
            session,
            &github_connection(),
            &CredentialPurpose::git(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(header.value, "ghs_test");
    }

    /// The refresh route mints only a source the stored policy holds for the
    /// purpose: the git purpose needs the derived twin.
    #[test]
    fn the_refresh_check_accepts_the_twin_and_refuses_anything_else() {
        let policy = reaching_github(vec![api_entry(Some(github_connection()), "")]);
        let holds = |source: &CredentialMintSource, purpose: CredentialPurpose| {
            policy_holds_source(&broker(), Some(&policy), source, &purpose)
        };
        assert!(holds(&github_connection(), CredentialPurpose::git()));
        assert!(holds(&github_connection(), CredentialPurpose::api()));
        let other = CredentialMintSource::Connection {
            connection_id: "other".into(),
            provider: "github".into(),
        };
        assert!(!holds(&other, CredentialPurpose::git()));
        assert!(!holds(&other, CredentialPurpose::api()));
        let mut no_reach = policy.clone();
        no_reach.network.allow_hosts = vec!["api.github.com".into()];
        assert!(!policy_holds_source(
            &broker(),
            Some(&no_reach),
            &github_connection(),
            &CredentialPurpose::git()
        ));
        assert!(!policy_holds_source(
            &broker(),
            None,
            &github_connection(),
            &CredentialPurpose::api()
        ));
    }
}
