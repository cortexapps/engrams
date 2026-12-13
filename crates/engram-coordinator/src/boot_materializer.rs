//! ADR 0116 (workstream B): the one place a boot's dynamic-slot contents
//! are derived.
//!
//! Every flavor of "bring a sandbox up" — fresh create, disk-only cold
//! boot, base-snapshot capture — must agree on what rides the reserved
//! `dyn_<i>` slots (ADR 0055/0062/0080: slot 0 harness, slot 1 agentd,
//! slot 2 guest-tools, slots 3.. skills). Before this module, each path
//! assembled its own slot set; the disk-only cold boot assembled NONE
//! (sentinel slots only), so a recovered guest's harness argv pointed at
//! `/opt/engram/dyn/0/…` with nothing mounted there — the 2026-08-12
//! incident (a 50-minute deterministic `spawn_harness` ENOENT loop).
//!
//! The shape: a [`SlotPlan`] names the slot contents; the async
//! `slot_plan_for_*` constructors derive it from create-time inputs or
//! from the session's PERSISTED selections (harness, skills, policy);
//! [`overlay_slots`] writes the plan's shas over a spec's reserved
//! sentinel slots; [`check_argv_slot_agreement`] is the invariant that a
//! spec can actually exec what its argv names. Flavors keep their real
//! asymmetries: capture is session-less and stays sentinel BY DESIGN
//! (the base snapshot is skill-agnostic, one per image); snapshot
//! RESUMES never re-plan slots at all (the eviction snapshot's
//! `aux_bundles` pins re-anchor host-side — see
//! `engram-sandbox-firecracker`'s restore staging).

const DEFAULT_DISK_GIB: u32 = 20;
#[cfg(feature = "durability")]
use std::collections::HashMap;

use engram_core::types::image::ImageConfig;
use engram_core::types::sandbox::{AuxRoDrive, SandboxSpec};
#[cfg(any(feature = "durability", feature = "harness"))]
use engram_core::types::Session;

use crate::error::ApiError;
use crate::state::SharedState;

/// The derived contents of the reserved dynamic-mount slots for one boot.
///
/// `harness` carries the expected harness exec path (the argv head the
/// agent spec will name) alongside the `dyn_0` mount so
/// [`check_argv_slot_agreement`] can hold at construction time, not at
/// guest boot time.
pub(crate) struct SlotPlan {
    /// `dyn_0`: the session's selected harness (ADR 0062), with the
    /// in-guest exec path its argv will point at. `None` for a dev-VM
    /// session (no harness; the slot stays sentinel).
    pub harness: Option<(String, AuxRoDrive)>,
    /// `dyn_1`: the fleet's current agentd generation (ADR 0080). `None`
    /// keeps the base snapshot's pinned generation (soft, loud-warned in
    /// the resolver) — on a cold boot the HOST stamp-resolves this slot,
    /// so a fleet that stages agentd always boots the current one.
    pub agentd: Option<AuxRoDrive>,
    /// `dyn_2`: the fleet's guest-tools generation (ttyd; ADR 0080 §D).
    /// Soft like agentd.
    pub guest_tools: Option<AuxRoDrive>,
    /// `dyn_3..`: the session's selected skills (ADR 0055).
    pub skills: Vec<AuxRoDrive>,
}

impl SlotPlan {
    /// Flatten into the `selected_mounts` vec the boot pipeline carries.
    /// Order mirrors the historical create-path assembly (skills, agentd,
    /// guest-tools, harness); slot identity rides `drive_id`, so order is
    /// cosmetic — kept stable for log/diff familiarity.
    pub(crate) fn into_mounts(self) -> Vec<AuxRoDrive> {
        let mut mounts = self.skills;
        if let Some(m) = self.agentd {
            mounts.push(m);
        }
        if let Some(m) = self.guest_tools {
            mounts.push(m);
        }
        if let Some((_, m)) = self.harness {
            mounts.push(m);
        }
        mounts
    }
}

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

/// Write the plan's resolved shas over the spec's reserved sentinel slots,
/// keyed by `drive_id` (the slot is the device identity; the sha is the
/// content). Slots the plan doesn't name keep their sentinel.
#[cfg(feature = "durability")]
pub(crate) fn overlay_slots(spec: &mut SandboxSpec, plan: &SlotPlan) {
    let mut by_id: HashMap<&str, &AuxRoDrive> = HashMap::new();
    for m in plan
        .skills
        .iter()
        .chain(plan.agentd.iter())
        .chain(plan.guest_tools.iter())
        .chain(plan.harness.iter().map(|(_, m)| m))
    {
        by_id.insert(m.drive_id.as_str(), m);
    }
    for slot in &mut spec.aux_ro_drives {
        if let Some(planned) = by_id.get(slot.drive_id.as_str()) {
            *slot = (*planned).clone();
        }
    }
}

/// The spec-level spawnability invariant: every argv element that points
/// into a reserved dynamic slot (`/opt/engram/dyn/<i>/…`) must be backed
/// by a drive for that slot carrying real content (`sha256 = Some`). A
/// sentinel slot under a referenced path is exactly the 2026-08-12 wedge:
/// the guest boots, agentd answers, and `spawn_harness` ENOENTs forever.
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

/// Resolve guest tools and skills alongside the selected harness mount.
pub(crate) async fn slot_plan(
    state: &SharedState,
    harness: Option<(String, AuxRoDrive)>,
    selected_skills: &[String],
) -> Result<SlotPlan, ApiError> {
    #[cfg(not(feature = "harness"))]
    if !selected_skills.is_empty() || harness.is_some() {
        return Err(ApiError::BadRequest(
            "agent execution is unavailable".into(),
        ));
    }
    Ok(SlotPlan {
        harness,
        agentd: crate::workload::mounts::resolve_agentd_mount(state).await?,
        guest_tools: crate::workload::mounts::resolve_guest_tools_mount(state).await?,
        #[cfg(not(feature = "harness"))]
        skills: Vec::new(),
        #[cfg(feature = "harness")]
        skills: crate::workload::mounts::resolve_selected_skills(state, selected_skills).await?,
    })
}

/// The recovery flavor: re-derive the slot plan from the session's
/// PERSISTED selections — the harness (ADR 0062), the RuntimeSpec's skill
/// names (ADR 0077 phase 3), re-resolved against the current fleet
/// catalog. Read errors PROPAGATE (retryable), never degrade: a cold
/// boot without its mounts boots the session's whole remaining life
/// broken, silently.
#[cfg(feature = "durability")]
pub(crate) async fn slot_plan_for_session(
    state: &SharedState,
    session: &Session,
) -> Result<SlotPlan, ApiError> {
    #[cfg(feature = "harness")]
    let harness = if session.mode.is_dev_vm() {
        None
    } else {
        let name = state
            .services
            .meta
            .get_session_harness(session.id)
            .await
            .map_err(|e| {
                ApiError::Internal(format!(
                    "harness selection read for {} failed (retryable): {e}",
                    session.id
                ))
            })?
            .ok_or_else(|| {
                ApiError::Internal(format!(
                    "session {} is agent-mode but has no persisted harness selection — \
                     cannot rebuild its cold-boot spec",
                    session.id
                ))
            })?;
        let (_descriptor, exec, mount) =
            crate::workload::agent::resolve_harness_mount(state, &name).await?;
        Some((exec, mount))
    };
    #[cfg(not(feature = "harness"))]
    let harness = {
        if !session.mode.is_dev_vm() {
            return Err(ApiError::BadRequest(
                "agent execution is unavailable".into(),
            ));
        }
        None
    };
    let skill_names = state
        .services
        .meta
        .get_session_runtime_spec(session.id)
        .await
        .map_err(|e| {
            ApiError::Internal(format!(
                "runtime spec read for {} failed (retryable — refusing to cold-boot \
                 skill-less): {e}",
                session.id
            ))
        })?
        .map(|rs| rs.selected_skills)
        .unwrap_or_default();
    slot_plan(state, harness, &skill_names).await
}

/// ADR 0028 Fix B, rebuilt on the materializer (ADR 0116): derive the
/// disk-only recovery's cold-boot `SandboxSpec` from the session's enabled
/// image AND its persisted slot selections. `Ok(None)` when the image row
/// is gone (structural — re-enable and retry); `Err` on transient store
/// failures (the caller's retry tick is the recovery).
///
/// The returned spec satisfies [`check_argv_slot_agreement`] for the
/// harness exec by construction — enforced with an `invariant!` because a
/// spec that cannot spawn what its argv names is corruption-class: it
/// converts every downstream resume attempt into the 2026-08-12 loop.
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

    let plan = slot_plan_for_session(state, session).await?;
    let mut spec = capture_boot_spec(&session.image, &config, None, network);
    overlay_slots(&mut spec, &plan);

    if let Some((exec, _)) = &plan.harness {
        let agreement = check_argv_slot_agreement(std::slice::from_ref(exec), &spec.aux_ro_drives);
        // ADR 0099 H6 site: constructing a spec whose harness argv points at
        // an unbacked slot is corruption-class — the coordinator is stateless
        // over PG, so failing this op loudly beats shipping a guest that can
        // never spawn its harness (the 2026-08-12 wedge).
        engram_core::invariant!(
            agreement.is_ok(),
            "cold-boot spec for {} violates argv-slot agreement: {}",
            session.id,
            agreement.unwrap_err(),
        );
    }
    Ok(Some(spec))
}

/// Snapshot recovery keeps the pinned mounts and the previously merged egress policy.
#[cfg(any(feature = "durability", feature = "harness"))]
pub(crate) enum HarnessPlan {
    #[cfg(feature = "harness")]
    Spawn {
        agent: engram_core::types::sandbox::AgentSpec,
        policy: Box<engram_core::types::egress::SessionEgressPolicy>,
    },
    None,
}

/// Resolve a prompt-free harness plan. Only an explicit no-harness selection
/// can skip spawn. Resolution failures must not make the session Active.
#[cfg(any(feature = "durability", feature = "harness"))]
pub(crate) async fn materialize_snapshot_resume(
    state: &SharedState,
    session: &Session,
    sandbox_id: engram_core::SandboxId,
    binding_epoch: u64,
) -> Result<HarnessPlan, ApiError> {
    if session.mode.is_dev_vm() {
        return Ok(HarnessPlan::None);
    }
    #[cfg(not(feature = "harness"))]
    {
        let _ = (state, sandbox_id, binding_epoch);
        Err(ApiError::BadRequest(
            "agent execution is unavailable".into(),
        ))
    }
    #[cfg(feature = "harness")]
    {
        let id = session.id;
        let selected = state.services.meta.get_session_harness(id).await?;
        let mut guest = crate::workload::environment::resolve_session_env(state, session).await?;
        let name = crate::workload::agent::required_name(selected.as_deref())?;
        let resolved = crate::workload::agent::resolve_harness(state, name, id, None).await?;
        guest.agent = Some(resolved.agent);
        let agent = guest.into_bind_frame(binding_epoch);
        let policy =
            crate::egress::build_resume_egress_policy(state, id, sandbox_id, &session.image)
                .await?
                .unwrap_or_else(|| crate::egress::placeholder_egress_policy(id, sandbox_id));
        Ok(HarnessPlan::Spawn {
            agent,
            policy: Box::new(policy),
        })
    }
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

        let plan = SlotPlan {
            harness: Some((
                exec[0].clone(),
                slot_mount(AuxRoDrive::HARNESS_SLOT_INDEX, "sha_harness"),
            )),
            agentd: None, // host stamp resolves agentd on create — stays symbolic
            guest_tools: Some(slot_mount(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX, "sha_tools")),
            skills: vec![slot_mount(AuxRoDrive::FIRST_SKILL_SLOT_INDEX, "sha_skill")],
        };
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
        let plan = SlotPlan {
            harness: Some((
                harness_exec(),
                slot_mount(AuxRoDrive::HARNESS_SLOT_INDEX, "h"),
            )),
            agentd: Some(slot_mount(AuxRoDrive::AGENTD_SLOT_INDEX, "a")),
            guest_tools: Some(slot_mount(AuxRoDrive::GUEST_TOOLS_SLOT_INDEX, "g")),
            skills: vec![
                slot_mount(AuxRoDrive::FIRST_SKILL_SLOT_INDEX, "s0"),
                slot_mount(AuxRoDrive::FIRST_SKILL_SLOT_INDEX + 1, "s1"),
            ],
        };
        let ids: Vec<String> = plan.into_mounts().into_iter().map(|m| m.drive_id).collect();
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

#[cfg(test)]
#[cfg(feature = "durability")]
mod readiness_tests {
    use super::*;
    use crate::durability::{finish_resume_to_active, FinishResumeOutcome};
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

    struct ReadinessHost {
        meta: Arc<SimMetadataStore>,
        session: SessionId,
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
            assert_eq!(
                self.meta.get_session(self.session).await.unwrap().status,
                SessionState::Created
            );
            self.starts
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }

        async fn guest_ip(&self, _id: SandboxId) -> Option<std::net::Ipv4Addr> {
            None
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
            meta: meta.clone(),
            session: sid,
            starts: Default::default(),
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
        assert!(slots.harness.is_none() && slots.skills.is_empty());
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
