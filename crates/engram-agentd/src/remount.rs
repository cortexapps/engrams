//! ADR 0035 §3: re-mount the RO bundle mounts at session bind.
//!
//! On a fresh session create the host may have `patch_drive`d an aux
//! bundle drive to a newer content generation while the VM was
//! load-paused. The block device now carries different bytes than the
//! squashfs superblock the guest parsed at base-snapshot capture —
//! reads through the stale mount would EIO (the 2026-06-03 incident's
//! failure mode, then caused by a host roll mutating the backing file
//! at a fixed path). A plain umount + mount re-parses the swapped
//! device, after which the mount serves the new generation.
//!
//! The asymmetry that makes "just try it" correct (ADR 0035 §3):
//!
//! - **Fresh create:** nothing holds the bundle open (capture happens
//!   before any harness bind), the umount succeeds, the remount picks
//!   up the swapped device.
//! - **Resume of an evicted session:** the host never swaps the drive
//!   (the device still matches the mounted superblock), and live
//!   processes may hold fds into the bundle — the umount EBUSYs, which
//!   we treat as "mount is in use and still correct; keep it".
//!
//! Optional bundles are best effort. A required harness still has to start.

/// What one bundle mountpoint's remount did, for logging.
#[derive(Debug, PartialEq, Eq)]
pub enum RemountOutcome {
    /// umount + mount succeeded; the mount now reflects the device.
    Remounted,
    /// umount said EBUSY — in-use mount (resume path); kept as-is.
    KeptBusy,
    /// Something else failed; the message says what. The bind
    /// proceeds, but `activate()`'s probes may now see a stale or
    /// broken mount — worth a loud warning upstream.
    Failed(String),
}

/// ADR 0055: the reserved dynamic-mount slot prefix the init shim mounts skill
/// squashfs at (`/opt/engram/dyn/<i>`; see `AuxRoDrive::slot_guest_mount` and
/// the stage-1 init script (engram-rootfs-materializer)). Every per-session skill swap lands under
/// this prefix, so re-mounting the prefix covers them all uniformly.
#[cfg(target_os = "linux")]
const DYN_MOUNT_PREFIX: &str = "/opt/engram/dyn/";

/// Re-mount whatever bundle mounts exist. Returns one `(mountpoint,
/// outcome)` per *mounted* bundle path — absent mounts (image without
/// bundles, VZ guests) produce no entry.
#[cfg(target_os = "linux")]
pub fn remount_bundle_mounts() -> Vec<(String, RemountOutcome)> {
    // Concurrent control connections must not scan a half-detached slot.
    static REMOUNT: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = REMOUNT.lock().expect("bundle remount lock poisoned");
    let mounts = match std::fs::read_to_string("/proc/self/mounts") {
        Ok(s) => s,
        Err(e) => {
            return vec![(
                "/proc/self/mounts".into(),
                RemountOutcome::Failed(format!("read: {e}")),
            )]
        }
    };
    let mut report = Vec::new();
    for line in mounts.lines() {
        let mut fields = line.split_whitespace();
        let (Some(device), Some(target), Some(fs_type)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if fs_type != "squashfs" || !target.starts_with(DYN_MOUNT_PREFIX) {
            continue;
        }
        report.push((target.to_string(), remount_one(device, target)));
    }
    report
}

#[cfg(target_os = "linux")]
fn remount_one(device: &str, target: &str) -> RemountOutcome {
    use nix::mount::{mount, umount2, MntFlags, MsFlags};
    remount_with(
        device,
        target,
        || umount2(target, MntFlags::empty()).map_err(Into::into),
        || {
            mount(
                Some(device),
                target,
                Some("squashfs"),
                MsFlags::MS_RDONLY,
                None::<&str>,
            )
            .map_err(Into::into)
        },
    )
}

#[cfg(any(target_os = "linux", test))]
fn remount_with(
    device: &str,
    target: &str,
    detach: impl FnOnce() -> std::io::Result<()>,
    mut attach: impl FnMut() -> std::io::Result<()>,
) -> RemountOutcome {
    match detach() {
        Err(e) if e.kind() == std::io::ErrorKind::ResourceBusy => return RemountOutcome::KeptBusy,
        Err(e) => return RemountOutcome::Failed(format!("umount {target}: {e}")),
        Ok(()) => {}
    }
    // A swapped block device can still be changing capacity. Once detached,
    // this slot disappears from /proc/self/mounts, even across agentd exec.
    // Retry the mount here while we still know its device.
    let mut delays = [5, 15, 40, 100].into_iter();
    loop {
        match attach() {
            Ok(()) => return RemountOutcome::Remounted,
            Err(e) => {
                let Some(ms) = delays.next() else {
                    return RemountOutcome::Failed(format!("mount {device} -> {target}: {e}"));
                };
                tracing::warn!(device, target, %e, ms, "retrying bundle mount");
                std::thread::sleep(std::time::Duration::from_millis(ms));
            }
        }
    }
}

/// Non-Linux stub (agentd only ever runs in Linux guests; this keeps
/// the crate compiling for host-side unit tests on macOS).
#[cfg(not(target_os = "linux"))]
pub fn remount_bundle_mounts() -> Vec<(String, RemountOutcome)> {
    Vec::new()
}

/// [`remount_bundle_mounts`] + the standard per-outcome logging. Shared
/// by the session-bind path (`GuestSession::bind`) and the ADR
/// 0080 `RefreshAgent` path, which both need the same "re-parse every
/// possibly-swapped device" dance with the same loudness contract.
pub fn remount_and_log() {
    for (target, outcome) in remount_bundle_mounts() {
        match outcome {
            RemountOutcome::Remounted => {
                tracing::info!(%target, "ADR 0035: bundle mount re-parsed");
            }
            RemountOutcome::KeptBusy => {
                tracing::debug!(%target, "ADR 0035: bundle mount in use (resume); kept");
            }
            RemountOutcome::Failed(e) => {
                // Loud: a swapped device under a stale mount is the
                // 2026-06-03 incident class — the session will come up
                // with broken skills (or a stale agentd) if this fires
                // after a swap.
                tracing::error!(%target, error = %e, "ADR 0035: bundle remount FAILED");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::ErrorKind;

    #[test]
    fn transient_failure_after_detach_recovers_the_same_slot() {
        let mut attempts = 0;
        let outcome = remount_with(
            "/dev/vdb",
            "/opt/engram/dyn/0",
            || Ok(()),
            || {
                attempts += 1;
                if attempts == 1 {
                    Err(ErrorKind::InvalidInput.into())
                } else {
                    Ok(())
                }
            },
        );
        assert_eq!(outcome, RemountOutcome::Remounted);
        assert_eq!(attempts, 2);
    }

    #[test]
    fn busy_resume_keeps_the_live_mount() {
        assert_eq!(
            remount_with(
                "device",
                "slot",
                || Err(ErrorKind::ResourceBusy.into()),
                || panic!("must not cover a busy mount")
            ),
            RemountOutcome::KeptBusy
        );
    }

    #[test]
    fn permanent_mount_failure_preserves_device_and_target() {
        let outcome = remount_with(
            "/dev/vdb",
            "/opt/engram/dyn/0",
            || Ok(()),
            || Err(ErrorKind::InvalidInput.into()),
        );
        assert!(
            matches!(outcome, RemountOutcome::Failed(e) if e.contains("/dev/vdb -> /opt/engram/dyn/0"))
        );
    }
}
