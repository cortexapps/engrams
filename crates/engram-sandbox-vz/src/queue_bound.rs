//! Explicit transfer of retained values to their owning dispatch queue.

use objc2::{rc::Retained, Message};

/// A value whose access requires the owning serial queue.
pub(crate) struct Sendable<T>(T);

// SAFETY: construction requires safe transfer and destruction on any thread.
// Access to the value requires the caller to prove queue ownership.
unsafe impl<T> Send for Sendable<T> {}
// SAFETY: no safe method exposes the value. `Clone` only retains, which is
// thread-safe; all other shared access also requires the owning queue.
unsafe impl<T> Sync for Sendable<T> {}

impl<T> Sendable<T> {
    /// # Safety
    /// Moving and dropping `value` must be safe on any thread. All access
    /// must occur on its owning serial queue, except thread-safe ARC operations.
    pub(crate) unsafe fn new(value: T) -> Self {
        Self(value)
    }

    /// # Safety
    /// The caller must run on the value's owning serial queue and keep
    /// the returned reference on that queue for its entire use.
    pub(crate) unsafe fn as_ref_on_queue(&self) -> &T {
        &self.0
    }
}

impl<T: Message> Clone for Sendable<Retained<T>> {
    fn clone(&self) -> Self {
        // ARC retain is thread-safe. The clone has the same access contract.
        Self(self.0.clone())
    }
}
