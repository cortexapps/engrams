//! Process backend and its synthetic host heartbeat.
use super::{Cli, CoordinatorError, PostgresStore, RunMode, SandboxBackendChoice};
use engram_core::{
    traits::{MetadataStore, SandboxBackend},
    HostId,
};
use std::sync::Arc;

fn in_process_heartbeat(
    ready_images: Vec<String>,
    current_bundles: Vec<engram_core::types::sandbox::AuxBundleRef>,
) -> engram_core::types::host::HostHeartbeat {
    engram_core::types::host::HostHeartbeat {
        status: engram_core::types::host::HostStatus::Ready,
        capacity: engram_core::types::host::HostCapacity {
            total_gb: 0,
            used_gb: 0,
            total_mib: 0,
            used_mib: 0,
            running_sandboxes: 0,
        },
        utilization: Default::default(),
        ready_images,
        current_bundles,
        // ADR 0035 amendment D2: the in-process (--mode=all) host never reports
        // per-sandbox attachments; the Process backend keeps no
        // attachment record.
        sandbox_bundles: Vec::new(),
        total_vcpus: 0,
        wire_version: engram_protocol::WIRE_VERSION,
        stages_images: false,
        capabilities: engram_core::types::host::HostCapabilities::default(),
        lease_renew_until: None,
    }
}

async fn touch_in_process_host<M: MetadataStore + ?Sized>(
    meta: &M,
    host_id: HostId,
    ready_images: Vec<String>,
    current_bundles: Vec<engram_core::types::sandbox::AuxBundleRef>,
) -> Result<(), engram_core::MetaError> {
    match meta
        .touch_host_heartbeat(host_id, in_process_heartbeat(ready_images, current_bundles))
        .await?
    {
        engram_core::types::host::HeartbeatAck::Accepted => Ok(()),
        engram_core::types::host::HeartbeatAck::Refused(status) => Err(
            engram_core::MetaError::Conflict(format!("host is {}", status.as_str())),
        ),
    }
}

pub(super) async fn prepare(
    cli: &Cli,
    pg: &PostgresStore,
    clock: &dyn engram_core::traits::Clock,
) -> Result<Option<(HostId, Arc<dyn SandboxBackend>)>, CoordinatorError> {
    if !matches!(cli.mode, RunMode::All) {
        tracing::info!(
            "coordinator started without a local backend; waiting for hosts on /api/hosts/connect"
        );
        return Ok(None);
    }
    // Keep the host row stable across restarts for existing session and snapshot references.
    let in_proc_host: HostId = uuid::Uuid::parse_str("00000000-0000-4000-8000-000000000a11")
        .expect("stable in-proc host UUID must parse")
        .into();
    if !matches!(cli.sandbox_backend, SandboxBackendChoice::Process) {
        return Err(CoordinatorError::Config(
                "--mode=all supports --sandbox-backend=process only; run `engram-host-agent` \
                 for firecracker/vz (split coordinator + host-agent topology, ENGRAM_MODE=coordinator \
                 on this binary)"
                    .into(),
            ));
    }
    if std::env::var("ENGRAM_ALLOW_INSECURE_PROCESS_BACKEND").as_deref() != Ok("1") {
        return Err(CoordinatorError::Config(
            "--sandbox-backend=process is DEV-ONLY and provides NO isolation; set \
                 ENGRAM_ALLOW_INSECURE_PROCESS_BACKEND=1 to acknowledge and enable it"
                .into(),
        ));
    }
    tracing::warn!(
        "⚠️  DEV-ONLY ProcessBackend: sessions run as un-isolated host subprocesses \
             (ADR 0023). NEVER use with untrusted input or in production."
    );
    let local_backend: Arc<dyn SandboxBackend> = Arc::new(
        engram_sandbox_process::ProcessBackend::new(cli.sandbox_work_dir.clone()),
    );

    let process_current_bundles = engram_sandbox_process::ProcessBackend::current_bundles();
    let process_ready_images = engram_sandbox_process::ProcessBackend::ready_images();
    let host_record = engram_core::types::HostRecord {
        id: in_proc_host,
        hostname: "in-process".into(),
        cloud_metadata: engram_core::types::host::HostMetadata::default(),
        capacity: engram_core::types::host::HostCapacity {
            total_gb: 0,
            used_gb: 0,
            total_mib: 0,
            used_mib: 0,
            running_sandboxes: 0,
        },
        utilization: Default::default(),
        status: engram_core::types::host::HostStatus::Ready,
        last_heartbeat_at: clock.now_utc(),
        host_addr: None,
        // Registration writes identity and capacity only. The heartbeat
        // below owns all scheduling state, including these catalogs.
        ready_images: Vec::new(),
        current_bundles: Vec::new(),
        sandbox_bundles: Vec::new(),
        cordoned: false,
        cordon_owner: None,
        cordon_reason: None,
        retire_requested_at: None,
        retired_at: None,
        total_vcpus: 0,
        // Issue #229: the in-process host runs this very binary, so it
        // is trivially on the coordinator's wire version.
        wire_version: engram_protocol::WIRE_VERSION,
        // ADR 0036 amendment (issue #538): the in-process Process
        // backend never spawns the image-prefetch supervisor (no
        // chunk_store/chunk_cache) — the enable scanner's prestage
        // stage treats this host as ineligible, same posture as any
        // dev/Process-backend host, and passes vacuously.
        stages_images: false,
        capabilities: engram_core::types::host::HostCapabilities::default(),
        // ADR 0116 A-D3: the in-process host leases like any other —
        // register replaces the deadline, the in-process heartbeat
        // loop renews it.
        lease_expires_at: Some(clock.now_utc() + engram_coordinator::config::host_lease_ttl()),
        lease_state: Default::default(),
        lease_epoch: 0,
    };
    if let Err(e) = engram_core::traits::MetadataStore::upsert_host(pg, host_record).await {
        return Err(CoordinatorError::Config(format!(
            "register in-process host in postgres: {e}"
        )));
    }
    touch_in_process_host(
        pg,
        in_proc_host,
        process_ready_images.clone(),
        process_current_bundles,
    )
    .await
    .map_err(|e| {
        CoordinatorError::Config(format!(
            "publish in-process host scheduling state in postgres: {e}"
        ))
    })?;
    // Keep the row's `last_heartbeat_at` fresh so the dead-host
    // detector doesn't reap our own in-process host. The
    // multi-host path uses the WS dialer's heartbeat loop for
    // this; --mode=all stamps the timestamp directly.
    let pg_for_hb = pg.clone();
    let ready_images_for_hb = process_ready_images;
    tokio::spawn(async move {
        let mut tick = engram_core::periodic(std::time::Duration::from_secs(5));
        // Startup published a synchronous heartbeat. Wait one full
        // interval before the recurring heartbeat.
        tick.tick().await;
        loop {
            tick.tick().await;
            if let Err(e) = touch_in_process_host(
                &pg_for_hb,
                in_proc_host,
                ready_images_for_hb.clone(),
                engram_sandbox_process::ProcessBackend::current_bundles(),
            )
            .await
            {
                tracing::warn!(error = %e, "in-process heartbeat persist failed");
            }
        }
    });
    tracing::info!(
        host_id = %in_proc_host,
        "registered in-process host as LocalHostClient",
    );

    Ok(Some((in_proc_host, local_backend)))
}
#[cfg(test)]
mod tests {
    use super::*;
    use engram_core::traits::Clock;
    use engram_core::types::host::{HostCapacity, HostRecord, HostStatus};
    use engram_core::types::sandbox::AuxBundleRef;

    #[tokio::test(start_paused = true)]
    async fn in_process_heartbeat_publishes_scheduling_catalogs() {
        let clock = engram_sim::SimClock::new();
        let meta = engram_sim::SimMetadataStore::new(
            clock.clone(),
            Arc::new(engram_sim::SimEntropy::seeded(0xB00D1E)),
        );
        let host_id: HostId = uuid::Uuid::parse_str("00000000-0000-4000-8000-000000000a11")
            .expect("valid host id")
            .into();
        let ready_images = vec!["sha256:image".to_owned()];
        let current_bundles = vec![AuxBundleRef {
            drive_id: "harness-codex".to_owned(),
            sha256: "sha256:bundle".to_owned(),
        }];

        meta.upsert_host(HostRecord {
            id: host_id,
            hostname: "in-process".to_owned(),
            cloud_metadata: Default::default(),
            capacity: HostCapacity {
                total_gb: 0,
                used_gb: 0,
                total_mib: 0,
                used_mib: 0,
                running_sandboxes: 0,
            },
            utilization: Default::default(),
            status: HostStatus::Ready,
            last_heartbeat_at: clock.now_utc(),
            host_addr: None,
            // The registration contract ignores these fields. This mirrors
            // the ProcessBackend startup sequence and proves that the
            // heartbeat is the step that makes the catalogs schedulable.
            ready_images: ready_images.clone(),
            current_bundles: current_bundles.clone(),
            sandbox_bundles: Vec::new(),
            cordoned: false,
            cordon_owner: None,
            cordon_reason: None,
            retire_requested_at: None,
            retired_at: None,
            total_vcpus: 0,
            wire_version: engram_protocol::WIRE_VERSION,
            stages_images: false,
            capabilities: Default::default(),
            lease_expires_at: None,
            lease_state: Default::default(),
            lease_epoch: 0,
        })
        .await
        .expect("register host");

        let registered = meta.list_active_hosts().await.expect("list hosts");
        assert!(registered[0].ready_images.is_empty());
        assert!(registered[0].current_bundles.is_empty());

        touch_in_process_host(
            meta.as_ref(),
            host_id,
            ready_images.clone(),
            current_bundles.clone(),
        )
        .await
        .expect("publish heartbeat");

        let advertised = meta.list_active_hosts().await.expect("list hosts");
        assert_eq!(advertised[0].ready_images, ready_images);
        assert_eq!(advertised[0].current_bundles, current_bundles);
    }
}
