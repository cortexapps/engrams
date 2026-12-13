/// Identity of a sequenced event within one binding generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct EventDelivery {
    pub binding_epoch: u64,
    pub seq: u64,
    /// The sending process (`HarnessFrame::SeqEvent::incarnation`).
    pub incarnation: u64,
}

#[cfg(feature = "harness")]
mod hub;
#[cfg(feature = "harness")]
pub use hub::*;
