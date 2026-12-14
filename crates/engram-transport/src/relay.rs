//! Port forwarding starts with a framed handshake, then sends raw bytes.
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const MAX_MSG_BYTES: usize = 16 * 1024 * 1024;

/// Vsock port the in-guest agentd relay listener binds (host→guest).
/// Distinct from agentd exec (1024), harness (1026), agentd ready (1027),
/// forge (1028), and upload (1029) so the guest can demux at accept time.
pub const PROXY_PORT_VSOCK_PORT: u32 = 1030;

/// First frame the host-agent sends on a relay connection: the guest TCP
/// port to dial on `127.0.0.1`. [`read_msg`] consumes exactly this frame
/// (via `read_exact`), so the raw byte stream that follows is untouched.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelayConnect {
    pub target_port: u16,
}

/// agentd's reply after attempting the `127.0.0.1:target_port` dial, sent
/// before any bytes are spliced. `ok: false` (with `error`) lets the host
/// surface "dev server unreachable" as a synchronous `proxy_port` error →
/// a clean 502, preserving ADR 0064's fail-fast contract.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelayAck {
    pub ok: bool,
    pub error: Option<String>,
}

// ---- Framing -----------------------------------------------------------

/// Read one length-prefixed bincode frame.
pub async fn read_msg<R, T>(r: &mut R) -> std::io::Result<T>
where
    R: AsyncReadExt + Unpin,
    T: DeserializeOwned,
{
    let body = crate::framing::read(r, MAX_MSG_BYTES, |len| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("harness frame length {len} exceeds MAX_MSG_BYTES ({MAX_MSG_BYTES})"),
        )
    })
    .await?;
    bincode::deserialize(&body)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, format!("bincode: {e}")))
}

/// Bincode-encode `msg` and write as a length-prefixed frame.
pub async fn write_msg<W, T>(w: &mut W, msg: &T) -> std::io::Result<()>
where
    W: AsyncWriteExt + Unpin,
    T: Serialize,
{
    let body = bincode::serialize(msg).map_err(|e| {
        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("bincode: {e}"))
    })?;
    crate::framing::write(w, &body, MAX_MSG_BYTES, |len| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("encoded harness frame {len} exceeds MAX_MSG_BYTES ({MAX_MSG_BYTES})"),
        )
    })
    .await
}
