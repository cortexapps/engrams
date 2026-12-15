//! Issue #529 end-to-end: host-durable eviction finalize survives a
//! host-agent process death mid-upload, against a REAL Firecracker
//! microVM.
//!
//! What this pins (the property the whole redesign exists for):
//!
//!   1. `snapshot_begin` on a real FC guest durably persists the
//!      `EvictionFinalizeRecord` (+ the pending disk checkpoints)
//!      BEFORE returning.
//!   2. "Generation A" (the host-agent process that started the
//!      finalize) is simulated as DYING mid-upload: its spawned
//!      finalize job is frozen (gated on the first chunk-store blob
//!      PUT) rather than allowed to complete, standing in for a SIGKILL
//!      between the durable persist and the upload finishing.
//!   3. "Generation B" — an entirely FRESH `PooledBackend` +
//!      `FirecrackerBackend` (disjoint in-RAM state: its own
//!      `capture_gates`, `pending_finalizes`, no knowledge of
//!      generation A's sandbox) pointed at the SAME `work_dir` — runs
//!      the SAME startup sequence a real host-agent restart runs
//!      (`live_attach::reattach_pass` to rejoin the still-live VM, then
//!      `resume_pending_finalizes` to re-drive the record from disk
//!      alone) and completes the finalize independently.
//!   4. The resulting durable `CheckpointRecord { kind: EvictionFinal }`
//!      restores cleanly with the planted marker byte-identical — zero
//!      guest-turn loss, the acceptance criterion this issue exists to
//!      satisfy.
//!
//! Sized to the property, not to realism: one guest, one marker, one
//! capture. No long sleeps — the gate is a `Notify`, not a timeout.
//!
//! Gating mirrors `checkpoint_chain.rs` (Linux + KVM + firecracker +
//! Docker + musl agentd). Run on the dev-vm:
//!
//! ```sh
//! cargo build -p engram-agentd --target x86_64-unknown-linux-musl --release
//! eval "$(bash crates/engram-sandbox-firecracker/scripts/fetch-fc-test-artifacts.sh)"
//! cargo test -p engram-host-agent --test eviction_finalize_redrive -- --ignored --nocapture
//! ```
// tests drive a live system; wall clock/OS entropy here is input, not a decision source (ADR 0098 D1)
#![allow(clippy::disallowed_methods)]
#![cfg(target_os = "linux")]

mod common;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use engram_core::traits::sandbox::SandboxBackend;
use engram_core::types::ids::SandboxId;
use engram_core::types::sandbox::{CpuLimit, DiskLimit, ExecRequest, MemoryLimit, SandboxSpec};
use engram_host_agent::checkpoint::CheckpointRecord;
use engram_host_agent::pooled_backend::PooledBackend;
use engram_rootfs_materializer::{InitInjection, Transport};
use engram_sandbox_firecracker::{FirecrackerBackend, FirecrackerConfig, ENGRAM_AGENTD_PORT};
use futures::StreamExt;

/// A `BlobStorage` whose first `put_streaming` after [`Self::arm`] blocks
/// until released. Armed just before the eviction capture, it freezes
/// generation A's finalize job mid-upload so generation B's redrive has
/// real, unfinished work to pick up. The create before it writes a
/// manifest of its own, so the gate starts disarmed.
struct GateFirstPut {
    inner: engram_storage_local::LocalBlobStorage,
    gate: Arc<tokio::sync::Notify>,
    spent: AtomicBool,
}

impl GateFirstPut {
    fn arm(&self) {
        self.spent.store(false, Ordering::SeqCst);
    }
}
#[async_trait::async_trait]
impl engram_core::traits::BlobStorage for GateFirstPut {
    async fn put_streaming(
        &self,
        key: &str,
        body: engram_core::traits::ByteStream,
    ) -> Result<u64, engram_core::error::BlobError> {
        if !self.spent.swap(true, Ordering::SeqCst) {
            self.gate.notified().await;
        }
        self.inner.put_streaming(key, body).await
    }
    async fn get_streaming(
        &self,
        key: &str,
    ) -> Result<engram_core::traits::ByteStream, engram_core::error::BlobError> {
        self.inner.get_streaming(key).await
    }
    async fn head(
        &self,
        key: &str,
    ) -> Result<engram_core::traits::BlobObjectMeta, engram_core::error::BlobError> {
        self.inner.head(key).await
    }
    async fn delete(&self, key: &str) -> Result<(), engram_core::error::BlobError> {
        self.inner.delete(key).await
    }
    async fn list_prefix(
        &self,
        prefix: &str,
    ) -> Result<Vec<String>, engram_core::error::BlobError> {
        self.inner.list_prefix(prefix).await
    }
}

#[tokio::test]
#[ignore = "requires Linux + KVM + firecracker + Docker; bakes a rootfs and boots microVMs"]
async fn eviction_finalize_survives_a_simulated_host_agent_death_mid_upload() {
    // ---- gating (same as checkpoint_chain.rs) ----
    let kernel = match std::env::var("FC_TEST_KERNEL") {
        Ok(p) => std::path::PathBuf::from(p),
        Err(_) => {
            eprintln!("SKIP: FC_TEST_KERNEL not set");
            return;
        }
    };
    if !Path::new("/dev/kvm").exists() {
        eprintln!("SKIP: /dev/kvm not present");
        return;
    }
    for bin in ["firecracker", "mksquashfs"] {
        if std::env::var_os("PATH")
            .map(|p| !std::env::split_paths(&p).any(|d| d.join(bin).is_file()))
            .unwrap_or(true)
        {
            eprintln!("SKIP: {bin} not on PATH");
            return;
        }
    }
    let Some(busybox) = common::find_busybox() else {
        eprintln!("SKIP: no static busybox (apt install busybox-static or set BUSYBOX_STATIC)");
        return;
    };
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let agent = Path::new(&manifest_dir)
        .join("../../target/x86_64-unknown-linux-musl/release/engram-agentd");
    if !agent.exists() {
        eprintln!(
            "SKIP: musl engram-agentd not built at {} — \
             cargo build -p engram-agentd --target x86_64-unknown-linux-musl --release",
            agent.display(),
        );
        return;
    }

    // ---- 1. Bake an agentd-injected rootfs (docker-free, ADR 0080 §D) ----
    let images = tempfile::tempdir().expect("images dir");
    let work = tempfile::tempdir().expect("work dir");
    let blob_root = work.path().join("blob");
    let local_blob = engram_storage_local::LocalBlobStorage::new(blob_root.clone());
    let bake_blob: Arc<dyn engram_core::traits::BlobStorage> = Arc::new(
        engram_storage_local::LocalBlobStorage::new(blob_root.clone()),
    );
    let bake_chunk_store = engram_chunk_store::ChunkStore::new(bake_blob);
    let outcome = common::bake_fixture_ext4(
        &images.path().join("rootfs.ext4"),
        &bake_chunk_store,
        &busybox,
        Some(InitInjection {
            vsock_port: ENGRAM_AGENTD_PORT,
            transport: Transport::Vsock,
            init_script: None,
        }),
        |_tree| Ok(()),
    )
    .await;

    // ---- 2. Generation A: PooledBackend wrapping a GATED chunk store ----
    let gate = Arc::new(tokio::sync::Notify::new());
    let gated = Arc::new(GateFirstPut {
        inner: local_blob,
        gate: gate.clone(),
        spent: AtomicBool::new(true),
    });
    let gated_chunk_store = engram_chunk_store::ChunkStore::new(gated.clone());

    let mut cfg = FirecrackerConfig::with_kernel(kernel.clone());
    cfg.net_pool = None;
    // ADR 0080: agentd rides its reserved bundle slot — stage the fixture
    // bundle and point the backend at it.
    let staged = common::stage_agentd_bundle(&work.path().join("bundles"), &agent);
    cfg.bundle_dir = staged.bundle_dir.clone();
    common::resume_through_uffd(&mut cfg, &blob_root);
    cfg.track_dirty_pages = true; // required for snapshot_begin's diff-checkpoint gate
    cfg.default_boot_args = "console=ttyS0 reboot=k panic=1 pci=off init=/sbin/engram-init".into();
    let inner_a = Arc::new(FirecrackerBackend::new(work.path(), cfg.clone()));
    let checkpoint_dir = work.path().join("checkpoints");
    let pooled_a = Arc::new(
        PooledBackend::new(inner_a)
            .with_chunk_store(gated_chunk_store.clone())
            .with_session_volumes(common::session_volumes(work.path(), &gated_chunk_store))
            .with_checkpoint_dir(checkpoint_dir.clone()),
    );
    pooled_a.set_self_ref(&pooled_a);

    let spec = SandboxSpec {
        image: "engram-evict-finalize-test".into(),
        rootfs_source: None,
        image_uri: None,
        rootfs_manifest: Some(
            common::fork_lineage(&gated_chunk_store, outcome.disk_manifest).await,
        ),
        cpu: CpuLimit { vcpus: 1 },
        memory: MemoryLimit { max_mib: 256 },
        disk: DiskLimit { max_gib: 1 },
        ttl: None,
        env: HashMap::new(),
        workdir: None,
        network: Default::default(),
        aux_ro_drives: vec![staged.agentd_slot()],
        swap_mib: None,
        swap_source: None,
        swap_manifest: None,
    };
    std::env::set_var("ENGRAM_FC_KEEP_JAIL_ON_FAILURE", "1");
    let sandbox = SandboxId::new();
    pooled_a
        .boot(sandbox, spec, engram_core::BootPurpose::Session)
        .await
        .expect("create");
    let session_id = engram_core::SessionId::new();
    pooled_a.bind_session(session_id, sandbox);

    let marker_sum = plant_marker(&pooled_a, sandbox).await;

    // ---- 3. snapshot_begin: durably persists, THEN the background job
    // freezes at its first upload (the gated blob's first PUT after the
    // arm) — standing in for generation A dying between the durable
    // persist and the upload completing. ----
    gated.arm();
    let t = Instant::now();
    let snapshot_id = pooled_a
        .snapshot_begin(sandbox)
        .await
        .expect("snapshot_begin");
    eprintln!(
        "EVICT-FINALIZE: snapshot_begin returned in {} ms (durability boundary)",
        t.elapsed().as_millis(),
    );

    let finalize_dir = checkpoint_dir.join("finalize");
    let record_path = finalize_dir.join(format!("{snapshot_id}.json"));
    wait_for("finalize record on disk", || record_path.exists()).await;
    eprintln!("EVICT-FINALIZE: durable record confirmed on disk before any upload completed");

    // ---- 4. Generation B: fresh backend, fresh PooledBackend, same
    // work_dir. Reattach the still-live VM (the real host-agent startup
    // sequence, ADR 0044 K2) then re-drive the finalize purely from
    // what's on disk. ----
    let inner_b = Arc::new(FirecrackerBackend::new(work.path(), cfg));
    let report = engram_host_agent::live_attach::reattach_pass(work.path(), &inner_b)
        .await
        .expect("reattach pass");
    eprintln!(
        "EVICT-FINALIZE: generation B reattached {} sandbox(es)",
        report.reattached.len(),
    );
    assert!(
        !report.reattached.is_empty(),
        "generation B must reattach the still-live VM generation A never destroyed",
    );

    // Deliberately never un-gate `gate` — a truly dead process's task
    // never resumes; leaving generation A's job permanently frozen (it
    // gets dropped, along with the whole runtime, at test exit) is what
    // makes generation B's re-drive the ONLY path to completion, not a
    // race against a still-running rival.
    let _gate_intentionally_never_released = gate;

    let pooled_b = Arc::new(
        PooledBackend::new(inner_b)
            .with_chunk_store(gated_chunk_store.clone())
            .with_session_volumes(common::session_volumes(work.path(), &gated_chunk_store))
            .with_checkpoint_dir(checkpoint_dir.clone()),
    );
    pooled_b.set_self_ref(&pooled_b);

    // ADR 0099 H5 redrive-with-torn-state: plant crash debris in the
    // finalize dir alongside the one real record BEFORE generation B
    // re-drives — a `.json` truncated mid-write (the rename never published
    // it) and a leftover `.json.partial` (crashed before the rename). The
    // torn-write-tolerant `EvictionFinalizeRecord::load_all` must skip both
    // with a warn and still re-drive the real record; a torn file must never
    // wedge startup. (Crash *during* the write — a kill between fsync and
    // rename — is out of scope here; ADR 0098 phase 2's SimFs owns byte-level
    // in-flight injection. These are the only on-disk states a partial
    // `persist` can leave, and both are constructed directly.)
    {
        let real = tokio::fs::read(&record_path).await.unwrap();
        tokio::fs::write(finalize_dir.join("torn.json"), &real[..real.len() / 2])
            .await
            .unwrap();
        tokio::fs::write(finalize_dir.join("leftover.json.partial"), &real)
            .await
            .unwrap();
    }

    pooled_b.resume_pending_finalizes().await;

    // ---- 5. The durable CheckpointRecord lands regardless of which
    // generation's job won the race — row-only-at-finalize, but now
    // host-owned and re-drivable. ----
    let records_dir = pooled_b.checkpoint_records_dir().expect("records dir");
    let checkpoint_path = records_dir.join(format!("{snapshot_id}.json"));
    wait_for("eviction-final checkpoint record after re-drive", || {
        checkpoint_path.exists()
    })
    .await;
    let bytes = tokio::fs::read(&checkpoint_path).await.unwrap();
    // R5: the record is sealed in a content-hash envelope keyed on the
    // snapshot id; open it before deserializing.
    let body = engram_host_agent::durable_envelope::open(&bytes, &snapshot_id.to_string()).unwrap();
    let checkpoint: CheckpointRecord = serde_json::from_slice(&body).unwrap();
    assert_eq!(checkpoint.session_id, session_id);
    assert_eq!(
        checkpoint.kind,
        engram_protocol::heartbeat::CheckpointKind::EvictionFinal
    );
    let memory_manifest = checkpoint
        .memory_manifest
        .expect("a captured memory.bin must chunk to a manifest");

    // The finalize record is gone on completion; the sandbox is gone
    // (destroyed by whichever generation's job reached terminal first).
    wait_for("in-flight finalize record cleared", || {
        !record_path.exists()
    })
    .await;
    wait_for("sandbox destroyed", || {
        futures::executor::block_on(pooled_b.list())
            .map(|l| !l.contains(&sandbox))
            .unwrap_or(false)
    })
    .await;

    // ---- 6. Restore from the landed manifests on a THIRD fresh
    // backend and prove the marker survived byte-identical — zero
    // guest-turn replay, the acceptance criterion. ----
    let metadata = engram_core::types::snapshot::SnapshotMetadata {
        id: snapshot_id,
        size_bytes: checkpoint.size_bytes,
        created_at: checkpoint.captured_at,
        image_version: checkpoint.image_version.clone(),
        swap_manifest: checkpoint.swap_manifest,
        disk_manifest: checkpoint.disk_manifest,
        memory_manifest: Some(memory_manifest),
        base_memory_manifest: None,
        base_disk_manifest: None,
        migration_source: None,
        source_sandbox_id: None,
        state_blob_key: None,
        sidecar_blob_key: None,
        rootfs_blob_key: None,
        working_set_blob_key: None,
        aux_bundles: checkpoint.aux_bundles.clone(),
        paused_at: Some(checkpoint.paused_at),
        peer_hints: Vec::new(),
    };
    let restored = SandboxId::new();
    pooled_b
        .restore(restored, metadata, None, engram_core::BootPurpose::Session)
        .await
        .expect("restore from the redriven eviction-final checkpoint");
    let out = exec(
        &pooled_b,
        restored,
        "sha256sum /dev/shm/marker | cut -d' ' -f1",
    )
    .await;
    assert_eq!(
        out.trim(),
        marker_sum,
        "the marker planted before eviction must survive the crash-recovered finalize \
         byte-identical — zero guest-turn loss",
    );
    pooled_b.destroy(restored).await.expect("destroy restored");
}

async fn plant_marker(backend: &Arc<PooledBackend>, id: engram_core::SandboxId) -> String {
    let out = exec(
        backend,
        id,
        "head -c 1048576 /dev/urandom > /dev/shm/marker \
         && sha256sum /dev/shm/marker | cut -d' ' -f1",
    )
    .await;
    let sum = out.trim().to_string();
    assert_eq!(sum.len(), 64, "expected a sha256, got {sum:?}");
    sum
}

async fn exec(backend: &Arc<PooledBackend>, id: engram_core::SandboxId, cmd: &str) -> String {
    let req = ExecRequest {
        command: vec!["/bin/sh".into(), "-c".into(), cmd.into()],
        stdin: None,
        env: HashMap::new(),
        workdir: None,
        timeout: Some(Duration::from_secs(30)),
        exec_id: None,
        stdout_offset: None,
        stderr_offset: None,
        wake: None,
    };
    let deadline = Instant::now() + Duration::from_secs(30);
    let stream = loop {
        match backend.exec_stream(id, req.clone()).await {
            Ok(s) => break s,
            Err(e) if Instant::now() < deadline => {
                let _ = e;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Err(e) => panic!("agent never came up: {e:?}"),
        }
    };
    let mut events = stream.events;
    let (mut stdout, mut stderr, mut exit) = (Vec::new(), Vec::new(), None);
    while let Some(ev) = events.next().await {
        use engram_core::types::sandbox::ExecEvent;
        match ev {
            ExecEvent::Stdout(b) => stdout.extend_from_slice(&b),
            ExecEvent::Stderr(b) => stderr.extend_from_slice(&b),
            ExecEvent::Exit(code) => {
                exit = code;
                break;
            }
            ExecEvent::Refused(reason) => panic!("exec refused: {reason}"),
        }
    }
    assert_eq!(
        exit,
        Some(0),
        "guest cmd failed: {cmd}\nstderr: {}",
        String::from_utf8_lossy(&stderr),
    );
    String::from_utf8_lossy(&stdout).into_owned()
}

async fn wait_for<F: Fn() -> bool>(what: &str, f: F) {
    // 120s budget. This poll exits the moment the condition holds, so a
    // generous deadline costs nothing on green runs — but the
    // "checkpoint record after re-drive" wait races a REAL re-driven
    // chunk+upload of the guest's memory, which blew a 20s budget twice
    // in one day on contended 4-vcpu CI runners (2026-07-15, runs
    // 29458713634 + 29461273841; both green on retry). Deadline sized
    // to the slowest observed CI I/O, not the property.
    for _ in 0..2400 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}
