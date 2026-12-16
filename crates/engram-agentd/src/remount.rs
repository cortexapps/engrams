//! Remember the kernel's device mapping before the base snapshot. A detached
//! slot disappears from /proc/self/mounts. VZ can compact the slot indices.
use std::io;
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq)]
enum State {
    Mounted,
    Detached,
    Ready,
}

#[derive(Debug)]
struct Slot {
    device: String,
    target: PathBuf,
    state: State,
}

impl Slot {
    fn prepare_with(
        &mut self,
        detach: impl FnOnce() -> io::Result<()>,
        mut attach: impl FnMut() -> io::Result<()>,
    ) -> io::Result<()> {
        match self.state {
            State::Ready => return Ok(()),
            State::Mounted => match detach() {
                // A live process pins the unchanged drive on resume.
                Err(e) if e.kind() == io::ErrorKind::ResourceBusy => {
                    self.state = State::Ready;
                    return Ok(());
                }
                Err(e) => return Err(e),
                Ok(()) => self.state = State::Detached,
            },
            State::Detached => {}
        }
        // Capacity changes can lag behind a paused drive swap.
        let mut delays = [5, 15, 40, 100].into_iter();
        loop {
            match attach() {
                Ok(()) => {
                    self.state = State::Ready;
                    return Ok(());
                }
                Err(e) => {
                    if matches!(
                        e.kind(),
                        io::ErrorKind::PermissionDenied | io::ErrorKind::Unsupported
                    ) {
                        return Err(e);
                    }
                    let Some(ms) = delays.next() else {
                        return Err(e);
                    };
                    tracing::warn!(device = %self.device, target = %self.target.display(), error = %e, ms, "retrying bundle mount");
                    std::thread::sleep(std::time::Duration::from_millis(ms));
                }
            }
        }
    }

    fn prepare(&mut self) -> io::Result<()> {
        #[cfg(target_os = "linux")]
        {
            use nix::mount::{mount, umount2, MntFlags, MsFlags};
            let device = self.device.clone();
            let target = self.target.clone();
            self.prepare_with(
                || umount2(&target, MntFlags::empty()).map_err(Into::into),
                || {
                    mount(
                        Some(device.as_str()),
                        &target,
                        Some("squashfs"),
                        MsFlags::MS_RDONLY,
                        None::<&str>,
                    )
                    .map_err(Into::into)
                },
            )
            .map_err(|e| {
                io::Error::new(
                    e.kind(),
                    format!("bundle {device} -> {}: {e}", target.display()),
                )
            })
        }
        #[cfg(not(target_os = "linux"))]
        self.prepare_with(|| Ok(()), || Ok(()))
    }
}

#[derive(Default)]
pub(crate) struct Bundles {
    agent: Option<Slot>,
    session: Vec<Slot>,
}

impl Bundles {
    pub(crate) fn discover() -> io::Result<Self> {
        if !cfg!(target_os = "linux") {
            return Ok(Self::default());
        }
        let mounts = std::fs::read_to_string("/proc/self/mounts")?;
        let agent = crate::refresh::find_bundle_mount();
        Self::from_mounts(&mounts, agent.as_deref())
    }

    fn from_mounts(mounts: &str, agent: Option<&Path>) -> io::Result<Self> {
        let mut bundles = Self::default();
        for line in mounts.lines() {
            let mut fields = line.split_whitespace();
            let (Some(device), Some(target), Some("squashfs")) =
                (fields.next(), fields.next(), fields.next())
            else {
                continue;
            };
            if !target.starts_with("/opt/engram/dyn/") {
                continue;
            }
            let slot = Slot {
                device: device.into(),
                target: target.into(),
                state: State::Mounted,
            };
            if Some(slot.target.as_path()) == agent {
                bundles.agent = Some(slot);
            } else {
                bundles.session.push(slot);
            }
        }
        if agent.is_some() && bundles.agent.is_none() {
            return Err(io::Error::other("agent bundle is not mounted"));
        }
        Ok(bundles)
    }

    // Never detach a session drive before exec. The next agent must be able
    // to discover it even when the first bind needs to retry the mount.
    pub(crate) fn refresh(&mut self) -> io::Result<crate::refresh::Refresh> {
        if let Some(agent) = &mut self.agent {
            agent.prepare()?;
        }
        crate::refresh::check_and_stage(self.agent.as_ref().map(|s| s.target.as_path()))
    }

    pub(crate) fn bind(&mut self, executable: Option<&Path>) -> io::Result<()> {
        for slot in &mut self.session {
            if let Err(error) = slot.prepare() {
                if executable.is_some_and(|path| path.starts_with(&slot.target)) {
                    return Err(error);
                }
                tracing::warn!(%error, "optional bundle unavailable");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use io::ErrorKind;

    fn slots() -> Bundles {
        Bundles::from_mounts(
            "/dev/vda / ext4 rw\n/dev/vdc /opt/engram/dyn/0 squashfs ro\n/dev/vdd /opt/engram/dyn/1 squashfs ro\n",
            Some(Path::new("/opt/engram/dyn/1")),
        ).unwrap()
    }

    #[test]
    fn detached_slot_keeps_its_device_for_the_next_bind() {
        let mut mounts = slots();
        assert_eq!(mounts.agent.unwrap().device, "/dev/vdd");
        let slot = &mut mounts.session[0];
        let mut attempts = 0;
        slot.prepare_with(
            || Ok(()),
            || {
                attempts += 1;
                Err(ErrorKind::InvalidInput.into())
            },
        )
        .unwrap_err();
        assert_eq!(attempts, 5);
        assert_eq!(slot.device, "/dev/vdc");
        assert_eq!(slot.state, State::Detached);
        slot.prepare_with(|| panic!("already detached"), || Ok(()))
            .unwrap();
        slot.prepare_with(|| panic!("already bound"), || panic!("already bound"))
            .unwrap();
    }

    #[test]
    fn busy_resume_keeps_the_live_mount() {
        let mut mounts = slots();
        let slot = &mut mounts.session[0];
        slot.prepare_with(|| Err(ErrorKind::ResourceBusy.into()), || panic!("busy"))
            .unwrap();
        assert_eq!(slot.state, State::Ready);
    }

    #[test]
    fn transient_failure_retries_but_permission_failure_stops() {
        for (kind, count) in [
            (ErrorKind::InvalidInput, 2),
            (ErrorKind::PermissionDenied, 1),
        ] {
            let mut attempts = 0;
            let outcome = slots().session[0].prepare_with(
                || Ok(()),
                || {
                    attempts += 1;
                    if attempts == 1 {
                        Err(kind.into())
                    } else {
                        Ok(())
                    }
                },
            );
            assert_eq!(outcome.is_ok(), count == 2);
            assert_eq!(attempts, count);
        }
    }
}
