//! True end-to-end harness tests using the REAL `engram-harness-claude`
//! wrapper + the REAL Claude Code CLI binary, talking to the REAL
//! `api.anthropic.com` through the REAL `engram-egress-proxy`.
//!
//! Coverage matrix:
//!   - e2e_harness_cold: cold-created FC sandbox, harness starts,
//!     makes an outbound HTTPS request to api.anthropic.com through
//!     the proxy, and the proxy intercepts (cold-path iptables
//!     REDIRECT on tap-engr-+).
//!   - e2e_harness_warm: cold → snapshot → destroy → restore (which
//!     puts the VM in a per-VM netns), then the same harness call
//!     traverses the warm-path REDIRECT (vh-engr-+) + netns SNAT
//!     to reach the proxy. Catches the policy.guest_ip overwrite
//!     gap (`WarmPool::launch` Fix 3 territory) too — without the
//!     overwrite the proxy's `Registry::lookup(snat_ip)` would
//!     miss and the harness's outbound would be dropped.
//!
//! The bogus token causes Claude's API to 401, but THAT'S FINE —
//! the test asserts that an event makes it back through the
//! harness vsock channel. Whether the event content is a success
//! response or an error, it proves the full chain ran:
//!
//!   prompt env → engram-harness-claude → claude CLI → curl →
//!   in-VM eth0 → TAP (cold) or TAP-in-netns (warm) → REDIRECT
//!   → engram-egress-proxy → SystemResolver → api.anthropic.com →
//!   response → claude CLI parses → harness emits HarnessEvent
//!   → vsock → host's HarnessSink → our captured Vec.
//!
//! Run on the dev VM:
//!
//! ```sh
//! eval "$(bash crates/engram-sandbox-firecracker/scripts/fetch-fc-test-artifacts.sh)"
//! cargo test -p engram-host-agent --test e2e_harness -- --ignored --nocapture --test-threads=1
//! ```
// tests drive a live system; wall clock/OS entropy here is input, not a decision source (ADR 0098 D1)
#![allow(clippy::disallowed_methods)]
#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use engram_core::traits::sandbox::SandboxBackend;
use engram_core::types::ids::SandboxId;
use engram_core::types::sandbox::{AgentSpec, CpuLimit, DiskLimit, MemoryLimit, SandboxSpec};
use engram_host_agent::pooled_backend::PooledBackend;
use engram_rootfs_materializer::{InitInjection, Transport};
use engram_sandbox_firecracker::{FirecrackerBackend, FirecrackerConfig, ENGRAM_AGENTD_PORT};
use parking_lot::Mutex;
use tokio::time::sleep;

/// ADR 0080: the musl agentd the staged bundle fixture packs (the same
/// binary the old bake used to inject into the rootfs).
fn agentd_musl_bin() -> PathBuf {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    Path::new(&manifest).join("../../target/x86_64-unknown-linux-musl/release/engram-agentd")
}

mod common;

/// Hosts the egress proxy is allowed to forward to. api.anthropic.com
/// is what the real Claude Code CLI dials; we allow it so the proxy
/// intercepts cleanly. statsig.anthropic.com is the telemetry host
/// the CLI also dials; allow it so a failed telemetry call doesn't
/// surface as a confusing test failure.
const ALLOW_HOSTS: &[&str] = &["api.anthropic.com", "statsig.anthropic.com"];

struct FcEnv {
    kernel: PathBuf,
    #[allow(dead_code)]
    rootfs: PathBuf,
}

fn fc_preflight() -> Option<FcEnv> {
    let kernel = std::env::var("FC_TEST_KERNEL").ok()?;
    let rootfs = std::env::var("FC_TEST_ROOTFS").ok()?;
    let kp = PathBuf::from(&kernel);
    if !kp.exists() {
        eprintln!("SKIP: FC_TEST_KERNEL={kernel} doesn't exist");
        return None;
    }
    let rp = PathBuf::from(&rootfs);
    if !rp.exists() {
        eprintln!("SKIP: FC_TEST_ROOTFS={rootfs} doesn't exist");
        return None;
    }
    Some(FcEnv {
        kernel: kp,
        rootfs: rp,
    })
}

fn require_root() -> bool {
    let status = std::fs::read_to_string("/proc/self/status").expect("read status");
    let euid: u32 = status
        .lines()
        .find(|l| l.starts_with("Uid:"))
        .and_then(|l| l.split_whitespace().nth(2).and_then(|s| s.parse().ok()))
        .expect("parse euid");
    if euid != 0 {
        eprintln!(
            "SKIP: e2e_harness tests require root (CAP_NET_ADMIN for TAP + iptables). \
             Re-run via `sudo -E ...`."
        );
        return false;
    }
    true
}

fn cleanup_host_state() {
    let saved = String::from_utf8(
        std::process::Command::new("iptables-save")
            .output()
            .expect("iptables-save")
            .stdout,
    )
    .unwrap_or_default();
    let mut current_table = "filter".to_string();
    for line in saved.lines() {
        if let Some(t) = line.strip_prefix('*') {
            current_table = t.trim().to_string();
            continue;
        }
        if !line.contains("engram-") {
            continue;
        }
        let Some(rest) = line.strip_prefix("-A ") else {
            continue;
        };
        let mut argv = vec!["-t".to_string(), current_table.clone(), "-D".to_string()];
        argv.extend(rest.split_whitespace().map(str::to_string));
        let _ = std::process::Command::new("iptables").args(&argv).output();
    }
    for pat in ["tap-engr-", "vh-engr-"] {
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!(
                "ip -o link show | awk -F': ' '/{pat}/ {{print $2}}' | awk '{{print $1}}'"
            ))
            .output();
        let Ok(o) = out else { continue };
        for name in String::from_utf8_lossy(&o.stdout).lines() {
            let name = name.trim();
            if !name.is_empty() {
                let _ = std::process::Command::new("ip")
                    .args(["link", "delete", name])
                    .output();
            }
        }
    }
    for line in std::process::Command::new("ip")
        .args(["netns", "list"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default()
        .lines()
    {
        if let Some(name) = line.split_whitespace().next() {
            if name.starts_with("engr-vm-") {
                let _ = std::process::Command::new("ip")
                    .args(["netns", "delete", name])
                    .output();
            }
        }
    }
}

/// Build the musl engram-harness-claude binary + download the
/// Claude Code CLI, both host-side. Returns the paths.
async fn ensure_harness_artifacts() -> (PathBuf, PathBuf) {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let target_root = Path::new(&manifest).join("..").join("..").join("target");
    let harness_bin = target_root
        .join("x86_64-unknown-linux-musl")
        .join("release")
        .join("engram-harness-claude");
    assert!(
        harness_bin.exists(),
        "musl engram-harness-claude not at {} — \
         run `cargo build -p engram-harness-claude --target x86_64-unknown-linux-musl --release` \
         before this test",
        harness_bin.display(),
    );

    // Download the Claude Code CLI to a cache dir keyed by the
    // upstream's `latest` pointer so repeated test runs don't
    // re-download.
    let cache_dir = std::env::var("HOME")
        .ok()
        .map(|h| PathBuf::from(h).join(".cache/engram-e2e-harness"))
        .unwrap_or_else(|| PathBuf::from("/tmp/engram-e2e-harness"));
    std::fs::create_dir_all(&cache_dir).unwrap();
    let claude_bin = cache_dir.join("claude");
    if !claude_bin.exists() {
        let ver = std::process::Command::new("curl")
            .args([
                "-fsSL",
                "https://downloads.claude.ai/claude-code-releases/latest",
            ])
            .output()
            .expect("curl --version probe");
        assert!(ver.status.success(), "fetch claude latest version failed");
        let version = String::from_utf8_lossy(&ver.stdout).trim().to_string();
        eprintln!("--- claude CLI version: {version} ---");
        let url =
            format!("https://downloads.claude.ai/claude-code-releases/{version}/linux-x64/claude");
        let dl = std::process::Command::new("curl")
            .args(["-fsSL", "--retry", "3", "-o"])
            .arg(&claude_bin)
            .arg(&url)
            .output()
            .expect("spawn claude download");
        assert!(
            dl.status.success(),
            "claude CLI download failed: stdout={} stderr={}",
            String::from_utf8_lossy(&dl.stdout),
            String::from_utf8_lossy(&dl.stderr),
        );
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&claude_bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&claude_bin, perms).unwrap();
    }
    (harness_bin, claude_bin)
}

/// Bake a busybox rootfs (ADR 0080 §D docker-free bake) AND lay the real
/// Claude Code harness pack directly into the rootfs at
/// `/opt/engram/harness/` (ADR 0021 P1.5: harness lives in the rootfs now,
/// not on a separate substrate).
///
/// The `customize` closure copies the prebuilt harness wrapper + claude CLI
/// into `/opt/engram/harness/` (ADR 0080: no engram.toml — the bake carries
/// no runtime config). The egress CA reaches the guest at runtime via
/// `AgentSpec.host_ca_pem`, which rides the `SpawnHarness` vsock RPC
/// (2026-07 core-ops fold: agentd installs the CA before spawning,
/// one first-contact call instead of two).
/// The baked rootfs file, the chunk store holding its manifest, the
/// manifest, and the store's blob root: a cold test boots the file, a warm
/// test restores through session volumes staged from the manifest.
async fn bake_harness_rootfs(
    harness_bin: &Path,
    claude_bin: &Path,
    busybox: &Path,
) -> (
    PathBuf,
    engram_chunk_store::ChunkStore,
    engram_core::ManifestRef,
    PathBuf,
) {
    let images = tempfile::tempdir().expect("images");
    let images_path = images.path().to_path_buf();
    std::mem::forget(images);
    let chunk_root = tempfile::tempdir().expect("chunk store").keep();
    let blob: Arc<dyn engram_core::traits::BlobStorage> = Arc::new(
        engram_storage_local::LocalBlobStorage::new(chunk_root.clone()),
    );
    let chunk_store = engram_chunk_store::ChunkStore::new(blob);

    // ADR 0080 §D docker-free bake: busybox stands in for debian-slim's
    // userland (agentd rides its own bundle). Lay the real harness pack into
    // `/opt/engram/harness/` — layout mirrors the published `harness-claude`
    // artifact: `harness` is the engram-harness-claude wrapper, `claude` is
    // the Anthropic Claude Code CLI alongside. ca-certificates is wired by
    // agentd's CA install (part of the `SpawnHarness` handler) + the
    // `SSL_CERT_FILE` env-var family it exports onto every harness child.
    let harness_bin = harness_bin.to_path_buf();
    let claude_bin = claude_bin.to_path_buf();
    let outcome = common::bake_fixture_ext4(
        &images_path.join("rootfs.ext4"),
        &chunk_store,
        busybox,
        Some(InitInjection {
            vsock_port: ENGRAM_AGENTD_PORT,
            transport: Transport::Vsock,
            init_script: None,
        }),
        move |tree| {
            use std::os::unix::fs::PermissionsExt;
            let hdir = tree.join("opt/engram/harness");
            std::fs::create_dir_all(&hdir)?;
            // The harness wrapper is musl-static — a straight copy runs
            // anywhere. The Claude CLI is a glibc-DYNAMIC binary: in the
            // debian fixture the rootfs supplied ld-linux + libc, but the
            // busybox tree has neither, and execve of a binary whose
            // interpreter is missing fails ENOENT ("spawn claude failed:
            // No such file or directory" with the file plainly present).
            // Copy it with its ldd closure like the other host tools.
            let dst = hdir.join("harness");
            std::fs::copy(&harness_bin, &dst)?;
            std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o755))?;
            common::copy_host_tool_with_closure(tree, &claude_bin, "opt/engram/harness/claude")?;
            Ok(())
        },
    )
    .await;

    (
        outcome.rootfs_path,
        chunk_store,
        outcome.disk_manifest,
        chunk_root,
    )
}

/// Spin up a real engram-egress-proxy + Registry + SystemResolver
/// (real DNS — points the proxy at the actual api.anthropic.com
/// upstream). Returns the proxy port + the CA PEM (so the bake can
/// inject it).
async fn spawn_real_proxy() -> (u16, String, Arc<engram_egress_proxy::Registry>) {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let proxy_dir = tempfile::tempdir().expect("proxy dir");
    let proxy_dir_path = proxy_dir.path().to_path_buf();
    std::mem::forget(proxy_dir);
    let ca = Arc::new(engram_egress_proxy::Ca::load_or_generate(&proxy_dir_path).expect("ca gen"));
    let ca_pem = ca.cert_pem.clone();
    let registry = Arc::new(engram_egress_proxy::Registry::new());
    let mint = Arc::new(engram_egress_proxy::CertMint::new(ca.clone()));

    // proxy_port can be anything (we wire it into FirecrackerConfig
    // so host_startup builds matching iptables REDIRECT rules).
    // dns_port MUST be 5353 — that's the DEFAULT_DNS_PORT the
    // guest DNS REDIRECT goes to when no port is configured. Setting it to anything else means the
    // kernel REDIRECTs DNS to a port no one's listening on and
    // resolution silently times out (caught by an earlier run of
    // this test: iptables UDP/53 → 5353 had 40 packets, proxy was
    // bound on a different port, and Claude CLI never got past
    // DNS).
    let proxy_port: u16 = 28443;
    let dns_port: u16 = engram_sandbox_firecracker::net::DEFAULT_DNS_PORT;
    let proxy_bind: std::net::SocketAddr = format!("0.0.0.0:{proxy_port}").parse().unwrap();
    let dns_bind: std::net::SocketAddr = format!("0.0.0.0:{dns_port}").parse().unwrap();
    let mut proxy_cfg = engram_egress_proxy::ProxyConfig::new(proxy_bind, registry.clone(), mint);
    proxy_cfg.dns_bind_addr = Some(dns_bind);
    // SystemResolver: defer to the host's DNS so api.anthropic.com
    // resolves to its real IP. With a fake-upstream resolver we'd
    // never actually exercise the real-upstream path; that's the
    // whole point of these tests.
    let proxy = engram_egress_proxy::Proxy::new(proxy_cfg);
    // Bind synchronously (fail-closed, ADR 0083) so a port collision
    // surfaces here rather than inside the detached serve task; then
    // spawn the accept loop.
    let listeners = proxy.bind().await.expect("egress proxy bind");
    tokio::spawn(async move {
        proxy.serve(listeners).await;
    });
    // Gate on the proxy's TCP intercept listener actually binding
    // (`Proxy::bind` binds `bind_addr` = proxy_bind) instead of a fixed
    // sleep. The bind is on 0.0.0.0; probe it via loopback.
    let proxy_probe = std::net::SocketAddr::from(([127, 0, 0, 1], proxy_port));
    assert!(
        common::wait_tcp_bound(proxy_probe, Duration::from_secs(5)).await,
        "egress proxy did not bind port {proxy_port} within 5s"
    );
    (proxy_port, ca_pem, registry)
}

async fn wait_for_guest_endpoints(
    pooled: &PooledBackend,
    id: engram_core::SandboxId,
    deadline: Duration,
) -> engram_core::types::endpoints::GuestEndpoints {
    let start = std::time::Instant::now();
    loop {
        if let Some(endpoints) = pooled.guest_endpoints(id).await {
            return endpoints;
        }
        assert!(
            start.elapsed() < deadline,
            "guest_endpoints never resolved within {deadline:?}",
        );
        sleep(Duration::from_millis(200)).await;
    }
}

/// Set up a HarnessSink that captures events into a shared Vec, and can also
/// push `HarnessCommand`s down to the attached harness (issue #535 (d): the
/// initial prompt now arrives over the wire instead of an env var, so this
/// test needs to actually deliver one — a hand-rolled minimal stand-in for
/// the real `HarnessHub`, since this test drives `SandboxBackend` directly
/// with no coordinator/hub in the loop).
/// Returns the sink + the collected-events Vec + a command sender. Mirrors
/// harness_loopback's sink pattern: handshake (read attach, ack ok) then
/// drain frames, now also forwarding any queued commands to the writer half.
fn capture_sink() -> (
    engram_core::traits::HarnessSink,
    Arc<Mutex<Vec<engram_harness_proto::HarnessEvent>>>,
    tokio::sync::mpsc::Sender<engram_harness_proto::HarnessCommand>,
) {
    let collected: Arc<Mutex<Vec<engram_harness_proto::HarnessEvent>>> =
        Arc::new(Mutex::new(Vec::new()));
    let collected_for_sink = collected.clone();
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::channel::<engram_harness_proto::HarnessCommand>(4);
    let cmd_rx = Arc::new(tokio::sync::Mutex::new(cmd_rx));
    let sink: engram_core::traits::HarnessSink = Arc::new(move |mut stream| {
        let collected = collected_for_sink.clone();
        let cmd_rx = cmd_rx.clone();
        tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(stream.as_mut());
            let _attach: engram_harness_proto::HarnessAttach =
                match engram_harness_proto::read_msg(&mut reader).await {
                    Ok(a) => a,
                    Err(e) => {
                        eprintln!("--- sink handshake read failed: {e} ---");
                        return;
                    }
                };
            let ack = engram_harness_proto::HarnessAttachAck {
                ok: true,
                reject: None,
                message: None,
            };
            if let Err(e) = engram_harness_proto::write_msg(&mut writer, &ack).await {
                eprintln!("--- sink ack write failed: {e} ---");
                return;
            }
            let mut cmd_rx = cmd_rx.lock().await;
            loop {
                tokio::select! {
                    frame = engram_harness_proto::read_msg::<_, engram_harness_proto::HarnessFrame>(&mut reader) => {
                        match frame {
                            Ok(engram_harness_proto::HarnessFrame::SeqEvent { seq, event, .. }) => {
                                collected.lock().push(event);
                                if engram_harness_proto::write_msg(&mut writer, &engram_harness_proto::HarnessFrame::EventAck { seq }).await.is_err() {
                                    break;
                                }
                            }
                            Ok(engram_harness_proto::HarnessFrame::Event(ev)) => {
                                eprintln!("--- captured HarnessEvent: {ev:?} ---");
                                collected.lock().push(ev);
                            }
                            Ok(_) => {}
                            Err(_) => break,
                        }
                    }
                    Some(cmd) = cmd_rx.recv() => {
                        if let Err(e) = engram_harness_proto::write_msg(
                            &mut writer,
                            &engram_harness_proto::HarnessFrame::Command(cmd),
                        )
                        .await
                        {
                            eprintln!("--- sink command write failed: {e} ---");
                            break;
                        }
                    }
                }
            }
        });
    });
    (sink, collected, cmd_tx)
}

/// Run one Claude harness session against api.anthropic.com (with a
/// bogus token so the API will 401). Asserts at least one
/// HarnessEvent comes back through the vsock — proves the full
/// chain ran end-to-end.
async fn drive_harness(
    pooled: &PooledBackend,
    sandbox_id: engram_core::SandboxId,
    session_id: engram_core::SessionId,
    ca_pem: &str,
    captured: Arc<Mutex<Vec<engram_harness_proto::HarnessEvent>>>,
    cmd_tx: tokio::sync::mpsc::Sender<engram_harness_proto::HarnessCommand>,
) {
    let port = engram_harness_proto::HARNESS_VSOCK_PORT.to_string();
    // ADR 0021 P1.5: harness lives in the rootfs at /opt/engram/harness/
    // (the canonical baked path), not /run/engram/harnesses/claude/
    // (the retired substrate mount).
    let argv = vec![
        "/opt/engram/harness/harness".to_string(),
        "--vsock-host".into(),
        port,
        "--session-id".into(),
        session_id.to_string(),
    ];
    let mut env: HashMap<String, String> = HashMap::new();
    // Bogus token — Claude API will 401. We're not testing API
    // semantics; we're testing the chain works end-to-end. A 401
    // proves the request was issued, the response was received,
    // and Claude CLI parsed it.
    //
    // It must be WELL-FORMED-but-invalid, not arbitrary. The token has
    // to survive the CLI's own client-side shape check and actually get
    // sent, or the request never leaves the guest and this test stops
    // exercising the egress chain at all. The previous value
    // ("sk-bogus-e2e-test-token-not-real", no `sk-ant-oat01-` prefix)
    // began failing that check on 2026-08-31: the CLI answered "Not
    // logged in · Please run /login" without dialing out, and both
    // harness e2e tests went red while every other test in the lane —
    // including `egress_stream_survives_roll` — stayed green.
    //
    // The CLI ships unpinned and the `harness-claude` bundle is baked
    // per CI run, so a client-side validation change lands here with no
    // commit in this repo to point at. `sk-ant-oat01-` is the prefix the
    // rest of the tree already uses for fake Claude Code OAuth tokens
    // (see the orchestrator's task + seal tests).
    env.insert(
        "CLAUDE_CODE_OAUTH_TOKEN".into(),
        "sk-ant-oat01-e2e00000000000000000000000000000000000000000000000000000000000000AA".into(),
    );
    // The CLI treats 401 as retryable (it clears cached auth and
    // re-attempts, default 10 tries with exponential backoff) — but
    // our 401 is INTENTIONAL, so when that path engages the run
    // takes minutes and blows the 90s deadline below with only
    // RunStarted captured (the historical flake shape of this
    // test). Zero retries makes the first response surface
    // immediately: deterministic, and still proves the full chain.
    env.insert("CLAUDE_CODE_MAX_RETRIES".into(), "0".into());
    // PATH so the harness's invocation of curl/etc. finds the
    // bundled `claude` CLI sitting alongside `harness` in the
    // baked dir.
    env.insert(
        "PATH".into(),
        "/opt/engram/harness:/usr/local/bin:/usr/bin:/bin".into(),
    );
    pooled
        .start_agent(
            sandbox_id,
            AgentSpec {
                // ADR 0073: epoch 1 = the test's sole binding generation.
                binding_epoch: 1,
                argv,
                env,
                session_env: HashMap::new(),
                // ADR 0021 P1.1+P1.2: rides the `SpawnHarness` vsock
                // RPC (2026-07 core-ops fold: CA install and harness
                // spawn are one first-contact call), so the in-VM
                // trust store carries the engram proxy CA before
                // the harness's first outbound TLS dial.
                host_ca_pem: Some(ca_pem.to_string()),
            },
        )
        .await
        .expect("start_agent");

    // Issue #535 (d): deliver the initial prompt over the wire — the same
    // `HarnessCommand::Prompt` frame path a follow-up `SendPrompt` rides in
    // production (`deliver_prompt`), not an env var. `cmd_tx` queues into
    // the sink's forwarder regardless of whether the harness has attached
    // yet (bounded channel, no receiver required to enqueue); once the
    // harness's own vsock dial completes the handshake, the sink's select
    // loop picks this up and writes it.
    cmd_tx
        .send(engram_harness_proto::HarnessCommand::Prompt {
            prompt_id: uuid::Uuid::new_v4().to_string(),
            text: "say hi briefly".to_string(),
            mode: None,
        })
        .await
        .expect("queue initial prompt over the wire");

    // Wait for the run to terminate, not just start. RunStarted
    // proves bootstrap exec'd the harness and the vsock attach
    // handshake completed — but it doesn't prove the API call
    // round-tripped. RunCompleted proves Claude CLI made its
    // HTTPS call, got a response (401 with our bogus token), and
    // emitted the result back through the harness. That's the
    // full chain.
    //
    // 90s ceiling: bootstrap + bundled-Bun warmup + DNS + TLS
    // handshake + Claude API request + harness emit. The bogus
    // token's 401 response comes back in well under a second once
    // the request is on the wire; the cost is everything before
    // that.
    let deadline = std::time::Instant::now() + Duration::from_secs(90);
    let mut got_started = false;
    while std::time::Instant::now() < deadline {
        let evs = captured.lock().clone();
        let mut agent_text: Option<String> = None;
        let mut completed_ok: Option<bool> = None;
        for ev in &evs {
            match ev {
                engram_harness_proto::HarnessEvent::RunStarted { .. } => got_started = true,
                engram_harness_proto::HarnessEvent::RunCompleted { ok, .. } => {
                    completed_ok = Some(*ok);
                }
                engram_harness_proto::HarnessEvent::AgentMessage { text, .. } => {
                    agent_text = Some(text.clone());
                }
                _ => {}
            }
        }
        if let (Some(_ok), Some(text)) = (completed_ok, agent_text.as_ref()) {
            assert!(got_started, "got terminal event without RunStarted");
            // What this proves: the bogus-token request reached
            // api.anthropic.com and an HTTP response came back through
            // the egress chain. The CLI formats upstream HTTP errors as
            // "API Error: <status> ...".
            //
            // - EXPECTED: a 401 invalid-bearer for our bogus token (the
            //   deterministic happy path).
            // - ALSO ACCEPTABLE: a transient upstream 5xx / overload
            //   (502/503/504/529, "Bad Gateway", "Overloaded",
            //   "server-side issue"). That still proves the round-trip
            //   reached Anthropic and came back — only the API backend
            //   was momentarily unavailable. Asserting *only* on 401
            //   made this test flake on those blips (observed: a 502).
            //
            // A real chain break UPSTREAM of the API (DNS, TLS, connect
            // refused, network unreachable) surfaces as a transport
            // error — NOT "API Error: <status>" and NOT the 401 shape —
            // so neither branch matches and the assertion still catches
            // it. That's the property worth keeping.
            let lower = text.to_lowercase();
            // A bogus token yields a 401 from Anthropic. The body is
            // usually "invalid bearer / x-api-key", but the upstream
            // occasionally tears down the response socket right after the
            // status line, so the CLI renders "API Error: 401 The socket
            // connection was closed unexpectedly" (observed in CI). Both
            // are genuine 401 responses that PROVE the egress round-trip
            // reached the API — the load-bearing signal is the
            // "API Error: <status>" shape itself, which a chain break
            // (DNS/TLS/connect) never produces. So accept a 401 whenever
            // it arrives as an API error, not only the bearer-worded body.
            let reached_api_401 =
                text.contains("401") && (lower.contains("bearer") || lower.contains("api error"));
            let reached_api_transient = lower.contains("api error")
                && [
                    "500",
                    "502",
                    "503",
                    "504",
                    "529",
                    "bad gateway",
                    "overloaded",
                    "server-side issue",
                ]
                .iter()
                .any(|m| lower.contains(m));
            // A THIRD failure shape, distinct from both a healthy 401 and
            // a chain break: the CLI declining locally, before any
            // request leaves the guest. That means the token no longer
            // passes its client-side shape check — the egress chain may
            // be perfectly fine. Name it explicitly, because diagnosing
            // it from the generic message cost a day on 2026-08-31.
            let refused_locally = lower.contains("not logged in")
                || lower.contains("please run /login")
                || lower.contains("invalid api key");
            assert!(
                !refused_locally,
                "the Claude CLI refused the bogus token LOCALLY and never issued a request, so \
                 this test proved nothing about egress. The token must be well-formed-but-invalid \
                 (`sk-ant-oat01-…`) so the CLI sends it and the API 401s. The CLI is unpinned and \
                 the harness bundle is baked per CI run, so its client-side validation can tighten \
                 with no commit here — update the token in this file. Got: {text:?}",
            );
            assert!(
                reached_api_401 || reached_api_transient,
                "harness AgentMessage should prove the bogus-token round-trip reached \
                 api.anthropic.com — either the expected 401 invalid-bearer, or a transient \
                 upstream 5xx/overload (both come back through the egress chain; a chain break \
                 such as DNS/TLS/connect surfaces differently and must still fail). Got: {text:?}",
            );
            if reached_api_401 {
                eprintln!("--- assertion passed (401 invalid-bearer): {text:?} ---");
            } else {
                eprintln!(
                    "--- assertion passed via transient upstream error, not the 401 path \
                     (egress chain still proven): {text:?} ---"
                );
            }
            return;
        }
        sleep(Duration::from_millis(500)).await;
    }
    // Timed out. Pull the in-VM harness log (wrapper tracing + the
    // claude CLI's stderr both land there) before panicking so the
    // failure is diagnosable from CI output alone — without this the
    // only artifact is "RunStarted then silence".
    let harness_log = match pooled
        .exec(
            sandbox_id,
            engram_core::types::sandbox::ExecRequest {
                command: vec![
                    "/bin/sh".into(),
                    "-c".into(),
                    "tail -c 16384 /var/log/engram/harness.log 2>&1".into(),
                ],
                stdin: None,
                env: HashMap::new(),
                workdir: None,
                timeout: Some(Duration::from_secs(10)),
                exec_id: None,
                stdout_offset: None,
                stderr_offset: None,
                wake: None,
            },
        )
        .await
    {
        Ok(h) => String::from_utf8_lossy(&h.stdout).into_owned(),
        Err(e) => format!("<harness.log fetch failed: {e}>"),
    };
    let evs = captured.lock().clone();
    panic!(
        "harness didn't emit a terminal event (RunCompleted + AgentMessage) within 90s. \
         Got {} events total: {evs:?}. \
         Likely the API call never ran or never got a response. \
         In-VM harness.log tail:\n{harness_log}",
        evs.len()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires Linux + KVM + FC + Docker + sudo + internet egress to api.anthropic.com"]
async fn e2e_harness_cold_via_pooled_backend() {
    let env = match fc_preflight() {
        Some(e) => e,
        None => return,
    };
    if !require_root() {
        return;
    }
    let Some(busybox) = common::find_busybox() else {
        eprintln!("SKIP: no static busybox (apt install busybox-static or set BUSYBOX_STATIC)");
        return;
    };
    cleanup_host_state();

    let (harness_bin, claude_bin) = ensure_harness_artifacts().await;
    let (proxy_port, ca_pem, registry) = spawn_real_proxy().await;
    let (rootfs_path, _, _, _) = bake_harness_rootfs(&harness_bin, &claude_bin, &busybox).await;

    let work = tempfile::tempdir().expect("work");
    let mut cfg = FirecrackerConfig::with_kernel(env.kernel.clone());
    // ADR 0080: agentd rides its reserved bundle slot — stage the fixture
    // bundle and point the backend at it.
    let staged = common::stage_agentd_bundle(&work.path().join("bundles"), &agentd_musl_bin());
    cfg.bundle_dir = staged.bundle_dir.clone();
    cfg.net_pool = Some("10.200.0.0".parse().unwrap());
    cfg.egress_proxy_port = Some(proxy_port);
    let fc = Arc::new(FirecrackerBackend::new(work.path(), cfg));
    fc.host_startup().await.expect("host_startup");
    let pooled = PooledBackend::new(fc.clone() as Arc<dyn SandboxBackend>);

    let (sink, captured, cmd_tx) = capture_sink();
    fc.set_harness_sink(sink);

    let spec = SandboxSpec {
        image: "engram-e2e-harness-cold".into(),
        rootfs_source: Some(rootfs_path),
        image_uri: None,
        rootfs_manifest: None,
        cpu: CpuLimit { vcpus: 2 },
        memory: MemoryLimit { max_mib: 512 },
        disk: DiskLimit { max_gib: 2 },
        ttl: None,
        env: HashMap::new(),
        workdir: None,
        network: Default::default(),
        aux_ro_drives: vec![staged.agentd_slot()],
        swap_mib: None,
        swap_source: None,
        swap_manifest: None,
    };
    let sandbox_id = SandboxId::new();
    pooled
        .boot(sandbox_id, spec, engram_core::BootPurpose::Session)
        .await
        .expect("create");
    let endpoints = wait_for_guest_endpoints(&pooled, sandbox_id, Duration::from_secs(30)).await;

    // Register the session in the proxy registry. For COLD path
    // egress_identity and dial_ip are the same (no SNAT indirection)
    // so we use egress_identity.
    let session_id = engram_core::SessionId::new();
    let guest_ip: std::net::Ipv4Addr = endpoints.egress_identity;
    let allow_list: Vec<String> = ALLOW_HOSTS.iter().map(|s| s.to_string()).collect();
    let network_allow = engram_egress_proxy::HostList::from_manifest(&allow_list, &[]).unwrap();
    registry.register(engram_egress_proxy::SessionState {
        gates: vec![],
        session_id,
        guest_ip,
        network_allow,
        allow_all: false,
        secrets: Vec::new(),
        injects: Vec::new(),
        observes: Vec::new(),
        guest_services: Vec::new(),
        tunnels: Vec::new(),
        apps: Vec::new(),
        sandbox_id,
    });

    drive_harness(&pooled, sandbox_id, session_id, &ca_pem, captured, cmd_tx).await;

    pooled.destroy(sandbox_id).await.expect("destroy");
    cleanup_host_state();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires Linux + KVM + FC + Docker + sudo + internet egress to api.anthropic.com"]
async fn e2e_harness_warm_via_pooled_backend() {
    let env = match fc_preflight() {
        Some(e) => e,
        None => return,
    };
    if !require_root() {
        return;
    }
    let Some(busybox) = common::find_busybox() else {
        eprintln!("SKIP: no static busybox (apt install busybox-static or set BUSYBOX_STATIC)");
        return;
    };
    cleanup_host_state();

    let (harness_bin, claude_bin) = ensure_harness_artifacts().await;
    let (proxy_port, ca_pem, registry) = spawn_real_proxy().await;
    let (_, chunk_store, image, blob_root) =
        bake_harness_rootfs(&harness_bin, &claude_bin, &busybox).await;

    let work = tempfile::tempdir().expect("work");
    let mut cfg = FirecrackerConfig::with_kernel(env.kernel.clone());
    // ADR 0080: agentd rides its reserved bundle slot — stage the fixture
    // bundle and point the backend at it.
    let staged = common::stage_agentd_bundle(&work.path().join("bundles"), &agentd_musl_bin());
    cfg.bundle_dir = staged.bundle_dir.clone();
    cfg.net_pool = Some("10.200.0.0".parse().unwrap());
    cfg.egress_proxy_port = Some(proxy_port);
    common::resume_through_uffd(&mut cfg, &blob_root);
    let fc = Arc::new(FirecrackerBackend::new(work.path(), cfg));
    fc.host_startup().await.expect("host_startup");
    let pooled = Arc::new(
        PooledBackend::new(fc.clone() as Arc<dyn SandboxBackend>)
            .with_chunk_store(chunk_store.clone())
            .with_session_volumes(common::session_volumes(work.path(), &chunk_store))
            .with_checkpoint_dir(work.path().join("checkpoints")),
    );
    pooled.set_self_ref(&pooled);

    let (sink, captured, cmd_tx) = capture_sink();
    fc.set_harness_sink(sink);

    let spec = SandboxSpec {
        image: "engram-e2e-harness-warm".into(),
        rootfs_source: None,
        image_uri: None,
        rootfs_manifest: Some(common::fork_lineage(&chunk_store, image).await),
        cpu: CpuLimit { vcpus: 2 },
        memory: MemoryLimit { max_mib: 512 },
        disk: DiskLimit { max_gib: 2 },
        ttl: None,
        env: HashMap::new(),
        workdir: None,
        network: Default::default(),
        aux_ro_drives: vec![staged.agentd_slot()],
        swap_mib: None,
        swap_source: None,
        swap_manifest: None,
    };

    // Cold create → wait → snapshot → destroy → restore. The settle
    // window that used to live here is now enforced inside
    // `PooledBackend::snapshot` via `inner.wait_agent_ready` — see the
    // comment there for the cold-boot race it guards against.
    let cold_id = SandboxId::new();
    pooled
        .boot(cold_id, spec, engram_core::BootPurpose::Session)
        .await
        .expect("create");
    let _ = wait_for_guest_endpoints(&pooled, cold_id, Duration::from_secs(30)).await;
    let metadata = pooled.snapshot(cold_id).await.expect("snapshot");
    pooled.destroy(cold_id).await.expect("destroy cold");

    let warm_id = SandboxId::new();
    pooled
        .restore(warm_id, metadata, None, engram_core::BootPurpose::Session)
        .await
        .expect("restore");
    let warm_endpoints = wait_for_guest_endpoints(&pooled, warm_id, Duration::from_secs(30)).await;
    // INTENTIONAL fixed settle (not converted to a poll): this gates on the
    // warm-restore network path — per-VM netns + SNAT + warm-path REDIRECT —
    // being fully wired before the harness's first outbound dials the proxy.
    // `guest_endpoints` returns immediately from the backend net fast-path and
    // so doesn't prove that path is live, and there's no clean host-side
    // readiness signal for it short of an in-netns probe of the proxy (which
    // would itself need the proxy registration this test only does below).
    // A too-eager poll would flake the egress assertion, so keep the margin.
    sleep(Duration::from_secs(2)).await;

    // Register WITH the SNAT'd egress_identity (Fix 3 territory). For
    // warm-restored sandboxes egress_identity = snat_cidr.guest() which
    // is exactly what the proxy's peer.ip() sees post-SNAT. Without
    // this matching the registry's key, Registry::lookup misses
    // and the proxy drops the harness's outbound.
    let session_id = engram_core::SessionId::new();
    let guest_ip: std::net::Ipv4Addr = warm_endpoints.egress_identity;
    let allow_list: Vec<String> = ALLOW_HOSTS.iter().map(|s| s.to_string()).collect();
    let network_allow = engram_egress_proxy::HostList::from_manifest(&allow_list, &[]).unwrap();
    registry.register(engram_egress_proxy::SessionState {
        gates: vec![],
        session_id,
        guest_ip,
        network_allow,
        allow_all: false,
        secrets: Vec::new(),
        injects: Vec::new(),
        observes: Vec::new(),
        guest_services: Vec::new(),
        tunnels: Vec::new(),
        apps: Vec::new(),
        sandbox_id: warm_id,
    });

    drive_harness(&pooled, warm_id, session_id, &ca_pem, captured, cmd_tx).await;

    pooled.destroy(warm_id).await.expect("destroy warm");
    cleanup_host_state();
}

/// ADR 0021 P1.6: `SessionMode::DevVm` against a HARNESSED image. The
/// `/opt/engram/harness/harness` binary (+ `claude` CLI) is baked into
/// the rootfs exactly like `e2e_harness_cold`, but the coord
/// resolution path (`resolve_harness`) returns `None` and passes an
/// **empty-argv** `AgentSpec` to `start_agent`. agentd's
/// `SpawnHarness` handler hits the dedicated readiness-probe branch
/// (`harness_supervisor.rs::spawn`: `if req.argv.is_empty() { return
/// Ok(None) }`) and never execs the harness binary, even though it's
/// sitting right there in the rootfs.
///
/// The coord-level shape is covered by
/// `engram-coordinator/tests/api.rs::create_session_dev_vm_mode_skips_harness_on_harnessed_image`
/// against a mock backend. This is the real-FC counterpart — it
/// proves the whole chain (cold create → `wait_agent_ready` →
/// empty-argv `SpawnHarness` with a CA payload → Active) survives a
/// real microVM with no harness child running.
///
/// Assertions:
///   1. `start_agent` with empty argv returns `Ok(())` — no spawn
///      failure even though the rootfs has a (would-be-executable)
///      harness binary at `/opt/engram/harness/harness`.
///   2. The harness sink is never invoked — no `HarnessEvent` ever
///      arrives, because agentd didn't spawn the wrapper, so the
///      wrapper never dialled back over vsock.
///   3. The sandbox is genuinely usable as a dev VM after the
///      readiness probe: an in-VM `exec` over vsock round-trips
///      cleanly (proves agentd is alive on the same connection that
///      a SHELL-tab open would use).
///   4. Destroy is clean (no zombie child to reap, no leaked UDS).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires Linux + KVM + FC + Docker + sudo"]
async fn e2e_harness_dev_vm_mode_via_pooled_backend() {
    let env = match fc_preflight() {
        Some(e) => e,
        None => return,
    };
    if !require_root() {
        return;
    }
    let Some(busybox) = common::find_busybox() else {
        eprintln!("SKIP: no static busybox (apt install busybox-static or set BUSYBOX_STATIC)");
        return;
    };
    cleanup_host_state();

    let (harness_bin, claude_bin) = ensure_harness_artifacts().await;
    let (proxy_port, ca_pem, _registry) = spawn_real_proxy().await;
    // Same rootfs as `e2e_harness_cold` — the harness pack is laid into
    // `/opt/engram/harness/harness`. If start_agent ignored the
    // empty argv and still tried to spawn, the test would surface that
    // as either a spawn failure or a sink event below.
    let (rootfs_path, _, _, _) = bake_harness_rootfs(&harness_bin, &claude_bin, &busybox).await;

    let work = tempfile::tempdir().expect("work");
    let mut cfg = FirecrackerConfig::with_kernel(env.kernel.clone());
    // ADR 0080: agentd rides its reserved bundle slot — stage the fixture
    // bundle and point the backend at it.
    let staged = common::stage_agentd_bundle(&work.path().join("bundles"), &agentd_musl_bin());
    cfg.bundle_dir = staged.bundle_dir.clone();
    cfg.net_pool = Some("10.200.0.0".parse().unwrap());
    cfg.egress_proxy_port = Some(proxy_port);
    let fc = Arc::new(FirecrackerBackend::new(work.path(), cfg));
    fc.host_startup().await.expect("host_startup");
    let pooled = PooledBackend::new(fc.clone() as Arc<dyn SandboxBackend>);

    let (sink, captured, _cmd_tx) = capture_sink();
    fc.set_harness_sink(sink);

    let spec = SandboxSpec {
        image: "engram-e2e-harness-devvm".into(),
        rootfs_source: Some(rootfs_path),
        image_uri: None,
        rootfs_manifest: None,
        cpu: CpuLimit { vcpus: 2 },
        memory: MemoryLimit { max_mib: 512 },
        disk: DiskLimit { max_gib: 2 },
        ttl: None,
        env: HashMap::new(),
        workdir: None,
        network: Default::default(),
        aux_ro_drives: vec![staged.agentd_slot()],
        swap_mib: None,
        swap_source: None,
        swap_manifest: None,
    };
    let sandbox_id = SandboxId::new();
    pooled
        .boot(sandbox_id, spec, engram_core::BootPurpose::Session)
        .await
        .expect("create");
    let _endpoints = wait_for_guest_endpoints(&pooled, sandbox_id, Duration::from_secs(30)).await;

    // The DevVm-mode AgentSpec: empty argv (resolve_harness → None),
    // empty env, host_ca_pem still delivered (the dev VM can still
    // outbound through the proxy if the operator wants). This is
    // exactly what coord builds in `sessions.rs:739-745` when
    // `agent_for_session` is None.
    pooled
        .start_agent(
            sandbox_id,
            AgentSpec {
                // ADR 0073: epoch 1 = the test's sole binding generation.
                binding_epoch: 1,
                argv: Vec::new(),
                env: HashMap::new(),
                session_env: HashMap::new(),
                host_ca_pem: Some(ca_pem.clone()),
            },
        )
        .await
        .expect("start_agent with empty argv (readiness probe)");

    // Give any (incorrectly-spawned) harness a moment to land an
    // event in the sink. 1 s is generous — the harness wrapper's
    // own startup ends with a vsock dial; if a wrong impl path
    // execed it, RunStarted (or at minimum the attach handshake)
    // would arrive within ~100 ms. Anything longer is just margin.
    sleep(Duration::from_secs(1)).await;
    let events = captured.lock().clone();
    assert!(
        events.is_empty(),
        "DevVm mode must not spawn the harness — got events: {events:?}",
    );

    // Prove agentd is reachable on the *same* vsock path that
    // start_agent used. `exec` is a `WireRequest::Exec` over
    // ENGRAM_AGENTD_PORT — same connect path as SpawnHarness.
    // Success here means the dev VM is fully usable for shell-tab /
    // ad-hoc commands without a harness driving it.
    let exec_handle = pooled
        .exec(
            sandbox_id,
            engram_core::types::sandbox::ExecRequest {
                command: vec!["/bin/sh".into(), "-c".into(), "echo dev-vm-ok".into()],
                stdin: None,
                env: HashMap::new(),
                workdir: None,
                timeout: Some(Duration::from_secs(10)),
                exec_id: None,
                stdout_offset: None,
                stderr_offset: None,
                wake: None,
            },
        )
        .await
        .expect("exec via agentd over vsock");
    let stdout = String::from_utf8_lossy(&exec_handle.stdout);
    assert!(
        stdout.contains("dev-vm-ok"),
        "exec stdout missing marker: {stdout:?} stderr={:?}",
        String::from_utf8_lossy(&exec_handle.stderr),
    );
    assert_eq!(
        exec_handle.exit_status,
        Some(0),
        "exec exit_status: {:?} stderr={:?}",
        exec_handle.exit_status,
        String::from_utf8_lossy(&exec_handle.stderr),
    );

    // Sanity: still no harness events after the exec round-trip —
    // catches any accidental SpawnHarness fallback that might fire
    // on the second vsock dial.
    let events_after_exec = captured.lock().clone();
    assert!(
        events_after_exec.is_empty(),
        "harness sink received events after dev-VM exec — empty argv probe leaked into a real spawn: {events_after_exec:?}",
    );

    pooled.destroy(sandbox_id).await.expect("destroy");
    cleanup_host_state();
}
