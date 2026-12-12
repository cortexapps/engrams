//! jemalloc as the global allocator, its sampled heap profiler, and
//! allocator stats as Prometheus gauges, for the long-running binaries.
//!
//! - **Attribution**: a sampled profiler (`lg_prof_sample:19` ≈ one
//!   sample per 512 KiB allocated — negligible overhead) with an
//!   on-demand dump: `SIGUSR2` writes a symbolized pprof profile to the
//!   dump dir and logs the path. Retrieve with `kubectl cp`, inspect
//!   with `pprof`.
//! - **Continuous observability**: allocator stats exported every 30 s
//!   as `<prefix>_allocator_{allocated,active,resident,mapped,retained}_bytes`,
//!   so retention is a dashboard line instead of cgroup archaeology.
//!
//! A binary opts in with [`global_allocator!`] at its crate root and a
//! call to [`spawn`] after its metrics exporter is up. Everything is
//! Linux-only; on other targets both are no-ops.

use std::path::PathBuf;

#[cfg(target_os = "linux")]
#[doc(hidden)]
pub use tikv_jemallocator::Jemalloc;

/// Install jemalloc as the global allocator, with the profiler sampled
/// at ~512 KiB and active from boot. Override at deploy with the
/// `_RJEM_MALLOC_CONF` env if a roll ever needs it off. Use once, at the
/// binary's crate root.
#[macro_export]
macro_rules! global_allocator {
    () => {
        #[cfg(target_os = "linux")]
        #[global_allocator]
        static ALLOC: $crate::Jemalloc = $crate::Jemalloc;

        #[cfg(target_os = "linux")]
        #[allow(non_upper_case_globals)]
        #[export_name = "_rjem_malloc_conf"]
        pub static malloc_conf: &[u8] = b"prof:true,prof_active:true,lg_prof_sample:19\0";
    };
}

/// Spawn the `SIGUSR2` dump listener and the stats-gauge loop. Dumps go
/// to `dump_dir`; gauges are named `<metric_prefix>_allocator_*_bytes`.
#[cfg(target_os = "linux")]
pub fn spawn(dump_dir: PathBuf, metric_prefix: &'static str) {
    tokio::spawn(async move {
        let mut sig =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined2()) {
                Ok(s) => s,
                Err(e) => {
                    tracing::warn!(error = %e, "heap-profile: SIGUSR2 handler install failed");
                    return;
                }
            };
        loop {
            sig.recv().await;
            match dump_pprof().await {
                Ok(bytes) => {
                    let path = dump_dir.join(format!(
                        "engram-heap-{}.pb.gz",
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_secs())
                            .unwrap_or(0),
                    ));
                    match tokio::fs::write(&path, &bytes).await {
                        Ok(()) => tracing::info!(
                            path = %path.display(),
                            bytes = bytes.len(),
                            "heap-profile: pprof dump written (retrieve with kubectl cp)",
                        ),
                        Err(e) => tracing::warn!(
                            path = %path.display(),
                            error = %e,
                            "heap-profile: dump write failed",
                        ),
                    }
                }
                Err(e) => tracing::warn!(error = %e, "heap-profile: pprof dump failed"),
            }
        }
    });

    tokio::spawn(async move {
        loop {
            export_stats(metric_prefix);
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        }
    });
}

/// Not Linux: the default allocator, no profiler, no gauges.
#[cfg(not(target_os = "linux"))]
pub fn spawn(_dump_dir: PathBuf, _metric_prefix: &'static str) {}

#[cfg(target_os = "linux")]
async fn dump_pprof() -> Result<Vec<u8>, String> {
    let mut ctl = jemalloc_pprof::PROF_CTL
        .as_ref()
        .ok_or_else(|| "profiling not compiled/enabled (check _rjem_malloc_conf)".to_string())?
        .lock()
        .await;
    if !ctl.activated() {
        ctl.activate().map_err(|e| e.to_string())?;
    }
    ctl.dump_pprof().map_err(|e| e.to_string())
}

/// Refresh jemalloc's stats epoch and export the headline numbers.
/// `retained` is virtual memory jemalloc holds after freeing (decayed
/// but not unmapped). A `resident`-vs-`allocated` gap that grows without
/// bound is retention; `allocated` growing alone is a live leak.
#[cfg(target_os = "linux")]
fn export_stats(prefix: &'static str) {
    use tikv_jemalloc_ctl::stats;
    if tikv_jemalloc_ctl::epoch::advance().is_err() {
        return;
    }
    for (name, value) in [
        ("allocated", stats::allocated::read()),
        ("active", stats::active::read()),
        ("resident", stats::resident::read()),
        ("mapped", stats::mapped::read()),
        ("retained", stats::retained::read()),
    ] {
        if let Ok(v) = value {
            ::metrics::gauge!(format!("{prefix}_allocator_{name}_bytes")).set(v as f64);
        }
    }
}
