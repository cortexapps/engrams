//! Guest state shared by all control connections.
use crate::{cacerts::CaCertInstaller, remount::Bundles, SpawnHarnessRequest};
use std::io;
use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
};
use tokio::sync::{Mutex, OwnedMutexGuard};

#[derive(Default, Clone)]
pub(crate) struct ProcessContext {
    pub env: HashMap<String, String>,
    pub workdir: Option<String>,
}

#[derive(Default)]
pub struct GuestSession {
    context: RwLock<ProcessContext>,
    bundles: Arc<Mutex<Option<Bundles>>>,
    #[cfg(feature = "harness")]
    harness: crate::harness_supervisor::HarnessSupervisor,
}

#[derive(Debug)]
pub(crate) struct GuestReady {
    pub pid: Option<u32>,
    pub ca_changed: Option<bool>,
}

impl GuestSession {
    pub fn new() -> Arc<Self> {
        // Freeze device identities into the base snapshot before the host
        // can replace the backing files. Retry discovery on initial I/O error.
        let bundles = Bundles::discover()
            .map_err(|error| tracing::warn!(%error, "bundle discovery failed"))
            .ok();
        Arc::new(Self {
            bundles: Arc::new(Mutex::new(bundles)),
            ..Self::default()
        })
    }

    // The guard travels with blocking work so cancellation cannot release
    // another bind into the detach window. Callers keep it through exec.
    pub(crate) async fn prepare<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Bundles) -> io::Result<T> + Send + 'static,
    ) -> io::Result<(OwnedMutexGuard<Option<Bundles>>, T)> {
        let mut lease = self.bundles.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let bundles = match lease.as_mut() {
                Some(bundles) => bundles,
                None => lease.insert(Bundles::discover()?),
            };
            let result = work(bundles)?;
            Ok((lease, result))
        })
        .await
        .map_err(io::Error::other)?
    }

    pub(crate) fn context(&self) -> ProcessContext {
        self.context
            .read()
            .expect("session context poisoned")
            .clone()
    }

    // An empty command binds a plain VM through the same wire frame.
    pub(crate) async fn bind(
        &self,
        req: SpawnHarnessRequest,
        cacerts: &CaCertInstaller,
    ) -> std::io::Result<GuestReady> {
        #[cfg(not(feature = "harness"))]
        if !req.argv.is_empty() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "agent execution is unavailable",
            ));
        }
        let executable = req.argv.first().map(std::path::PathBuf::from);
        let (_lease, ()) = self
            .prepare(move |bundles| bundles.bind(executable.as_deref()))
            .await?;
        let ca_changed = match req.host_ca_pem.as_deref() {
            Some(pem) if !pem.is_empty() => Some(
                cacerts
                    .install(pem)
                    .await
                    .map_err(|e| std::io::Error::new(e.kind(), format!("install_host_ca: {e}")))?,
            ),
            _ => None,
        };
        *self.context.write().expect("session context poisoned") = ProcessContext {
            env: req.session_env.clone(),
            workdir: req.env.get(engram_harness_proto::HARNESS_CWD_ENV).cloned(),
        };
        let mut gate_env = req.session_env.clone();
        gate_env.extend(req.env.clone());
        crate::swap::arm_at_bind(&gate_env);
        #[cfg(feature = "harness")]
        use engram_session_bundles::activate;
        #[cfg(not(feature = "harness"))]
        use engram_session_bundles::activate_guest as activate;
        let report = activate(std::path::Path::new("/"), &gate_env);
        if !report.activated.is_empty() {
            tracing::info!(activated = ?report.activated, "activated session bundles");
        }
        for warning in report.warnings {
            tracing::warn!(%warning, "session bundle activation");
        }
        #[cfg(feature = "harness")]
        if !req.argv.is_empty() {
            let pid = self
                .harness
                .spawn(req)
                .await
                .map_err(|e| std::io::Error::new(e.kind(), format!("spawn_harness: {e}")))?;
            return Ok(GuestReady { pid, ca_changed });
        }
        Ok(GuestReady {
            pid: None,
            ca_changed,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn retry_waits_for_the_first_bind_to_finish_using_its_mounts() {
        let session = GuestSession::new();
        let (lease, ()) = session.prepare(|_| Ok(())).await.unwrap();
        let ca = CaCertInstaller::for_tests();
        let retry = session.bind(
            SpawnHarnessRequest {
                argv: Vec::new(),
                env: HashMap::new(),
                session_env: HashMap::from([("attempt".into(), "retry".into())]),
                host_ca_pem: None,
            },
            &ca,
        );
        tokio::pin!(retry);
        tokio::select! {
            biased;
            _ = &mut retry => panic!("bind entered the mount window"),
            _ = tokio::task::yield_now() => {}
        }
        assert!(session.context().env.is_empty());
        drop(lease);
        retry.await.unwrap();
        assert_eq!(session.context().env["attempt"], "retry");
    }

    #[tokio::test]
    async fn empty_argv_probe_records_session_env_without_spawning() {
        let sup = GuestSession::new();
        let mut session_env = HashMap::new();
        session_env.insert("RUSTC_WRAPPER".to_string(), "sccache".to_string());
        // A readiness probe spawns no child...
        let ready = sup
            .bind(
                SpawnHarnessRequest {
                    argv: vec![],
                    env: HashMap::from([(
                        engram_harness_proto::HARNESS_CWD_ENV.into(),
                        "/project".into(),
                    )]),
                    session_env: session_env.clone(),
                    host_ca_pem: None,
                },
                &CaCertInstaller::for_tests(),
            )
            .await
            .unwrap();
        assert_eq!(ready.pid, None);
        // ...but it DOES record the session env, so a dev_vm session's
        // exec/shell inherit it even though no harness ever spawns.
        assert_eq!(sup.context().env, session_env);
        assert_eq!(sup.context().workdir.as_deref(), Some("/project"));
        // A subsequent probe is still a no-op (no child to clean up).
        let ready = sup
            .bind(
                SpawnHarnessRequest {
                    argv: vec![],
                    env: HashMap::new(),
                    session_env: HashMap::new(),
                    host_ca_pem: None,
                },
                &CaCertInstaller::for_tests(),
            )
            .await
            .unwrap();
        assert_eq!(ready.pid, None);
        assert!(sup.context().env.is_empty());
        assert!(sup.context().workdir.is_none());
    }
    #[cfg(not(feature = "harness"))]
    #[tokio::test]
    async fn refuses_agent_before_binding() {
        let session = GuestSession::new();
        let err = session
            .bind(
                SpawnHarnessRequest {
                    argv: vec!["agent".into()],
                    env: HashMap::new(),
                    session_env: HashMap::from([("KEY".into(), "value".into())]),
                    host_ca_pem: None,
                },
                &CaCertInstaller::for_tests(),
            )
            .await
            .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::Unsupported);
        assert!(session.context().env.is_empty());
    }
}
