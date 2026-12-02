//! Four-byte big-endian length prefixes with caller-owned limits and errors.
//! The prefix counts the body only, not itself.

use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Read a frame. Reject the length before allocating or reading the body.
/// Not cancel safe: dropping the future mid-frame loses the stream position.
pub async fn read<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
    oversize: impl FnOnce(usize) -> io::Error,
) -> io::Result<Vec<u8>> {
    let mut prefix = [0; 4];
    reader.read_exact(&mut prefix).await?;
    let mut body = vec![0; body_len(prefix, max_bytes, oversize)?];
    reader.read_exact(&mut body).await?;
    Ok(body)
}

/// Write a frame without flushing. Reject oversized bodies before writing.
pub async fn write<W: AsyncWrite + Unpin>(
    writer: &mut W,
    body: &[u8],
    max_bytes: usize,
    oversize: impl FnOnce(usize) -> io::Error,
) -> io::Result<()> {
    writer
        .write_all(&prefix(body, max_bytes, oversize)?)
        .await?;
    writer.write_all(body).await
}

/// Blocking [`read`].
pub fn read_sync<R: io::Read>(
    reader: &mut R,
    max_bytes: usize,
    oversize: impl FnOnce(usize) -> io::Error,
) -> io::Result<Vec<u8>> {
    let mut prefix = [0; 4];
    reader.read_exact(&mut prefix)?;
    let mut body = vec![0; body_len(prefix, max_bytes, oversize)?];
    reader.read_exact(&mut body)?;
    Ok(body)
}

/// Blocking [`write`].
pub fn write_sync<W: io::Write>(
    writer: &mut W,
    body: &[u8],
    max_bytes: usize,
    oversize: impl FnOnce(usize) -> io::Error,
) -> io::Result<()> {
    writer.write_all(&prefix(body, max_bytes, oversize)?)?;
    writer.write_all(body)
}

fn body_len(
    prefix: [u8; 4],
    max_bytes: usize,
    oversize: impl FnOnce(usize) -> io::Error,
) -> io::Result<usize> {
    let len = u32::from_be_bytes(prefix) as usize;
    if len > max_bytes {
        return Err(oversize(len));
    }
    Ok(len)
}

fn prefix(
    body: &[u8],
    max_bytes: usize,
    oversize: impl FnOnce(usize) -> io::Error,
) -> io::Result<[u8; 4]> {
    let len = body.len();
    match u32::try_from(len) {
        Ok(wire) if len <= max_bytes => Ok(wire.to_be_bytes()),
        _ => Err(oversize(len)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn oversize(len: usize) -> io::Error {
        io::Error::new(io::ErrorKind::InvalidData, format!("too large: {len}"))
    }

    #[tokio::test]
    async fn frames_keep_the_wire_bytes_and_boundaries() {
        let mut wire = Vec::new();
        write(&mut wire, b"abc", 3, oversize).await.unwrap();
        write(&mut wire, b"", 3, oversize).await.unwrap();
        assert_eq!(wire, b"\0\0\0\x03abc\0\0\0\0");
        let mut reader = wire.as_slice();
        assert_eq!(read(&mut reader, 3, oversize).await.unwrap(), b"abc");
        assert!(read(&mut reader, 3, oversize).await.unwrap().is_empty());
        assert!(reader.is_empty());
    }

    #[tokio::test]
    async fn limits_reject_before_body_io() {
        let mut reader = &b"\0\0\0\x04body"[..];
        let error = read(&mut reader, 3, oversize).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_eq!(error.to_string(), "too large: 4");
        assert_eq!(reader, b"body");
        let mut wire = Vec::new();
        let error = write(&mut wire, b"body", 3, oversize).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_eq!(error.to_string(), "too large: 4");
        assert!(wire.is_empty());
    }

    #[tokio::test]
    async fn truncated_frames_preserve_io_errors() {
        let wire = b"\0\0\0\x03abc";
        for end in 0..wire.len() {
            let error = read(&mut &wire[..end], 3, oversize).await.unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
        }
    }

    #[test]
    fn sync_and_async_frames_share_the_wire_format() {
        let mut wire = Vec::new();
        write_sync(&mut wire, b"abc", 3, oversize).unwrap();
        assert_eq!(wire, b"\0\0\0\x03abc");
        assert_eq!(
            read_sync(&mut wire.as_slice(), 3, oversize).unwrap(),
            b"abc"
        );
        let error = write_sync(&mut Vec::new(), b"body", 3, oversize).unwrap_err();
        assert_eq!(error.to_string(), "too large: 4");
        let mut reader = &b"\0\0\0\x04body"[..];
        let error = read_sync(&mut reader, 3, oversize).unwrap_err();
        assert_eq!(error.to_string(), "too large: 4");
        assert_eq!(reader, b"body");
        for end in 0..wire.len() {
            let error = read_sync(&mut &wire[..end], 3, oversize).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
        }
    }
}
