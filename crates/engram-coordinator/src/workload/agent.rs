use super::mounts::fleet_bundle_catalog;
use crate::{error::ApiError, state::SharedState};
use engram_core::SessionId;
use std::collections::HashMap;
/// Built-in descriptors take precedence over custom catalog entries.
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

pub(crate) fn required_name(selected: Option<&str>) -> Result<&str, ApiError> {
    selected.ok_or_else(|| {
        ApiError::BadRequest(
            "an agent-mode session requires a harness selection (none provided)".into(),
        )
    })
}

pub(crate) async fn resolve_harness(
    state: &SharedState,
    name: &str,
    session_id: SessionId,
    harness_mode: Option<&str>,
) -> Result<ResolvedHarness, ApiError> {
    let (descriptor, exec, mount) = resolve_harness_mount(state, name).await?;
    let process = resolve_process(state, &descriptor, exec, session_id, harness_mode)?;
    Ok(ResolvedHarness {
        process,
        mount,
        descriptor,
    })
}

pub(crate) fn resolve_process(
    state: &SharedState,
    descriptor: &engram_core::types::harness::HarnessDescriptor,
    exec: String,
    session_id: SessionId,
    harness_mode: Option<&str>,
) -> Result<crate::workload::ProcessLaunch, ApiError> {
    validate_harness_mode(descriptor, &descriptor.name, harness_mode)?;

    let mut env = HashMap::new();
    let mut args = match state.services.host.harness_dial() {
        engram_core::traits::HarnessDial::HostTcp => {
            let addr = match *state.agent.listen_addr.lock() {
                Some(addr) => addr,
                None => {
                    return Err(ApiError::Internal(
                        "harness listener not bound (HostTcp backend)".into(),
                    ));
                }
            };
            env.insert("ENGRAM_HARNESS_ADDR".into(), addr.to_string());
            vec![
                "--connect".into(),
                addr.to_string(),
                "--session-id".into(),
                session_id.to_string(),
            ]
        }
        engram_core::traits::HarnessDial::Vsock => {
            let port = engram_harness_proto::HARNESS_VSOCK_PORT;
            vec![
                "--vsock-host".into(),
                port.to_string(),
                "--session-id".into(),
                session_id.to_string(),
            ]
        }
    };
    // Harness descriptor `args` ride after the standard dial flags so they can
    // specialise the adapter without overriding the SDK contract.
    args.extend_from_slice(&descriptor.args);

    Ok(crate::workload::ProcessLaunch {
        executable: exec,
        args,
        env,
    })
}

pub(crate) struct ResolvedHarness {
    pub process: crate::workload::ProcessLaunch,
    /// The `dyn_0` catalog mount. Consumed by the CREATE flavor's slot
    /// plan (and, via `resolve_harness_mount`, the cold-boot flavor).
    /// A snapshot RESUME structurally has no use for it: the eviction
    /// snapshot's `aux_bundles` pins re-anchor the slot host-side, and
    /// the restore staging hard-checks them (fc restore: "resumes never
    /// swap").
    pub mount: engram_core::types::sandbox::AuxRoDrive,
    /// The same descriptor supplies the initial egress and the pinned managed launch.
    pub descriptor: engram_core::types::harness::HarnessDescriptor,
}

/// Resolve a harness name to its `dyn_0` mount + the in-guest exec path the
/// agent argv points at, against the fleet stamp ∪ the harness catalog
/// (built-ins win, so a custom row can never shadow one). Shared by the
/// create path ([`resolve_harness`], which also builds the `ProcessLaunch`) and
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
