use crate::{error::ApiError, state::SharedState};
use engram_core::types::sandbox::AuxRoDrive;
#[cfg(feature = "durability")]
use engram_core::Session;

#[cfg(feature = "durability")]
pub(crate) struct SlotPlan {
    pub mounts: Vec<AuxRoDrive>,
    pub executable: Option<String>,
}

pub(crate) fn assemble(
    harness: Option<AuxRoDrive>,
    agentd: Option<AuxRoDrive>,
    tools: Option<AuxRoDrive>,
    skills: Vec<AuxRoDrive>,
) -> Vec<AuxRoDrive> {
    let mut drives = skills;
    drives.extend(agentd);
    drives.extend(tools);
    drives.extend(harness);
    drives
}

/// Resolve guest tools and skills alongside the selected harness mount.
pub(crate) async fn resolve_mounts(
    state: &SharedState,
    harness: Option<AuxRoDrive>,
    selected_skills: &[String],
) -> Result<Vec<AuxRoDrive>, ApiError> {
    #[cfg(not(feature = "harness"))]
    if !selected_skills.is_empty() || harness.is_some() {
        return Err(ApiError::BadRequest(
            "agent execution is unavailable".into(),
        ));
    }
    let agentd = resolve_agentd_mount(state).await?;
    let tools = resolve_guest_tools_mount(state).await?;
    #[cfg(feature = "harness")]
    let skills = resolve_selected_skills(state, selected_skills).await?;
    #[cfg(not(feature = "harness"))]
    let skills = Vec::new();
    Ok(assemble(harness, agentd, tools, skills))
}

/// Cold recovery re-resolves persisted selections. A store error must retry the boot.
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
    let harness: Option<(String, AuxRoDrive)> = {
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
    let (executable, mount) = harness.unzip();
    let mounts = resolve_mounts(state, mount, &skill_names).await?;
    Ok(SlotPlan { mounts, executable })
}

/// ADR 0055: resolve profile-selected skill bundle names to reserved-slot mount
/// specs. A name resolves against the **fleet stamp ∪ the org-shared upload
/// catalog** (ADR 0055 P2): the fleet bakes identical bundles, so any active
/// host's `current_bundles` (name -> staged sha) is the baked admin catalog, and
/// a name the fleet doesn't carry is looked up in the `mount_catalog` table.
/// Each skill gets a reserved slot (dyn_0..) + the staged sha the host
/// `patch_drive`s in.
#[cfg(feature = "harness")]
pub(crate) async fn resolve_selected_skills(
    state: &SharedState,
    names: &[String],
) -> Result<Vec<engram_core::types::sandbox::AuxRoDrive>, ApiError> {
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
#[cfg(any(feature = "harness", test))]
pub(crate) fn assign_skill_slots(
    catalog: &std::collections::HashMap<&str, &str>,
    names: &[String],
) -> Result<Vec<engram_core::types::sandbox::AuxRoDrive>, ApiError> {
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
