//! Image capture reserves empty drive slots. Cold recovery overlays resolved mounts.
//! A memory resume keeps the drives pinned by the snapshot.
const DEFAULT_DISK_GIB: u32 = 20;
use engram_core::types::{
    image::ImageConfig,
    sandbox::{AuxRoDrive, SandboxSpec},
};
#[cfg(feature = "durability")]
use {
    crate::{error::ApiError, state::SharedState},
    engram_core::Session,
};

/// Image capture leaves reserved slots empty. Disk recovery overlays the session's mounts.
pub(crate) fn capture_boot_spec(
    image_uri: &str,
    config: &ImageConfig,
    rootfs_manifest: Option<engram_core::types::manifest::ManifestRef>,
    // ADR 0057: network is no longer on the manifest. The caller supplies it —
    // base-snapshot capture uses allow-all (a trusted, ephemeral build step;
    // every session that later restores the snapshot gets its own policy
    // network), disk-only recovery passes the session's persisted policy network.
    network: engram_core::types::image::NetworkPolicy,
) -> SandboxSpec {
    use engram_core::types::sandbox::{CpuLimit, DiskLimit, MemoryLimit};

    let vcpus = config.resolved_vcpus();
    let memory_mib = config.resolved_memory_mib();
    let disk_gib = config
        .resources
        .suggested_disk_gib
        .unwrap_or(DEFAULT_DISK_GIB);
    // ADR 0112: swap is opt-in per image; 0 stays `None` so backends
    // and old sidecars see "no swap device" identically.
    let swap_mib = config.resolved_swap_mib();

    // ADR 0055: capture reserves a fixed pool of dynamic-mount slots, each
    // carrying the sentinel. Per-session creates `patch_drive` the selected
    // skills into slots in the paused restore window; the cold-boot flavor
    // instead overlays real shas pre-create (`overlay_slots`) — a fresh
    // create attaches `Some(sha)` drives verbatim.
    let aux_ro_drives = (0..AuxRoDrive::RESERVED_SLOTS)
        .map(AuxRoDrive::reserved_slot)
        .collect();

    SandboxSpec {
        image: image_uri.to_string(),
        rootfs_source: None,
        image_uri: Some(image_uri.to_string()),
        rootfs_manifest,
        cpu: CpuLimit { vcpus },
        memory: MemoryLimit {
            max_mib: memory_mib,
        },
        disk: DiskLimit { max_gib: disk_gib },
        ttl: None,
        env: config.env.clone(),
        workdir: None,
        network,
        aux_ro_drives,
        swap_mib: (swap_mib > 0).then_some(swap_mib),
        swap_source: None,
        swap_manifest: None,
    }
}

#[cfg(feature = "durability")]
fn overlay_slots(spec: &mut SandboxSpec, mounts: &[AuxRoDrive]) {
    let by_id: std::collections::HashMap<_, _> =
        mounts.iter().map(|m| (m.drive_id.as_str(), m)).collect();
    for slot in &mut spec.aux_ro_drives {
        if let Some(planned) = by_id.get(slot.drive_id.as_str()) {
            *slot = (*planned).clone();
        }
    }
}

/// A process cannot start from a reserved slot with no content.
#[cfg(feature = "durability")]
pub(crate) fn check_argv_slot_agreement(
    argv: &[String],
    drives: &[AuxRoDrive],
) -> Result<(), String> {
    for arg in argv {
        for slot in 0..AuxRoDrive::RESERVED_SLOTS {
            let mount = AuxRoDrive::slot_guest_mount(slot);
            let prefix = format!("{}/", mount.display());
            if !arg.starts_with(&prefix) {
                continue;
            }
            let id = AuxRoDrive::slot_drive_id(slot);
            let backed = drives
                .iter()
                .any(|d| d.drive_id == id && d.sha256.is_some());
            if !backed {
                return Err(format!(
                    "argv element `{arg}` points into slot {slot} (`{}`) but the spec \
                     carries no content for drive `{id}` — the guest could never exec it",
                    mount.display(),
                ));
            }
        }
    }
    Ok(())
}

/// A missing image is permanent. Store failures leave the recovery retryable.
#[cfg(feature = "durability")]
pub(crate) async fn materialize_cold_boot(
    state: &SharedState,
    session: &Session,
) -> Result<Option<SandboxSpec>, ApiError> {
    let enabled = match state.services.meta.get_enabled_image(&session.image).await {
        Ok(Some(row)) => row,
        Ok(None) => {
            tracing::warn!(
                session_id = %session.id,
                image = %session.image,
                "cold-boot materialize: image is not enabled; disk-only recovery unavailable",
            );
            return Ok(None);
        }
        Err(e) => {
            return Err(ApiError::Internal(format!(
                "cold-boot materialize: enabled-image lookup for {} failed (retryable): {e}",
                session.id
            )));
        }
    };
    // ADR 0080: the row carries the config as typed JSONB — no TOML parse.
    let config = enabled.effective_config();
    // ADR 0057: disk-only recovery rebuilds the session's own egress network
    // from its persisted policy (the image config carries no network). The
    // harness egress was merged into that policy at create (ADR 0063
    // addendum) — re-read, never re-merged.
    let network = match state
        .services
        .meta
        .get_session_integration_policy(session.id)
        .await
    {
        Ok(Some(json)) => engram_core::types::IntegrationPolicy::parse(&json)
            .ok()
            .flatten()
            .map(|p| p.network)
            .unwrap_or_default(),
        _ => Default::default(),
    };

    let plan = crate::workload::mounts::slot_plan_for_session(state, session).await?;
    let mut spec = capture_boot_spec(&session.image, &config, None, network);
    overlay_slots(&mut spec, &plan.mounts);

    if let Some(exec) = &plan.executable {
        let agreement = check_argv_slot_agreement(std::slice::from_ref(exec), &spec.aux_ro_drives);
        engram_core::invariant!(
            agreement.is_ok(),
            "cold-boot spec for {} violates argv-slot agreement: {}",
            session.id,
            agreement.unwrap_err(),
        );
    }
    Ok(Some(spec))
}

/// The `(memory_mib, vcpus)` a resume, a queued resume, or a move of
/// `session` reserves: the budget the session records
/// (`MetadataStore::session_budget`). That budget is the size of the VM
/// its snapshot restores and the figure the host accounting holds for the
/// session. The image's current config decides only for a session with no
/// recorded budget: a config that changed after the create does not
/// resize the VM. `None` when neither source resolves; the caller then
/// places without a capacity check.
#[cfg(feature = "durability")]
pub(crate) async fn resolve_resume_budget(
    meta: &std::sync::Arc<dyn engram_core::traits::MetadataStore>,
    session: &Session,
) -> Option<(u32, u32)> {
    match meta.session_budget(session.id).await {
        Ok(Some((mem_mib, vcpus))) => {
            if let (Ok(mem_mib), Ok(vcpus)) = (u32::try_from(mem_mib), u32::try_from(vcpus)) {
                return Some((mem_mib, vcpus));
            }
        }
        Ok(None) => {}
        Err(e) => {
            tracing::warn!(session_id = %session.id, error = %e,
                "session budget lookup failed; the image config decides the resume budget");
        }
    }
    match meta.get_enabled_image(&session.image).await {
        Ok(Some(row)) => {
            let config = row.effective_config();
            Some((config.resolved_memory_mib(), config.resolved_vcpus()))
        }
        Ok(None) => None,
        Err(e) => {
            tracing::warn!(session_id = %session.id, error = %e,
                "resume-budget lookup failed; placement falls back to capacity-soft");
            None
        }
    }
}

#[cfg(test)]
#[cfg(feature = "durability")]
mod tests {
    use super::*;
    use crate::workload::mounts::assemble;

    fn sentinel_spec() -> SandboxSpec {
        capture_boot_spec(
            "ghcr.io/example/img:latest",
            &ImageConfig::default(),
            None,
            Default::default(),
        )
    }

    fn slot_mount(slot: usize, sha: &str) -> AuxRoDrive {
        AuxRoDrive {
            drive_id: AuxRoDrive::slot_drive_id(slot),
            guest_mount: AuxRoDrive::slot_guest_mount(slot),
            fs_type: "squashfs".into(),
            sha256: Some(sha.to_string()),
        }
    }

    fn harness_exec() -> String {
        format!(
            "{}/claude/bin/harness",
            AuxRoDrive::slot_guest_mount(AuxRoDrive::HARNESS_SLOT_INDEX).display()
        )
    }

    /// The 2026-08-12 incident regression, pinned at the spec level: the
    /// pre-ADR-0116 cold-boot spec (sentinel slots only) FAILS argv-slot
    /// agreement for a harness exec; the materialized overlay passes.
    #[test]
    fn cold_boot_overlay_fixes_the_sentinel_harness_wedge() {
        let mut spec = sentinel_spec();
        assert_eq!(spec.aux_ro_drives.len(), AuxRoDrive::RESERVED_SLOTS);
        let exec = vec![harness_exec()];

        // The old shape: every slot sentinel — the wedge.
        assert!(check_argv_slot_agreement(&exec, &spec.aux_ro_drives).is_err());

        let plan = assemble(
            Some(slot_mount(AuxRoDrive::HARNESS_SLOT_INDEX, "sha_harness")),
            None,
            Some(slot_mount(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX, "sha_tools")),
            vec![slot_mount(AuxRoDrive::FIRST_SKILL_SLOT_INDEX, "sha_skill")],
        );
        overlay_slots(&mut spec, &plan);

        assert!(check_argv_slot_agreement(&exec, &spec.aux_ro_drives).is_ok());
        // Slot pool shape is preserved: same count, same drive ids.
        assert_eq!(spec.aux_ro_drives.len(), AuxRoDrive::RESERVED_SLOTS);
        for (i, d) in spec.aux_ro_drives.iter().enumerate() {
            assert_eq!(d.drive_id, AuxRoDrive::slot_drive_id(i));
        }
        // Planned slots carry content; unplanned slots keep the sentinel.
        let sha_of = |i: usize| spec.aux_ro_drives[i].sha256.clone();
        assert_eq!(
            sha_of(AuxRoDrive::HARNESS_SLOT_INDEX).as_deref(),
            Some("sha_harness")
        );
        assert_eq!(
            sha_of(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX).as_deref(),
            Some("sha_tools")
        );
        assert_eq!(
            sha_of(AuxRoDrive::FIRST_SKILL_SLOT_INDEX).as_deref(),
            Some("sha_skill")
        );
    }

    #[test]
    fn argv_agreement_ignores_non_slot_paths_and_unreferenced_slots() {
        let spec = sentinel_spec();
        // argv that never points into a dyn slot is always fine, sentinel or not.
        let argv = vec!["/usr/bin/env".to_string(), "--flag".to_string()];
        assert!(check_argv_slot_agreement(&argv, &spec.aux_ro_drives).is_ok());
        // Empty argv trivially agrees.
        assert!(check_argv_slot_agreement(&[], &spec.aux_ro_drives).is_ok());
    }

    #[test]
    fn into_mounts_orders_like_the_historical_create_assembly() {
        let plan = assemble(
            Some(slot_mount(AuxRoDrive::HARNESS_SLOT_INDEX, "h")),
            Some(slot_mount(AuxRoDrive::AGENTD_SLOT_INDEX, "a")),
            Some(slot_mount(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX, "g")),
            vec![
                slot_mount(AuxRoDrive::FIRST_SKILL_SLOT_INDEX, "s0"),
                slot_mount(AuxRoDrive::FIRST_SKILL_SLOT_INDEX + 1, "s1"),
            ],
        );
        let ids: Vec<String> = plan.into_iter().map(|m| m.drive_id).collect();
        assert_eq!(
            ids,
            vec![
                AuxRoDrive::slot_drive_id(AuxRoDrive::FIRST_SKILL_SLOT_INDEX),
                AuxRoDrive::slot_drive_id(AuxRoDrive::FIRST_SKILL_SLOT_INDEX + 1),
                AuxRoDrive::slot_drive_id(AuxRoDrive::AGENTD_SLOT_INDEX),
                AuxRoDrive::slot_drive_id(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX),
                AuxRoDrive::slot_drive_id(AuxRoDrive::HARNESS_SLOT_INDEX),
            ]
        );
    }
}

#[cfg(all(
    test,
    feature = "harness",
    feature = "durability",
    feature = "integrations"
))]
mod router_sessions;

#[cfg(test)]
#[cfg(feature = "durability")]
mod readiness_tests {
    use super::*;
    use crate::durability::{finish_resume_to_active, FinishResumeOutcome};
    #[cfg(not(feature = "harness"))]
    use crate::workload::mounts::slot_plan_for_session;
    use crate::workload::resume::{materialize_snapshot_resume, HarnessPlan};
    use async_trait::async_trait;
    use engram_core::traits::SessionFence;
    use engram_core::traits::{Entropy, HostClient, MetadataStore};
    use engram_core::types::egress::SessionEgressPolicy;
    use engram_core::types::sandbox::{
        AgentSpec, ExecRequest as HostExecRequest, ExecStream, SandboxProbe,
    };
    use engram_core::types::snapshot::SnapshotMetadata;
    use engram_core::types::{SessionSpec, SessionState};
    use engram_core::{SandboxError, SandboxId, SessionId};
    use engram_sim::{ManualClock, MemBlobStorage, SimEntropy, SimMetadataStore};
    use std::sync::Arc;

    #[derive(Default)]
    pub(super) struct ReadinessHost {
        expected_start: Option<(Arc<SimMetadataStore>, SessionId)>,
        starts: std::sync::atomic::AtomicUsize,
    }
    #[async_trait]
    impl HostClient for ReadinessHost {
        async fn create(&self, _spec: SandboxSpec) -> Result<SandboxId, SandboxError> {
            unreachable!("exec-core tests never create sandboxes")
        }

        async fn destroy(&self, _id: SandboxId, _fence: SessionFence) -> Result<(), SandboxError> {
            unreachable!("exec-core tests never destroy sandboxes")
        }

        async fn list(&self) -> Result<Vec<SandboxId>, SandboxError> {
            unreachable!("exec-core tests never list sandboxes")
        }

        async fn probe_sandbox(&self, _id: SandboxId) -> Result<SandboxProbe, SandboxError> {
            unreachable!("exec-core tests never probe sandboxes")
        }

        async fn exec_stream(
            &self,
            id: SandboxId,
            cmd: HostExecRequest,
        ) -> Result<ExecStream, SandboxError> {
            let _ = (id, cmd);
            unreachable!("readiness never executes commands")
        }

        async fn snapshot(
            &self,
            _id: SandboxId,
            _fence: SessionFence,
        ) -> Result<SnapshotMetadata, SandboxError> {
            unreachable!("exec-core tests never snapshot sandboxes")
        }

        async fn restore(
            &self,
            _metadata: SnapshotMetadata,
            _fence: SessionFence,
        ) -> Result<SandboxId, SandboxError> {
            unreachable!("exec-core tests never restore sandboxes")
        }

        async fn start_agent(
            &self,
            _id: SandboxId,
            _agent: AgentSpec,
            _policy: SessionEgressPolicy,
            _fence: SessionFence,
        ) -> Result<(), SandboxError> {
            let (meta, id) = self
                .expected_start
                .as_ref()
                .expect("unexpected agent start");
            assert_eq!(
                meta.get_session(*id).await.unwrap().status,
                SessionState::Created
            );
            self.starts
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }

        async fn guest_ip(&self, _id: SandboxId) -> Option<std::net::Ipv4Addr> {
            Some(std::net::Ipv4Addr::LOCALHOST)
        }

        async fn bind_session(
            &self,
            _session_id: SessionId,
            _sandbox_id: SandboxId,
            _binding_epoch: u64,
        ) -> Result<(), engram_core::SandboxError> {
            Err(SandboxError::Vm("bind rejected".into()))
        }

        async fn unbind_session(&self, _session_id: SessionId) {}

        async fn send_prompt(
            &self,
            _sandbox_id: SandboxId,
            _prompt_id: String,
            _text: String,
            _mode: Option<String>,
        ) -> Result<(), SandboxError> {
            unreachable!("exec-core tests never send prompts")
        }
    }

    async fn fixture() -> (
        SharedState,
        Arc<SimMetadataStore>,
        Arc<ReadinessHost>,
        Session,
        SandboxId,
    ) {
        let clock = ManualClock::new();
        let entropy = Arc::new(SimEntropy::seeded(123));
        let meta = SimMetadataStore::new(clock.clone(), entropy.clone());
        let sid = meta
            .create_session(SessionSpec {
                image: "test.invalid/readiness:latest".into(),
                mode: Default::default(),
            })
            .await
            .unwrap();
        let sandbox = SandboxId::from(entropy.uuid());
        assert_eq!(
            meta.transition_session_created(sid, sandbox).await.unwrap(),
            1
        );
        let session = meta.get_session(sid).await.unwrap();
        let host = Arc::new(ReadinessHost {
            expected_start: Some((meta.clone(), sid)),
            ..Default::default()
        });
        let blob = Arc::new(MemBlobStorage::new());
        let services = crate::Services {
            meta: meta.clone(),
            host: host.clone(),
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
            clock: clock.clone(),
            entropy,
        };
        let state = Arc::new(crate::AppState::new(
            crate::CoordinatorConfig::default(),
            services,
        ));
        (state, meta, host, session, sandbox)
    }

    /// A resume reserves what the session records, not what the image's
    /// config says now: the two differ after an image config change, and
    /// the host accounting holds the recorded figure.
    #[tokio::test]
    async fn the_resume_budget_is_the_sessions_recorded_budget() {
        let (state, meta, _host, session, _sandbox) = fixture().await;
        let from_image = resolve_resume_budget(&state.services.meta, &session).await;
        assert_ne!(from_image, Some((24_576, 6)));

        meta.with_db_mut(|db| {
            let row = db.sessions.get_mut(&session.id).expect("session row");
            row.mem_budget_mib = 24_576;
            row.cpu_budget_vcpus = 6;
        });
        assert_eq!(
            resolve_resume_budget(&state.services.meta, &session).await,
            Some((24_576, 6))
        );
    }

    #[tokio::test]
    #[cfg(feature = "harness")]
    async fn resolution_error_never_becomes_active() {
        let (state, meta, host, session, sandbox) = fixture().await;
        meta.with_db_mut(|db| {
            db.session_harnesses.insert(session.id, "claude".into());
        });
        let result = materialize_snapshot_resume(&state, &session, sandbox, 1).await;
        assert!(result.is_err(), "a missing image bundle must fail");
        assert_eq!(
            meta.get_session(session.id).await.unwrap().status,
            SessionState::Created
        );
        assert_eq!(host.starts.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn agent_session_without_a_selection_is_an_error_not_a_skip() {
        let (state, meta, host, session, sandbox) = fixture().await;
        let result = materialize_snapshot_resume(&state, &session, sandbox, 1).await;
        assert!(
            result.is_err(),
            "no selection on an agent session is an error"
        );
        assert_eq!(
            meta.get_session(session.id).await.unwrap().status,
            SessionState::Created
        );
        assert_eq!(host.starts.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[cfg(not(feature = "harness"))]
    #[tokio::test]
    async fn durable_plain_boot_rejects_persisted_agent_requirements() {
        let (state, meta, host, mut session, sandbox) = fixture().await;
        let result = materialize_snapshot_resume(&state, &session, sandbox, 1).await;
        assert!(matches!(result, Err(ApiError::BadRequest(_))));
        session.mode = engram_core::types::session::SessionMode::DevVm;
        let slots = slot_plan_for_session(&state, &session).await.unwrap();
        assert!(
            slots.executable.is_none()
                && slots.mounts.iter().all(|m| m.drive_id
                    == AuxRoDrive::slot_drive_id(AuxRoDrive::AGENTD_SLOT_INDEX)
                    || m.drive_id == AuxRoDrive::slot_drive_id(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX))
        );
        meta.put_session_runtime_spec(
            session.id,
            &engram_core::types::runtime_spec::RuntimeSpec::new(
                vec!["docs".into()],
                None,
                None,
                vec![],
            ),
        )
        .await
        .unwrap();
        assert!(matches!(
            slot_plan_for_session(&state, &session).await,
            Err(ApiError::BadRequest(_))
        ));
        assert_eq!(host.starts.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(
            meta.get_session(session.id).await.unwrap().status,
            SessionState::Created
        );
    }

    #[tokio::test]
    async fn plain_vm_resume_rebinds_public_mcp_without_a_harness() {
        let (state, meta, _, mut session, sandbox) = fixture().await;
        session.mode = engram_core::types::session::SessionMode::DevVm;
        let mut image = crate::boot_bundle::tests::test_enabled_image(
            state.services.clock.as_ref(),
            state.services.entropy.as_ref(),
            engram_core::types::SnapshotId::from(state.services.entropy.uuid()),
        );
        image.image_uri = session.image.clone();
        meta.with_db_mut(|db| {
            db.enabled_images.insert(session.image.clone(), (image, None));
            db.session_integration_policy.insert(session.id, r#"{"gates":[{"hosts":["example.org"],"methods":["POST"],"path_globs":["/mcp"],"mcp_tool":"search"}]}"#.into());
        });
        let HarnessPlan::Spawn { agent, policy } =
            materialize_snapshot_resume(&state, &session, sandbox, 7)
                .await
                .unwrap()
        else {
            panic!("missing guest registration")
        };
        assert!(agent.argv.is_empty());
        assert_eq!(agent.binding_epoch, 7);
        assert_eq!(policy.guest_ip, std::net::Ipv4Addr::LOCALHOST);
        assert_eq!(policy.gates[0].mcp_tool, "search");
    }

    #[tokio::test]
    async fn explicit_no_harness_reaches_active_without_spawn() {
        let (state, meta, host, mut session, sandbox) = fixture().await;
        session.mode = engram_core::types::session::SessionMode::DevVm;
        let plan = materialize_snapshot_resume(&state, &session, sandbox, 1)
            .await
            .unwrap();
        assert!(matches!(plan, HarnessPlan::None));
        assert!(matches!(
            finish_resume_to_active(&state, &session, sandbox, plan, SessionFence::unfenced())
                .await
                .unwrap(),
            FinishResumeOutcome::Active
        ));
        assert_eq!(
            meta.get_session(session.id).await.unwrap().status,
            SessionState::Active
        );
        assert_eq!(host.starts.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    #[cfg(feature = "harness")]
    async fn spawn_precedes_active() {
        let (state, meta, host, session, sandbox) = fixture().await;
        let plan = HarnessPlan::Spawn {
            agent: AgentSpec {
                argv: vec!["harness".into()],
                env: Default::default(),
                session_env: Default::default(),
                binding_epoch: 1,
                host_ca_pem: None,
            },
            policy: Box::new(crate::egress::placeholder_egress_policy(
                session.id, sandbox,
            )),
        };
        assert!(matches!(
            finish_resume_to_active(&state, &session, sandbox, plan, SessionFence::unfenced())
                .await
                .unwrap(),
            FinishResumeOutcome::Active
        ));
        assert_eq!(
            meta.get_session(session.id).await.unwrap().status,
            SessionState::Active
        );
        assert_eq!(host.starts.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn bind_error_propagates_without_spawn() {
        let (state, meta, host, session, sandbox) = fixture().await;
        assert!(
            crate::availability::bind_session_generation(&state, session.id, sandbox, 1)
                .await
                .is_err()
        );
        assert_eq!(
            meta.get_session(session.id).await.unwrap().status,
            SessionState::Created
        );
        assert_eq!(host.starts.load(std::sync::atomic::Ordering::SeqCst), 0);
    }
    /// ADR 0123 C5: a snapshot teleport keeps the harness process, and that
    /// process keeps running the same run under the new generation. Its own
    /// RunContinued advances the generation and must not settle the run.
    #[cfg(feature = "harness")]
    #[tokio::test]
    async fn continued_run_survives_the_generation_advance() {
        use crate::state::{emit_harness_event, EventDelivery, RunInterruptCause, SessionEvent};
        let (state, meta, _, session, sandbox) = fixture().await;
        for run in ["kept", "stale"] {
            meta.append_session_event(
                session.id,
                "run_started",
                serde_json::json!({"run_id": run}),
            )
            .await
            .unwrap();
        }
        let mut events = state.events.subscribe(session.id);
        emit_harness_event(
            &state,
            session.id,
            sandbox,
            engram_harness_proto::HarnessEvent::RunContinued {
                run_id: "kept".into(),
            },
            state.services.clock.now_utc(),
            Some(EventDelivery {
                binding_epoch: 2,
                seq: 1,
                incarnation: 1,
            }),
        )
        .await
        .unwrap();
        // Only the run the new generation did not continue is settled.
        match events.try_recv().unwrap().event {
            SessionEvent::HarnessRunInterrupted { run_id, cause, .. } => {
                assert_eq!(run_id, "stale");
                assert_eq!(cause, Some(RunInterruptCause::HarnessReplaced));
            }
            other => panic!("expected the stale run settled, got {other:?}"),
        }
        assert!(matches!(
            events.try_recv().unwrap().event,
            SessionEvent::HarnessRunContinued { .. }
        ));
        assert!(
            events.try_recv().is_err(),
            "the continued run is not settled"
        );
        // A later generation that continues nothing settles it.
        emit_harness_event(
            &state,
            session.id,
            sandbox,
            engram_harness_proto::HarnessEvent::Idle,
            state.services.clock.now_utc(),
            Some(EventDelivery {
                binding_epoch: 3,
                seq: 1,
                incarnation: 1,
            }),
        )
        .await
        .unwrap();
        match events.try_recv().unwrap().event {
            SessionEvent::HarnessRunInterrupted { run_id, .. } => assert_eq!(run_id, "kept"),
            other => panic!("expected the kept run settled, got {other:?}"),
        }
    }

    #[cfg(feature = "harness")]
    #[tokio::test]
    async fn delivery_settles_publishes_and_deduplicates() {
        use crate::state::{emit_harness_event, EventDelivery, RunInterruptCause, SessionEvent};
        let (state, meta, _, session, sandbox) = fixture().await;
        meta.append_session_event(
            session.id,
            "run_started",
            serde_json::json!({"run_id": "old"}),
        )
        .await
        .unwrap();
        let mut events = state.events.subscribe(session.id);
        let delivery = Some(EventDelivery {
            binding_epoch: 2,
            seq: 1,
            incarnation: 1,
        });
        emit_harness_event(
            &state,
            session.id,
            sandbox,
            engram_harness_proto::HarnessEvent::Idle,
            state.services.clock.now_utc(),
            delivery,
        )
        .await
        .unwrap();
        assert!(matches!(
            events.try_recv().unwrap().event,
            SessionEvent::HarnessRunInterrupted {
                cause: Some(RunInterruptCause::HarnessReplaced),
                ..
            }
        ));
        assert!(matches!(
            events.try_recv().unwrap().event,
            SessionEvent::HarnessIdle { .. }
        ));
        emit_harness_event(
            &state,
            session.id,
            sandbox,
            engram_harness_proto::HarnessEvent::Idle,
            state.services.clock.now_utc(),
            delivery,
        )
        .await
        .unwrap();
        assert!(events.try_recv().is_err());
        assert_eq!(
            meta.list_session_events_window(
                session.id,
                engram_core::types::EventCursor::After(-1),
                100,
                &[],
                &[]
            )
            .await
            .unwrap()
            .len(),
            3
        );
        let old: SessionEvent = serde_json::from_value(serde_json::json!({"type": "harness_run_interrupted", "run_id": "old", "at": state.services.clock.now_utc()})).unwrap();
        assert!(matches!(
            old,
            SessionEvent::HarnessRunInterrupted { cause: None, .. }
        ));
        meta.set_outage(true);
        assert!(emit_harness_event(
            &state,
            session.id,
            sandbox,
            engram_harness_proto::HarnessEvent::Idle,
            state.services.clock.now_utc(),
            delivery
        )
        .await
        .is_err());
    }
}
