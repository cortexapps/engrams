//! Shared, I/O-free domain types used across coordinator, host agent,
//! and backend implementations.

pub mod capability;
pub mod capture_job;
pub mod capture_progress;
pub mod catalog;
pub mod connector_oauth;
pub mod egress;
pub mod endpoints;
pub mod event;
pub mod harness;
pub mod header_template;
pub mod host;
pub mod ids;
pub mod image;
pub mod integration;
pub mod labels;
pub mod manifest;
pub mod materialize;
pub mod mcp;
pub mod oauth;
pub mod org_secret;
pub mod outbox;
pub mod port;
pub mod registry;
pub mod runtime_spec;
pub mod sandbox;
pub mod session;
pub mod session_op;
pub mod shell;
pub mod snapshot;

pub use capability::*;
pub use capture_job::*;
pub use capture_progress::*;
pub use catalog::*;
pub use egress::*;
pub use endpoints::*;
pub use event::*;
pub use harness::*;
pub use host::*;
pub use ids::*;
pub use image::*;
pub use integration::*;
pub use labels::SessionLabels;
pub use manifest::*;
pub use materialize::*;
pub use oauth::*;
pub use org_secret::*;
pub use registry::*;
pub use sandbox::*;
pub use session::*;
pub use shell::*;
pub use snapshot::*;

pub mod teleport;
pub use teleport::*;

pub mod mcp_policy;

pub mod managed_deny;

pub mod managed_cold;
pub mod managed_create;

pub mod managed_boot;

pub mod managed_operator;

pub mod managed_assets;

pub mod managed_bridge;
