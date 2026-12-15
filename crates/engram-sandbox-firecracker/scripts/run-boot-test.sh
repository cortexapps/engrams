#!/usr/bin/env bash
# Convenience wrapper: fetch artifacts (cached) and run the Firecracker
# integration tests. Meant to run on the Linux dev VM inside `nix
# develop`. Pass a specific test binary as $1 (`boot` or `lifecycle`)
# or run both with no arg.
set -euo pipefail
here="$(dirname "${BASH_SOURCE[0]}")"

# fetch-fc-test-artifacts.sh prints `export FC_TEST_KERNEL=...` lines.
eval "$(bash "$here/fetch-fc-test-artifacts.sh")"

# Every resume spawns the UFFD handler; build it first.
cargo build -p engram-uffd-handler

# The real-VM tests bake engram-agentd and engram-harness-noop into
# the rootfs / harness substrate. Build them statically for
# `x86_64-unknown-linux-musl` so they run inside any rootfs without
# depending on the Nix dev shell's glibc / dynamic-linker paths.
# .cargo/config.toml's `relocation-model=static` ensures the
# resulting ELFs have no PT_INTERP. Release mode keeps binaries
# small.
cargo build \
  -p engram-agentd \
  -p engram-harness-noop \
  --target x86_64-unknown-linux-musl \
  --release

fc_test=(cargo test -p engram-sandbox-firecracker --features agentless-tests)
case "${1:-all}" in
  boot|lifecycle|snapshot|exec_real_vm|agentd_bundle_reexec|materialize_boot|baked_harness_loopback|upload_loopback|multi_restore|cross_host_restore|restore_chain|snapshot_net|host_startup|proxy_e2e|guest_net_isolation|diff_snapshot|file_restore_shared_rss)
    # Root-required tests: snapshot_net, host_startup, proxy_e2e and
    # guest_net_isolation use real TAP / iptables / netns. Re-exec via
    # sudo when not already root.
    if [ "$1" = "host_startup" ] || [ "$1" = "snapshot_net" ] || [ "$1" = "proxy_e2e" ] || [ "$1" = "guest_net_isolation" ]; then
      if [ "$(id -u)" -ne 0 ]; then
        exec sudo -E env "PATH=$PATH" "${fc_test[@]}" --test "$1" -- --ignored --nocapture --test-threads=1
      fi
    fi
    exec "${fc_test[@]}" --test "$1" -- --ignored --nocapture
    ;;
  all)
    # Mirrors ci.yml's unprivileged FC test list. The root-required
    # tests (proxy_e2e, snapshot_net, host_startup, etc.) run via
    # the dedicated CI step or by invoking the script with the
    # specific test name + sudo.
    "${fc_test[@]}" --test boot                   -- --ignored --nocapture
    "${fc_test[@]}" --test lifecycle              -- --ignored --nocapture
    "${fc_test[@]}" --test snapshot               -- --ignored --nocapture
    "${fc_test[@]}" --test exec_real_vm           -- --ignored --nocapture
    "${fc_test[@]}" --test agentd_bundle_reexec   -- --ignored --nocapture
    # ADR 0080 phase 3b: materialize a synthetic docker image + boot it
    # (needs mke2fs + mksquashfs + busybox-static).
    "${fc_test[@]}" --test materialize_boot       -- --ignored --nocapture
    "${fc_test[@]}" --test baked_harness_loopback -- --ignored --nocapture
    "${fc_test[@]}" --test upload_loopback        -- --ignored --nocapture
    "${fc_test[@]}" --test multi_restore          -- --ignored --nocapture
    "${fc_test[@]}" --test cross_host_restore     -- --ignored --nocapture
    "${fc_test[@]}" --test restore_chain          -- --ignored --nocapture
    # ADR 0028/0022: diff-snapshot chain + File-backend page sharing.
    "${fc_test[@]}" --test diff_snapshot          -- --ignored --nocapture
    "${fc_test[@]}" --test file_restore_shared_rss -- --ignored --nocapture
    ;;
  *)
    echo "usage: $0 [boot|lifecycle|snapshot|exec_real_vm|agentd_bundle_reexec|materialize_boot|baked_harness_loopback|upload_loopback|multi_restore|cross_host_restore|restore_chain|snapshot_net|host_startup|proxy_e2e|guest_net_isolation|diff_snapshot|file_restore_shared_rss|all]" >&2
    exit 2
    ;;
esac
