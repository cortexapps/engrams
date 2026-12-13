//! Trait-layer tests for `MetadataStore::mark_host_dead_if_lease_expired`.
//!
//! The actual detector loop (advisory locks, polling cadence, NOTIFY
//! emission) is Postgres-specific and tested separately against a
//! live database (`#[ignore]`'d). What we lock down here is the
//! semantic contract of the trait method itself: which sessions get
//! transitioned, which don't, and how the affected-list is reported.
//! Both Postgres and Mock impls must match these assertions.

// tests drive a live system; wall clock/OS entropy here is input, not a decision source (ADR 0098 D1)
#![allow(clippy::disallowed_methods)]

use engram_core::types::BindingDisposition;
use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use engram_core::traits::MetadataStore;
use engram_core::types::{
    HostRecord, HostStatus, PersistedEvent, Session, SessionSpec, SessionState, SnapshotRecord,
};
use engram_core::{HostId, MetaError, SessionId};
use parking_lot::Mutex;

#[derive(Default)]
struct MiniMeta {
    sessions: Mutex<HashMap<SessionId, Session>>,
}

#[async_trait]
impl MetadataStore for MiniMeta {
    async fn create_session(&self, spec: SessionSpec) -> Result<SessionId, MetaError> {
        let id = SessionId::new();
        self.sessions.lock().insert(
            id,
            Session {
                id,
                status: SessionState::Pending,
                host_id: None,
                sandbox_id: None,
                created_at: Utc::now(),
                image: spec.image,
                mode: spec.mode,
                last_active_at: Utc::now(),
                last_event_at: None,
                first_active_at: None,
                terminated_at: None,
                park_rung: 0,
                parked_at: None,
                suggested_title: None,
                labels: Default::default(),
            },
        );
        Ok(id)
    }
    async fn transition_session_created(
        &self,
        session_id: SessionId,
        sandbox_id: engram_core::SandboxId,
    ) -> Result<u64, MetaError> {
        let mut g = self.sessions.lock();
        let s = g.get_mut(&session_id).ok_or(MetaError::NotFound)?;
        s.status = SessionState::Created;
        s.sandbox_id = Some(sandbox_id);
        s.last_active_at = Utc::now();
        Ok(1)
    }
    async fn reserve_and_persist_create(
        &self,
        _ws: engram_core::traits::SessionCreateWriteSet,
        _candidates: &[HostId],
        _affinity_len: usize,
    ) -> Result<engram_core::traits::CreateDisposition, MetaError> {
        unreachable!("dead-host tests seed sessions via create_session, not the create path")
    }
    async fn get_session(&self, id: SessionId) -> Result<Session, MetaError> {
        self.sessions
            .lock()
            .get(&id)
            .cloned()
            .ok_or(MetaError::NotFound)
    }
    async fn list_active_sessions_with_labels(
        &self,
        selector: &engram_core::types::SessionLabels,
    ) -> Result<Vec<Session>, MetaError> {
        Ok(self
            .sessions
            .lock()
            .values()
            .filter(|s| selector.matches(&s.labels))
            .cloned()
            .collect())
    }
    async fn transition_session(
        &self,
        id: SessionId,
        target: SessionState,
        _disposition: BindingDisposition,
    ) -> Result<SessionState, MetaError> {
        let mut g = self.sessions.lock();
        let s = g.get_mut(&id).ok_or(MetaError::NotFound)?;
        let prev = s.status;
        prev.try_transition_to(target)
            .map_err(|e| MetaError::Conflict(e.to_string()))?;
        s.status = target;
        Ok(prev)
    }
    async fn assign_session_host(
        &self,
        id: SessionId,
        host_id: Option<HostId>,
    ) -> Result<(), MetaError> {
        let mut g = self.sessions.lock();
        let s = g.get_mut(&id).ok_or(MetaError::NotFound)?;
        s.host_id = host_id;
        Ok(())
    }
    async fn upsert_host(&self, _h: HostRecord) -> Result<(), MetaError> {
        Ok(())
    }
    async fn list_active_hosts(&self) -> Result<Vec<HostRecord>, MetaError> {
        Ok(Vec::new())
    }
    async fn set_host_status(&self, _id: HostId, _s: HostStatus) -> Result<(), MetaError> {
        Ok(())
    }
    async fn touch_host_heartbeat(
        &self,
        _id: HostId,
        _hb: engram_core::types::host::HostHeartbeat,
    ) -> Result<engram_core::types::host::HeartbeatAck, MetaError> {
        Ok(engram_core::types::host::HeartbeatAck::Accepted)
    }
    async fn set_host_cordon(
        &self,
        _: HostId,
        _: Option<engram_core::types::host::CordonOwner>,
        _: Option<&str>,
    ) -> Result<(), MetaError> {
        Ok(())
    }
    async fn mark_host_dead_if_lease_expired(
        &self,
        host_id: HostId,
    ) -> Result<Vec<(SessionId, SessionState)>, MetaError> {
        let mut g = self.sessions.lock();
        let mut affected = Vec::new();
        for s in g.values_mut() {
            if s.host_id == Some(host_id) && !s.status.is_terminal() {
                let prev = s.status;
                s.host_id = None;
                s.sandbox_id = None;
                s.status = SessionState::HostLost;
                s.last_active_at = Utc::now();
                affected.push((s.id, prev));
            }
        }
        Ok(affected)
    }
    async fn record_snapshot(&self, _s: SnapshotRecord) -> Result<bool, MetaError> {
        Ok(true)
    }
    async fn list_snapshots_for_session(
        &self,
        _id: SessionId,
    ) -> Result<Vec<SnapshotRecord>, MetaError> {
        Ok(Vec::new())
    }
    async fn latest_snapshot_for_session(
        &self,
        _id: SessionId,
    ) -> Result<Option<SnapshotRecord>, MetaError> {
        Ok(None)
    }
    async fn append_session_event(
        &self,
        _s: SessionId,
        _k: &str,
        _p: serde_json::Value,
    ) -> Result<i64, MetaError> {
        Ok(0)
    }
    async fn list_session_events_window(
        &self,
        _s: SessionId,
        _cursor: engram_core::types::EventCursor,
        _limit: i64,
        _kinds: &[String],
        _tool_names: &[String],
    ) -> Result<Vec<PersistedEvent>, MetaError> {
        Ok(Vec::new())
    }
    async fn insert_artifact(
        &self,
        _: uuid::Uuid,
        _: SessionId,
        _: &str,
        _: &str,
        _: i64,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<(), MetaError> {
        Ok(())
    }
    async fn get_artifact(
        &self,
        _: SessionId,
        _: uuid::Uuid,
    ) -> Result<Option<engram_core::types::ArtifactRow>, MetaError> {
        Ok(None)
    }
    async fn artifact_usage(&self, _: SessionId) -> Result<(i64, i64), MetaError> {
        Ok((0, 0))
    }
    async fn upsert_registry_credential(
        &self,
        _: engram_core::types::RegistryCredential,
    ) -> Result<(), MetaError> {
        Ok(())
    }
    async fn list_registry_credentials(
        &self,
    ) -> Result<Vec<engram_core::types::RegistryCredential>, MetaError> {
        Ok(Vec::new())
    }
    async fn registry_credential_for_host(
        &self,
        _: &str,
    ) -> Result<Option<engram_core::types::RegistryCredential>, MetaError> {
        Ok(None)
    }
    async fn delete_registry_credential(&self, _: &str) -> Result<(), MetaError> {
        Ok(())
    }
    // ADR 0021 P1.5a: the four harness-pack trait methods were retired with the registry.
    async fn upsert_enabled_image(
        &self,
        _: engram_core::types::EnabledImage,
    ) -> Result<(), MetaError> {
        Ok(())
    }
    async fn list_enabled_images(
        &self,
    ) -> Result<Vec<engram_core::types::EnabledImage>, MetaError> {
        Ok(Vec::new())
    }
    async fn get_enabled_image(
        &self,
        _: &str,
    ) -> Result<Option<engram_core::types::EnabledImage>, MetaError> {
        Ok(None)
    }
    async fn get_enabled_image_any(
        &self,
        _: &str,
    ) -> Result<Option<engram_core::types::EnabledImage>, MetaError> {
        Ok(None)
    }
    async fn soft_delete_enabled_image(
        &self,
        _: &str,
    ) -> Result<engram_core::traits::DisableEnabledImageOutcome, MetaError> {
        Ok(engram_core::traits::DisableEnabledImageOutcome::Disabled)
    }
    async fn delete_enabled_image(&self, _: &str) -> Result<(), MetaError> {
        Ok(())
    }
    async fn get_session_secrets(
        &self,
        _: SessionId,
    ) -> Result<Option<engram_core::types::SessionSecrets>, MetaError> {
        Ok(None)
    }
    async fn delete_session_secrets(&self, _: SessionId) -> Result<(), MetaError> {
        Ok(())
    }
    async fn get_session_capabilities(
        &self,
        _: engram_core::SessionId,
    ) -> Result<Vec<engram_core::types::capability::Capability>, engram_core::MetaError> {
        Ok(Vec::new())
    }
    async fn get_session_credential_values(
        &self,
        _: engram_core::SessionId,
    ) -> Result<Option<engram_core::types::SessionSecrets>, engram_core::MetaError> {
        unreachable!("no dead-host test resolves a session_value entry")
    }
    async fn get_session_integration_policy(
        &self,
        _: engram_core::SessionId,
    ) -> Result<Option<String>, engram_core::MetaError> {
        Ok(None)
    }
}

async fn seed_session(meta: &MiniMeta, host: HostId, status: SessionState) -> SessionId {
    use engram_core::types::session::SessionMode;
    let id = meta
        .create_session(SessionSpec {
            image: "localhost:5001/demo:warm-test".into(),
            mode: SessionMode::Agent,
        })
        .await
        .unwrap();
    meta.assign_session_host(id, Some(host)).await.unwrap();
    // Walk the ADR 0015 M2 legality table from Pending to `status`.
    // Tests interact with `transition_session` exactly the way prod
    // does — no escape hatch — so the seed helper reaches each target
    // via the same transitions the running coord would.
    for step in legal_path_from_pending(status) {
        meta.transition_session(id, *step, BindingDisposition::Retain)
            .await
            .unwrap();
    }
    id
}

fn legal_path_from_pending(target: SessionState) -> &'static [SessionState] {
    use SessionState::*;
    match target {
        Pending => &[],
        Queued => &[Queued],
        Created => &[Created],
        Active => &[Created, Active],
        Unreachable => &[Created, Active, Unreachable],
        Parked => &[Created, Active, Evicting, Parked],
        Idle => &[Created, Active, Idle],
        HostLost => &[Created, Active, HostLost],
        Evacuating => &[Created, Active, Evacuating],
        Evicting => &[Created, Active, Evicting],
        Failed => &[Failed],
        Completed => &[Created, Active, Completed],
        Dead => &[Created, Active, Dead],
    }
}

#[tokio::test]
async fn evacuates_active_and_idle_sessions_clears_host_id() {
    let meta = MiniMeta::default();
    let host = HostId::new();
    let s_active = seed_session(&meta, host, SessionState::Active).await;
    let s_idle = seed_session(&meta, host, SessionState::Idle).await;

    let affected = meta.mark_host_dead_if_lease_expired(host).await.unwrap();

    // ADR 0015 M2: bulk transition lands the sessions in HostLost
    // and reports each affected session's previous state so the
    // caller can emit honest StatusChanged events.
    let mut by_id: std::collections::HashMap<SessionId, SessionState> =
        affected.into_iter().collect();
    assert_eq!(
        by_id.remove(&s_active),
        Some(SessionState::Active),
        "Active session must report Active as its prev state"
    );
    assert_eq!(
        by_id.remove(&s_idle),
        Some(SessionState::Idle),
        "Idle session must report Idle as its prev state"
    );
    assert!(by_id.is_empty(), "no other sessions should be affected");

    let s_active_row = meta.get_session(s_active).await.unwrap();
    assert_eq!(s_active_row.status, SessionState::HostLost);
    assert_eq!(s_active_row.host_id, None);

    let s_idle_row = meta.get_session(s_idle).await.unwrap();
    assert_eq!(s_idle_row.status, SessionState::HostLost);
    assert_eq!(s_idle_row.host_id, None);
}

#[tokio::test]
async fn skips_terminal_sessions_even_on_dead_host() {
    // Completed and Failed sessions are sticky — they don't get
    // re-routed even if their last host_id pointed at a dead host.
    // Otherwise the next access to a deleted session would attempt
    // to revive it via /resume.
    let meta = MiniMeta::default();
    let host = HostId::new();
    let s_done = seed_session(&meta, host, SessionState::Completed).await;
    let s_failed = seed_session(&meta, host, SessionState::Failed).await;
    let s_active = seed_session(&meta, host, SessionState::Active).await;

    let affected = meta.mark_host_dead_if_lease_expired(host).await.unwrap();

    assert_eq!(
        affected,
        vec![(s_active, SessionState::Active)],
        "only the non-terminal session should be reassigned"
    );
    assert_eq!(
        meta.get_session(s_done).await.unwrap().status,
        SessionState::Completed,
        "completed must stay completed"
    );
    assert_eq!(
        meta.get_session(s_failed).await.unwrap().status,
        SessionState::Failed
    );
}

#[tokio::test]
async fn does_not_touch_sessions_on_other_hosts() {
    let meta = MiniMeta::default();
    let dead_host = HostId::new();
    let live_host = HostId::new();
    let s_dead = seed_session(&meta, dead_host, SessionState::Active).await;
    let s_live = seed_session(&meta, live_host, SessionState::Active).await;

    let affected = meta
        .mark_host_dead_if_lease_expired(dead_host)
        .await
        .unwrap();

    assert_eq!(affected, vec![(s_dead, SessionState::Active)]);

    let s_live_row = meta.get_session(s_live).await.unwrap();
    assert_eq!(
        s_live_row.host_id,
        Some(live_host),
        "sessions on a different host must keep their host_id"
    );
    assert_eq!(s_live_row.status, SessionState::Active);
}

#[tokio::test]
async fn idempotent_on_already_dead_host() {
    // A second call on the same dead host returns an empty vec and
    // doesn't error — important because the detector loop may race
    // with a `pg_notify` arrival, both trying to act on the same
    // host. The second caller just gets nothing to do.
    let meta = MiniMeta::default();
    let host = HostId::new();
    let _s = seed_session(&meta, host, SessionState::Active).await;

    let first = meta.mark_host_dead_if_lease_expired(host).await.unwrap();
    assert_eq!(first.len(), 1);

    let second = meta.mark_host_dead_if_lease_expired(host).await.unwrap();
    assert!(
        second.is_empty(),
        "second call on an already-evacuated host must return empty"
    );
}

#[tokio::test]
async fn host_with_no_sessions_returns_empty() {
    let meta = MiniMeta::default();
    let lonely_host = HostId::new();
    let affected = meta
        .mark_host_dead_if_lease_expired(lonely_host)
        .await
        .unwrap();
    assert!(affected.is_empty());
}

#[tokio::test]
async fn arc_dyn_metadata_store_dispatches_correctly() {
    // The detector takes `Arc<dyn MetadataStore>`; verify dynamic
    // dispatch reaches the same impl. (Compile-time check + smoke
    // call.)
    let meta: Arc<dyn MetadataStore> = Arc::new(MiniMeta::default());
    let result = meta.mark_host_dead_if_lease_expired(HostId::new()).await;
    assert!(result.is_ok());
}

use engram_coordinator as coordinator;
#[path = "support/teleport.rs"]
pub mod teleport_support;

#[tokio::test]
async fn skips_sessions_with_open_teleport_as_source() {
    let rig = teleport_support::Rig::sim().await;
    let meta = &rig.state.services.meta;
    assert!(meta
        .mark_host_dead_if_lease_expired(rig.row.source_host_id)
        .await
        .unwrap()
        .is_empty());
    let session = meta.get_session(rig.row.session_id).await.unwrap();
    assert_eq!(session.status, SessionState::Evacuating);
    assert_eq!(session.sandbox_id, Some(rig.source.sandbox));
}
