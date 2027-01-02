//! Compare two orchestrator compilers over one coordinator database.
use super::readiness_tests::ReadinessHost;
use crate::{
    boot_bundle::tests::{test_enabled_image, test_snapshot},
    builtin_harness::{builtin, builtin_harnesses},
    state::SharedState,
    workload::{
        prepare::prepare_from_row,
        resume::{materialize_snapshot_resume, HarnessPlan},
    },
};
use engram_core::{
    types::{
        host::{HostCapacity, HostHeartbeat, HostRecord, HostStatus, HostUtilization},
        manifest::ManifestRef,
        sandbox::AuxBundleRef,
    },
    HostId, SandboxId, SessionId, SnapshotId,
};
use engram_secrets_dev::InMemorySecretStore;
use engram_sim::{ManualClock, SimEntropy};
use std::{
    collections::BTreeSet,
    net::Ipv4Addr,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

const DRIVER: &str = "src/__tests__/router-session-writer.test.ts";
const TOKEN: &str = "router-session-test";
const US: &str = "us.openrouter.ai";
const EU: &str = "eu.openrouter.ai";

fn checkout(key: &str) -> PathBuf {
    let path = PathBuf::from(std::env::var_os(key).expect(key))
        .canonicalize()
        .unwrap();
    assert!(path.join(DRIVER).is_file(), "missing writer in {key}");
    path
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    phase: String,
    ids: Vec<SessionId>,
}

async fn writer(
    state: &SharedState,
    dir: &Path,
    snapshots: &Path,
    phase: &str,
    host: &str,
    saved: &[SessionId],
) -> Vec<SessionId> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let incoming = tonic::transport::server::TcpIncoming::from(listener);
    let output = tempfile::tempdir().unwrap();
    let result = output.path().join("result.json");
    let mut child = tokio::process::Command::new("bun");
    child
        .current_dir(dir)
        .kill_on_drop(true)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("NODE_ENV", "test")
        .env("CONTROL_PLANE_GRPC_URL", format!("http://{addr}"))
        .env("CONTROL_PLANE_BEARER", TOKEN)
        .env("ROUTER_SESSION_PHASE", phase)
        .env("ROUTER_SESSION_HOST", host)
        .env("ROUTER_SESSION_RESULT", &result)
        .env("ROUTER_SESSION_SNAPSHOTS", snapshots)
        .args(["test", "--no-env-file", DRIVER]);
    if !saved.is_empty() {
        child.env(
            "ROUTER_SESSION_IDS",
            saved
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(","),
        );
    }
    tokio::select! {
        status = tokio::time::timeout(Duration::from_secs(30), child.status()) => {
            assert!(status.expect("writer timeout").unwrap().success(), "{phase} failed");
        }
        result = crate::grpc_app::server(state.clone()).serve_with_incoming(incoming) => panic!("server exited: {result:?}"),
    }
    let receipt: Receipt =
        serde_json::from_slice(&std::fs::read(result).expect("missing writer result")).unwrap();
    assert_eq!(receipt.phase, phase);
    let mut expected: BTreeSet<_> = saved.iter().copied().collect();
    if phase == "rollback" {
        assert_eq!(receipt.ids, saved);
    } else {
        assert_eq!(receipt.ids.len(), 3);
        expected.extend(&receipt.ids);
        assert_eq!(expected.len(), saved.len() + 3);
    }
    let queued = state
        .services
        .meta
        .list_queued_sessions_fifo()
        .await
        .unwrap();
    assert_eq!(
        queued
            .iter()
            .map(|row| row.session.id)
            .collect::<BTreeSet<_>>(),
        expected
    );
    receipt.ids
}

#[tokio::test]
#[ignore = "requires PostgreSQL, Bun and two orchestrator builds"]
async fn router_session_upgrade_and_rollback() {
    let base = checkout("ENGRAM_TEST_ROUTER_BASE");
    let candidate = checkout("ENGRAM_TEST_ROUTER_CANDIDATE");
    assert_ne!(base, candidate);
    let compiler = |dir: &Path| std::fs::read(dir.join("src/rpc/task-create.ts")).unwrap();
    assert!(
        compiler(&base) != compiler(&candidate),
        "identical session compilers"
    );
    let db = engram_testkit::pg::fresh_db()
        .await
        .expect("ENGRAM_TEST_DATABASE_URL");
    let clock = ManualClock::new();
    let entropy = Arc::new(SimEntropy::seeded(44));
    let store = Arc::new(
        db.store
            .with_clock(clock.clone())
            .with_entropy(entropy.clone()),
    );
    let restart = |keys: Keys| {
        let mut state = crate::test_support::sim_state(store.clone(), clock.clone());
        let app = Arc::get_mut(&mut state).unwrap();
        app.cfg.app_grpc_tokens = vec![TOKEN.into()];
        app.services.host = Arc::new(ReadinessHost::default());
        app.services.entropy = entropy.clone();
        app.services.secrets = Arc::new(InMemorySecretStore::with_secrets(
            [("CODEX_API_KEY", keys.native)]
                .into_iter()
                .chain(keys.router.map(|key| ("openrouter.api_key", key))),
        ));
        state
    };

    let original = Keys {
        native: "test-native-first",
        router: Some("test-router-first"),
    };
    let rotated = Keys {
        native: "test-native-next",
        router: Some("test-router-next"),
    };
    let snapshots = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let first = restart(original);
    seed_fleet(&first).await;
    let seed = writer(&first, &base, snapshots.path(), "seed", US, &[]).await;
    check(&first, &seed, US, original).await;
    drop(first);

    let next = restart(rotated);
    check(&next, &seed, US, rotated).await;
    let upgraded = writer(&next, &candidate, snapshots.path(), "upgrade", EU, &seed).await;
    check(&next, &upgraded, EU, rotated).await;
    drop(next);

    let missing = restart(Keys {
        router: None,
        ..rotated
    });
    let session = missing
        .services
        .meta
        .get_session(upgraded[0])
        .await
        .unwrap();
    let sandbox = SandboxId::from(missing.services.entropy.uuid());
    for error in [
        prepare_from_row(&missing, &session).await.err(),
        materialize_snapshot_resume(&missing, &session, sandbox, 1)
            .await
            .err(),
    ] {
        assert!(matches!(error, Some(crate::error::ApiError::Internal(msg))
            if msg == "policy secret ENGRAM_MODEL_ROUTER_API_KEY is not configured"));
    }
    drop(missing);

    let rollback = restart(rotated);
    let all = [seed.as_slice(), upgraded.as_slice()].concat();
    writer(&rollback, &base, snapshots.path(), "rollback", US, &all).await;
    check(&rollback, &seed, US, rotated).await;
    check(&rollback, &upgraded, EU, rotated).await;
}

#[derive(Clone, Copy)]
struct Keys {
    native: &'static str,
    router: Option<&'static str>,
}

async fn seed_fleet(state: &SharedState) {
    let services = &state.services;
    let meta = &services.meta;
    let clock = services.clock.as_ref();
    let entropy = services.entropy.as_ref();
    let base = SnapshotId::from(entropy.uuid());
    let mut image = test_enabled_image(clock, entropy, base);
    let mut snapshot = test_snapshot(clock, base);
    let manifest = || ManifestRef {
        manifest_id: entropy.uuid(),
        version: 1,
    };
    snapshot.disk_manifest = Some(manifest());
    snapshot.memory_manifest = Some(manifest());
    image.base_snapshot_disk_manifest = snapshot.disk_manifest;
    image.base_snapshot_memory_manifest = snapshot.memory_manifest;
    let digest = image.manifest_digest.clone();
    meta.record_snapshot(snapshot).await.unwrap();
    meta.upsert_enabled_image(image).await.unwrap();

    // The host advertises both bundles but cannot fit a guest.
    let id = HostId::from(entropy.uuid());
    let capacity = HostCapacity {
        total_mib: 1,
        used_mib: 0,
        total_gb: 0,
        used_gb: 0,
        running_sandboxes: 0,
    };
    meta.upsert_host(HostRecord {
        id,
        hostname: "fixture".into(),
        cloud_metadata: Default::default(),
        capacity: capacity.clone(),
        utilization: Default::default(),
        status: HostStatus::Ready,
        last_heartbeat_at: clock.now_utc(),
        host_addr: None,
        ready_images: vec![],
        current_bundles: vec![],
        sandbox_bundles: vec![],
        cordoned: false,
        cordon_owner: None,
        cordon_reason: None,
        retire_requested_at: None,
        retired_at: None,
        total_vcpus: 0,
        wire_version: 0,
        stages_images: false,
        capabilities: Default::default(),
        lease_expires_at: None,
        lease_state: Default::default(),
        lease_epoch: 0,
    })
    .await
    .unwrap();
    meta.touch_host_heartbeat(
        id,
        HostHeartbeat {
            status: HostStatus::Ready,
            capacity,
            utilization: HostUtilization {
                allocatable_mib: 1,
                ..Default::default()
            },
            ready_images: vec![digest],
            current_bundles: builtin_harnesses()
                .iter()
                .enumerate()
                .map(|(i, h)| AuxBundleRef {
                    drive_id: h.stamp_key.into(),
                    sha256: format!("{i:064x}"),
                })
                .collect(),
            sandbox_bundles: vec![],
            total_vcpus: 2,
            wire_version: engram_protocol::WIRE_VERSION,
            stages_images: true,
            capabilities: Default::default(),
            lease_renew_until: None,
        },
    )
    .await
    .unwrap();
}

async fn check(state: &SharedState, ids: &[SessionId], host: &str, keys: Keys) {
    let meta = &state.services.meta;
    for (&id, (name, route)) in ids.iter().zip([
        ("claude", Some(("anthropic_messages", "/api"))),
        ("codex", Some(("openai_responses", "/api/v1"))),
        ("codex", None),
    ]) {
        let session = meta.get_session(id).await.unwrap();
        assert_eq!(session.id, id);
        assert_eq!(
            meta.get_session_harness(id).await.unwrap().as_deref(),
            Some(name)
        );
        let boot = prepare_from_row(state, &session).await.unwrap();
        assert_eq!(boot.session_id, id);
        let saved = boot.egress.policy.as_ref().unwrap();
        assert_eq!(saved.secrets.len(), 1);
        assert_eq!(
            saved.secrets[0].secret_ref,
            if route.is_some() {
                "openrouter.api_key"
            } else {
                "CODEX_API_KEY"
            }
        );
        let sandbox = SandboxId::from(state.services.entropy.uuid());
        let queued = boot.workload.guest.into_bind_frame(1);
        let bound = boot
            .egress
            .resolve(state, id)
            .await
            .unwrap()
            .bind_create(
                id,
                sandbox,
                HostId::from(state.services.entropy.uuid()),
                Some(Ipv4Addr::LOCALHOST),
            )
            .unwrap();
        let HarnessPlan::Spawn { agent, policy } =
            materialize_snapshot_resume(state, &session, sandbox, 1)
                .await
                .unwrap()
        else {
            panic!("missing harness")
        };
        assert!(queued.session_env == agent.session_env && queued.env == agent.env);
        assert!(!agent.argv.is_empty() && queued.argv == agent.argv);
        assert!(bound == *policy);
        assert_eq!(policy.session_id, id);
        assert_eq!(policy.guest_ip, Ipv4Addr::LOCALHOST);
        assert!(!policy.allow_all);
        let env = &agent.session_env;
        assert_eq!(env["ENGRAM_SESSION_ID"], id.to_string());
        let descriptor = builtin(name).unwrap().descriptor().unwrap();
        let mut network = if let Some((protocol, path)) = route {
            assert!(!env.contains_key("ENGRAM_MODEL_ROUTER_PRICING"));
            assert_eq!(env["ENGRAM_MODEL_ROUTER_ID"], "openrouter");
            assert_eq!(env["ENGRAM_MODEL_ROUTER_MODEL"], "a/model");
            assert_eq!(env["ENGRAM_MODEL_ROUTER_PROTOCOL"], protocol);
            assert_eq!(
                env["ENGRAM_MODEL_ROUTER_BASE_URL"],
                format!("https://{host}{path}")
            );
            for name in descriptor
                .auth
                .org_env
                .iter()
                .chain(&descriptor.auth.user_env)
            {
                assert!(!env.contains_key(name));
            }
            assert_eq!(policy.secrets.len(), 1);
            let grant = &policy.secrets[0];
            assert!(
                !grant.placeholder.is_empty()
                    && env["ENGRAM_MODEL_ROUTER_API_KEY"] == grant.placeholder
            );
            assert_eq!(grant.allow_hosts, [host]);
            assert!(grant.allow_host_patterns.is_empty());
            assert!(grant.real_value == keys.router.unwrap());
            assert!(!env
                .values()
                .chain(agent.env.values())
                .any(|v| v.contains(&grant.real_value)));
            vec![host.to_owned()]
        } else {
            assert!(!env.keys().any(|k| k.starts_with("ENGRAM_MODEL_ROUTER_")));
            assert_eq!(env["ENGRAM_CODEX_MODEL"], "gpt-6.1-sol");
            assert!(env["CODEX_API_KEY"] == keys.native);
            assert!(policy.secrets.is_empty());
            descriptor.native_egress.allow_hosts
        };
        network.extend(descriptor.egress.allow_hosts);
        assert!(!network.is_empty());
        assert_eq!(policy.network_allow_hosts, network);
        assert!(policy.network_allow_host_patterns.is_empty());
    }
}
