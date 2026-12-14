//! Host↔guest byte-stream transport for the in-VM binaries.
//!
//! The in-VM binaries (`engram-agentd`, `engram-harness-noop`,
//! `engram-harness-claude`) use this crate's `Transport` trait to
//! bind / dial without knowing which VMM is hosting the VM. One impl
//! ships: `VsockTransport` (virtio-vsock), used by **both** backends.
//!
//! # Selection
//!
//! The [`from_env`] factory reads `ENGRAM_TRANSPORT` (default
//! `vsock`). The `engram-init` shim the bake pipeline injects sets
//! `ENGRAM_TRANSPORT=vsock`. The knob stays a seam for a future
//! non-vsock backend; today it only accepts `vsock`.
//!
//! # Wire-protocol implications
//!
//! vsock yields a fresh stream per [`Listener::accept`] call, so
//! `engram-agentd` serves multiple concurrent connections (one task
//! per connection) with no head-of-line blocking — the property the
//! ADR 0066 port relay depends on.
//!
//! # Platform support
//!
//! Vsock is Linux-only. Framing and transport traits are available on all hosts.

use std::io;
use std::pin::Pin;

use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncWrite};

#[cfg(target_os = "linux")]
mod vsock;

pub mod framing;

#[cfg(target_os = "linux")]
pub use vsock::VsockTransport;

/// Combined `AsyncRead + AsyncWrite` so trait-object types below can
/// require both. Rust trait-object syntax only allows one non-auto
/// trait, so we need a supertrait shim. Mirrors the pattern in
/// `engram-core`'s `HarnessByteStreamObj`.
pub trait AsyncReadWrite: AsyncRead + AsyncWrite {}
impl<T: AsyncRead + AsyncWrite + ?Sized> AsyncReadWrite for T {}

/// Owned duplex byte stream over the chosen transport.
pub type BoxedStream = Pin<Box<dyn AsyncReadWrite + Send + Unpin>>;

/// Connection-accepting half of a [`Transport`]. Each accept yields a fresh stream.
#[async_trait]
pub trait Listener: Send {
    async fn accept(&mut self) -> io::Result<BoxedStream>;
}

/// Bind / dial primitive for the in-VM binaries.
#[async_trait]
pub trait Transport: Send + Sync {
    /// Dial the host on `port`. Used by harness adapters to reach the
    /// coord's harness hub on `HARNESS_VSOCK_PORT` (1026).
    async fn dial(&self, port: u32) -> io::Result<BoxedStream>;

    /// Bind a listener on `port`. Used by `engram-agentd` (1024).
    async fn listen(&self, port: u32) -> io::Result<Box<dyn Listener>>;
}

/// Build a [`Transport`] from the `ENGRAM_TRANSPORT` env var.
///
/// Defaults to `vsock` if unset. Only `vsock` is supported.
#[cfg(target_os = "linux")]
pub fn from_env() -> io::Result<Box<dyn Transport>> {
    let raw = std::env::var("ENGRAM_TRANSPORT").ok();
    parse_transport(raw.as_deref())?;
    Ok(Box::new(VsockTransport))
}

#[cfg(any(target_os = "linux", test))]
fn parse_transport(raw: Option<&str>) -> io::Result<()> {
    match raw.unwrap_or("vsock") {
        "vsock" => Ok(()),
        other => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("unknown ENGRAM_TRANSPORT={other:?}; expected vsock"),
        )),
    }
}

/// Stub on non-Linux so cross-platform `cargo check` works. The
/// in-VM binaries that call this are themselves Linux-only.
#[cfg(not(target_os = "linux"))]
pub fn from_env() -> io::Result<Box<dyn Transport>> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "engram-transport requires Linux (vsock is a kernel feature)",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `from_env` should default to vsock when the env is unset, and
    /// reject unknown values with a clear error message.
    #[test]
    fn from_env_defaults_to_vsock_and_rejects_garbage() {
        assert!(parse_transport(None).is_ok());
        assert!(parse_transport(Some("vsock")).is_ok());
        for raw in ["", "garbage", "console", "VSOCK", " vsock"] {
            let error = parse_transport(Some(raw)).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
            assert_eq!(
                error.to_string(),
                format!("unknown ENGRAM_TRANSPORT={raw:?}; expected vsock")
            );
        }
    }

    /// Smoke: VsockTransport impls Send+Sync so it can ride in
    /// `Box<dyn Transport>`.
    #[test]
    #[cfg(target_os = "linux")]
    fn transports_are_send_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<VsockTransport>();
    }
}

pub mod relay;
