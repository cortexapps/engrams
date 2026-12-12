//! Byte streams that end when their snapshot epoch changes.

use engram_core::SandboxId;
use std::{
    future::Future,
    io,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

struct EpochWaiter {
    epoch: tokio::sync::watch::Receiver<u64>,
    observed_epoch: u64,
    epoch_change: Option<Pin<Box<dyn Future<Output = ()> + Send + 'static>>>,
}

impl EpochWaiter {
    fn new(mut epoch: tokio::sync::watch::Receiver<u64>) -> Self {
        let observed_epoch = *epoch.borrow_and_update();
        let mut waiter_epoch = epoch.clone();
        let epoch_change = Box::pin(async move {
            let _ = waiter_epoch.changed().await;
        });
        Self {
            epoch,
            observed_epoch,
            epoch_change: Some(epoch_change),
        }
    }

    fn epoch_changed(&self) -> bool {
        match self.epoch.has_changed() {
            Ok(changed) => changed,
            // `has_changed` reports a closed channel before it reports
            // an unseen value. Compare the value to keep the last bump.
            Err(_) => *self.epoch.borrow() != self.observed_epoch,
        }
    }

    fn poll_changed(&mut self, cx: &mut Context<'_>) -> bool {
        if self.epoch_changed() {
            self.epoch_change = None;
            return true;
        }

        let Some(epoch_change) = self.epoch_change.as_mut() else {
            return false;
        };
        if epoch_change.as_mut().poll(cx).is_pending() {
            return false;
        }

        self.epoch_change = None;
        self.epoch_changed()
    }
}

/// Ends a byte stream when a snapshot changes its transport epoch.
/// Read and write polls use separate waiters so one task cannot replace
/// the other's waker. Buffered reads win over severance to preserve bytes
/// received before the transport reset.
pub struct EpochSeveredStream<S> {
    inner: S,
    read_epoch: EpochWaiter,
    write_epoch: EpochWaiter,
    severed: bool,
    /// Set for a guest-dialed channel: the severance is logged once.
    label: Option<(SandboxId, &'static str)>,
}

impl<S> EpochSeveredStream<S> {
    /// Creates a stream that ends when the epoch changes.
    pub fn new(inner: S, epoch: tokio::sync::watch::Receiver<u64>) -> Self {
        Self {
            inner,
            read_epoch: EpochWaiter::new(epoch.clone()),
            write_epoch: EpochWaiter::new(epoch.clone()),
            severed: false,
            label: None,
        }
    }

    /// Adds the sandbox and channel to the severance log.
    pub fn labelled(mut self, sandbox_id: SandboxId, channel: &'static str) -> Self {
        self.label = Some((sandbox_id, channel));
        self
    }

    fn poll_epoch_change(
        severed: &mut bool,
        label: Option<(SandboxId, &'static str)>,
        epoch: &mut EpochWaiter,
        cx: &mut Context<'_>,
    ) -> bool {
        if *severed {
            return true;
        }
        if epoch.poll_changed(cx) {
            *severed = true;
            if let Some((sandbox_id, channel)) = label {
                tracing::info!(
                    %sandbox_id,
                    channel,
                    "snapshot transport reset severed the guest's vsock connection",
                );
            }
            return true;
        }
        false
    }

    fn severed_write_error() -> io::Error {
        io::Error::new(
            io::ErrorKind::BrokenPipe,
            "snapshot capture severed the vsock connection",
        )
    }
}

impl<S> AsyncRead for EpochSeveredStream<S>
where
    S: AsyncRead + Unpin,
{
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Ready(result) => Poll::Ready(result),
            Poll::Pending
                if Self::poll_epoch_change(
                    &mut this.severed,
                    this.label,
                    &mut this.read_epoch,
                    cx,
                ) =>
            {
                Poll::Ready(Ok(()))
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl<S> AsyncWrite for EpochSeveredStream<S>
where
    S: AsyncWrite + Unpin,
{
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        if Self::poll_epoch_change(&mut this.severed, this.label, &mut this.write_epoch, cx) {
            return Poll::Ready(Err(Self::severed_write_error()));
        }
        Pin::new(&mut this.inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if Self::poll_epoch_change(&mut this.severed, this.label, &mut this.write_epoch, cx) {
            return Poll::Ready(Err(Self::severed_write_error()));
        }
        Pin::new(&mut this.inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if Self::poll_epoch_change(&mut this.severed, this.label, &mut this.write_epoch, cx) {
            return Poll::Ready(Err(Self::severed_write_error()));
        }
        Pin::new(&mut this.inner).poll_shutdown(cx)
    }
}
