//! Managed policy records share the binding store's crash and identity checks.
use crate::bindings::BindingStore;
use engram_core::{types::managed_deny::*, SessionId};
use serde::{Deserialize, Serialize};
use std::io::Write;

#[derive(Clone, Serialize, Deserialize)]
pub struct ManagedRecord {
    pub version: u32,
    pub context: ManagedPolicyContext,
    pub egress: engram_core::types::egress::SessionEgressPolicy,
    pub applied: Option<ManagedAppliedState>,
    pub expected: Option<ManagedAppliedState>,
    pub accepted_host_incarnation: String,
    pub accepted_proxy_incarnation: String,
}
fn io_invalid(e: impl std::fmt::Display) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string())
}
fn write_atomic(
    store: &BindingStore,
    sid: SessionId,
    suffix: &str,
    bytes: &[u8],
) -> std::io::Result<()> {
    let path = store.directory().join(format!("{sid}.{suffix}"));
    let temp = path.with_extension(format!("{suffix}.partial"));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    std::fs::rename(temp, path)?;
    std::fs::File::open(store.directory())?.sync_all()
}
pub fn persist(store: &BindingStore, record: &ManagedRecord) -> std::io::Result<()> {
    let sid = record.context.target.session_id;
    // This completeness marker makes a missing record distinguishable from no policy.
    write_atomic(store, sid, "managed-required", b"1")?;
    let body = serde_json::to_string(record).map_err(io_invalid)?;
    write_atomic(
        store,
        sid,
        "managed",
        &crate::durable_envelope::seal(&sid.to_string(), &body),
    )
}
pub fn read_record(store: &BindingStore, sid: SessionId) -> std::io::Result<Option<ManagedRecord>> {
    let path = store.directory().join(format!("{sid}.managed"));
    let bytes = match std::fs::read(path) {
        Ok(v) => v,
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                && !store
                    .directory()
                    .join(format!("{sid}.managed-required"))
                    .exists() =>
        {
            return Ok(None)
        }
        Err(e) => return Err(e),
    };
    if std::fs::read(store.directory().join(format!("{sid}.managed-required")))? != b"1" {
        return Err(io_invalid("invalid managed completeness marker"));
    }
    let body = crate::durable_envelope::open(&bytes, &sid.to_string()).map_err(io_invalid)?;
    let record: ManagedRecord = serde_json::from_slice(&body).map_err(io_invalid)?;
    record.context.validate().map_err(io_invalid)?;
    if record.version != 1
        || record.context.target.session_id != sid
        || record.egress.session_id != sid
        || record.egress.sandbox_id != record.context.target.sandbox_id
    {
        return Err(io_invalid("invalid managed record identity"));
    }
    record
        .egress
        .managed_deny
        .as_ref()
        .ok_or_else(|| io_invalid("missing managed deny"))?
        .validate()
        .map_err(io_invalid)?;
    if let Some(applied) = &record.applied {
        applied.validate().map_err(io_invalid)?;
        if applied.context != record.context
            || Some(&applied.policy) != record.egress.managed_deny.as_ref()
        {
            return Err(io_invalid(
                "managed applied marker differs from desired policy",
            ));
        }
    }
    Ok(Some(record))
}
