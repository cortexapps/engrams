//! Portable host-agent core (ADR 0098 Phase 2, the P-series).
//!
//! This crate holds the host-agent's side-effect seams and the
//! portable implementations, guest wire client, and transport primitives.
//! Lifecycle logic runs on macOS and in the boundary simulator.
//! Linux process operations have explicit unsupported results on other hosts.
//!
//! # Seams
//!
//! Each side effect a lifecycle flow makes sits behind its own focused
//! trait at an orchestration boundary, never one god trait:
//!
//! - [`coord::CoordControlPlane`] — the decision-feeding coordinator calls
//!   (`sandbox_ownership`, `sandbox_owner`); the concrete `HttpCoordClient`
//!   in `engram-host-agent` implements it, and the simulator answers it
//!   from the real coordinator handler cores.
//! - [`fs::HostFs`] — granular durable-fs primitives (write / sync_file /
//!   rename / sync_dir / read / read_dir / remove_file) so a crash injector
//!   can fail between each.
//! - [`disk::SessionDisk`] — volumes the kernel owns (create, O(1)
//!   snapshot, delete, dirty-chunk diff); [`disk_flows`] moves chunks
//!   between a volume and the chunk store; [`image_volumes`] keeps the
//!   enabled images staged and [`session_volumes`] owns every session's
//!   volumes.

pub mod bindings;
pub mod checkpoint;
pub mod coord;
pub mod disk;
pub mod disk_flows;
pub mod durable_envelope;
pub mod epoch_stream;
pub mod finalize;
pub mod fs;
pub mod guest_client;
pub mod harness;
pub mod image_volumes;
pub mod managed_policy;
pub mod pidfd;
pub mod session_volumes;
pub mod shutdown;
#[cfg(test)]
mod test_support;

pub use checkpoint::checkpoint_tail_admits_publish;
pub use coord::{CoordControlPlane, CoordError};
pub use disk::{
    data_extents, is_zero_chunk, Capacity, ChunkIndex, FileDisk, Hydration, SessionDisk,
    SourceDevice, SourceServer, Volume, VolumeName,
};
pub use disk_flows::{checkpoint, checkpoint_split, hydration_plan, stage, HydrationPlan};
pub use epoch_stream::EpochSeveredStream;
pub use finalize::{plan_finalize_retry, FinalizeRetry, FinalizeStage};
pub use fs::{HostFs, TokioFs};
pub use guest_client::ENGRAM_AGENTD_PORT;
pub use session_volumes::SessionVolumes;
pub use shutdown::{capture_drain_budget, HandoffMarker};

/// Completed record of chunks supplied by a post-copy source.
pub const POST_COPY_SEALED_FILE: &str = "postcopy-sealed.bin";
