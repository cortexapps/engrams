//! ADR 0026 artifact upload seam.
//!
//! Streams a shared file into `BlobStorage` under the GC-safe
//! `artifacts/<session>/<id>` prefix, records an `artifacts` row, and
//! emits a [`SessionEvent::FileShared`]. Two surfaces share the
//! [`process_upload`] core (the *caller* does auth):
//!
//! - In-guest push (the `share-file` skill): reaches here over vsock
//!   ([`handle_vsock_connection`]) or, in split mode, the host-relayed
//!   [`upload_forward`]. It is authorized as the session of the VM that
//!   dialled, as on the credential-control seam (`api::forge`).
//! - Operator pull (gRPC `CreateArtifactFromPath`): streams a `cat` of a
//!   guest path.
//!
//! Any file type is accepted. The stored media type is stamped by
//! [`resolve_media_type`]: magic-byte sniffing wins; a declared extension
//! fills in only for types that have no magic bytes; everything else is
//! `application/octet-stream`. The guest-supplied MIME is never trusted.
//! The serve side (orchestrator `artifactResponseHeaders`) applies the
//! MIME-agnostic hardening that makes attacker-controlled bytes safe.

use crate::availability::{acquire_live_sandbox, WakePolicy, EXEC_UNBOUND};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::Json;
use base64::Engine as _;
#[cfg(any(feature = "embedded-host", test))]
use bytes::Bytes;
use bytes::BytesMut;
use engram_core::error::BlobError;
use engram_core::traits::storage::ByteStream;
#[cfg(feature = "embedded-host")]
use engram_core::traits::HarnessByteStream;
use engram_core::types::ids::SessionId;
use engram_core::types::sandbox::{ExecEvent, ExecEventStream, ExecRequest};
use engram_core::{HostId, SandboxId};
#[cfg(feature = "embedded-host")]
use engram_harness_proto::{read_msg, write_msg};
use engram_harness_proto::{UploadOp, UploadRequest, UploadResponse, MAX_ARTIFACT_BYTES};
use futures::StreamExt;

use crate::error::ApiError;
use crate::state::{SessionEvent, SharedState};

/// Magic-byte sniff window. The longest signature we check (WebP / MP4)
/// needs 12 bytes; 16 leaves headroom.
const SNIFF_LEN: usize = 16;
/// Per-session quota: at most this many artifacts.
const MAX_ARTIFACTS_PER_SESSION: i64 = 200;
/// Per-session quota: at most this many total artifact bytes (2 GiB).
const MAX_ARTIFACT_TOTAL_BYTES_PER_SESSION: i64 = 2 * 1024 * 1024 * 1024;
/// Captions are untrusted text; cap length and strip control chars.
const MAX_CAPTION_CHARS: usize = 280;
/// File names are untrusted text; cap length (a generous filesystem
/// basename bound) and strip control chars + path separators.
const MAX_FILE_NAME_CHARS: usize = 255;

/// A stored artifact (the success of [`process_upload`]).
pub struct SharedArtifact {
    pub artifact_id: String,
    pub media_type: String,
    pub size_bytes: u64,
}

/// Typed failure of [`process_upload`], so the untrusted transports can
/// render `UploadResponse::Error` while the trusted HTTP `from-path`
/// handler maps to the right status (413 / 429 / 400 / 500).
pub enum UploadError {
    /// Per-session count/byte quota hit (→ 429).
    Quota(String),
    /// Per-file size cap exceeded mid-stream (→ 413).
    TooLarge(String),
    /// Empty body (→ 400).
    BadMedia(String),
    /// Storage / metadata / read failure (→ 500).
    Internal(String),
}

impl UploadError {
    fn message(&self) -> &str {
        match self {
            Self::Quota(m) | Self::TooLarge(m) | Self::BadMedia(m) | Self::Internal(m) => m,
        }
    }
}

impl From<UploadError> for ApiError {
    fn from(e: UploadError) -> Self {
        match e {
            UploadError::Quota(m) => ApiError::TooManyRequests(m),
            UploadError::TooLarge(m) => ApiError::PayloadTooLarge(m),
            UploadError::BadMedia(m) => ApiError::BadRequest(m),
            UploadError::Internal(m) => ApiError::Internal(m),
        }
    }
}

/// Detect a media type from leading magic bytes. Never trusts a
/// guest-supplied MIME. Returns `None` for anything unrecognized;
/// [`resolve_media_type`] then falls back to the declared extension.
fn detect_media_type(b: &[u8]) -> Option<&'static str> {
    if b.len() >= 8 && b[..8] == [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'] {
        return Some("image/png");
    }
    if b.len() >= 3 && b[..3] == [0xff, 0xd8, 0xff] {
        return Some("image/jpeg");
    }
    if b.len() >= 6 && (&b[..6] == b"GIF87a" || &b[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if b.len() >= 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if b.len() >= 8 && &b[4..8] == b"ftyp" {
        return Some("video/mp4");
    }
    if b.len() >= 4 && b[..4] == [0x1a, 0x45, 0xdf, 0xa3] {
        return Some("video/webm");
    }
    None
}

/// Declared-extension MIME map for types that have no magic bytes.
/// Extensions of *sniffable* types are deliberately absent: for those,
/// matching bytes are the only way in ([`resolve_media_type`]).
fn declared_media_type(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "html" | "htm" => "text/html",
        "md" | "markdown" => "text/markdown",
        "txt" | "log" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "xml" => "application/xml",
        _ => return None,
    })
}

/// Whether `ext` claims one of the sniffable image/video types.
fn sniffable_ext(ext: &str) -> bool {
    matches!(
        ext,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "mp4" | "webm" | "mov"
    )
}

/// Stamp the stored media type — the single authority:
/// 1. A sniff hit always wins.
/// 2. A sniff miss with an extension that claims a sniffable type is
///    `application/octet-stream` — a declared extension can never
///    impersonate a type the sniffer knows.
/// 3. Otherwise the declared-extension table fills in (markdown, HTML,
///    … have no magic bytes).
/// 4. Everything else is `application/octet-stream`.
fn resolve_media_type(sniffed: Option<&'static str>, ext: &str) -> String {
    if let Some(mt) = sniffed {
        return mt.to_string();
    }
    if sniffable_ext(ext) {
        return "application/octet-stream".to_string();
    }
    declared_media_type(ext)
        .unwrap_or("application/octet-stream")
        .to_string()
}

/// Strip control characters (incl. newlines, so a caption can't corrupt
/// SSE framing or log lines) and cap the length. `None` / empty → `None`.
fn sanitize_caption(caption: Option<String>) -> Option<String> {
    let s: String = caption?
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_CAPTION_CHARS)
        .collect();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// Untrusted file names: keep only the final path component, strip
/// control characters and path separators, cap the length. `None` /
/// empty / dot-only → `None` (serving falls back to `<id>.<ext>`).
fn sanitize_file_name(name: Option<String>) -> Option<String> {
    let raw = name?;
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let s: String = base
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '/' && *ch != '\\')
        .take(MAX_FILE_NAME_CHARS)
        .collect();
    if s.is_empty() || s.chars().all(|c| c == '.') {
        None
    } else {
        Some(s)
    }
}

/// The shared core. `src` is the raw file body; `ext` is the declared
/// extension ([`resolve_media_type`] uses it only when sniffing finds
/// nothing). Streams into blob storage with a hard size cap +
/// per-session byte budget, records the row, and emits the event. Auth
/// is the caller's responsibility.
/// Sentinel embedded in the mid-stream cap-exceeded `BlobError` so the
/// caller can map it back to a 413 (vs a generic 500 storage failure).
const SIZE_CAP_SENTINEL: &str = "artifact exceeds size limit";

pub async fn process_upload(
    state: &SharedState,
    session: SessionId,
    mut src: ByteStream,
    ext: &str,
    caption: Option<String>,
    file_name: Option<String>,
    emit_event: bool,
) -> Result<SharedArtifact, UploadError> {
    // Pre-write quota check against existing usage.
    let (count, total) = state
        .services
        .meta
        .artifact_usage(session)
        .await
        .map_err(|e| UploadError::Internal(format!("artifact usage lookup: {e}")))?;
    if count >= MAX_ARTIFACTS_PER_SESSION {
        return Err(UploadError::Quota(format!(
            "per-session artifact count limit reached ({MAX_ARTIFACTS_PER_SESSION})"
        )));
    }
    if total >= MAX_ARTIFACT_TOTAL_BYTES_PER_SESSION {
        return Err(UploadError::Quota(
            "per-session artifact storage limit reached".into(),
        ));
    }

    // Pull a sniff prefix before deciding anything (so an untrusted
    // reject writes nothing).
    let mut prefix = BytesMut::new();
    let mut hit_eof = false;
    while prefix.len() < SNIFF_LEN {
        match src.next().await {
            Some(Ok(chunk)) => prefix.extend_from_slice(&chunk),
            Some(Err(e)) => return Err(UploadError::Internal(format!("read artifact body: {e}"))),
            None => {
                hit_eof = true;
                break;
            }
        }
    }
    if prefix.is_empty() {
        return Err(UploadError::BadMedia("empty artifact body".into()));
    }
    let media_type = resolve_media_type(detect_media_type(&prefix), ext);

    // Server-generated key — the guest never influences the storage path.
    let artifact_id = state.services.entropy.uuid();
    let key = format!("artifacts/{session}/{}", artifact_id.simple());

    // Cap = min(per-file, remaining session budget).
    let remaining_session = (MAX_ARTIFACT_TOTAL_BYTES_PER_SESSION - total).max(0) as u64;
    let cap = MAX_ARTIFACT_BYTES.min(remaining_session);

    let prefix = prefix.freeze();
    let body = async_stream::stream! {
        let mut written: u64 = 0;
        if !prefix.is_empty() {
            written += prefix.len() as u64;
            if written > cap {
                yield Err(BlobError::Protocol(SIZE_CAP_SENTINEL.into()));
                return;
            }
            yield Ok(prefix);
        }
        if !hit_eof {
            while let Some(item) = src.next().await {
                match item {
                    Ok(chunk) => {
                        written += chunk.len() as u64;
                        if written > cap {
                            yield Err(BlobError::Protocol(SIZE_CAP_SENTINEL.into()));
                            return;
                        }
                        yield Ok(chunk);
                    }
                    Err(e) => {
                        yield Err(e);
                        return;
                    }
                }
            }
        }
    };

    let size = match state
        .services
        .blob
        .put_streaming(&key, ByteStream::new(body))
        .await
    {
        Ok(n) => n,
        Err(e) => {
            // Abort: best-effort delete the (possibly partial) object.
            let _ = state.services.blob.delete(&key).await;
            let msg = e.to_string();
            return Err(if msg.contains(SIZE_CAP_SENTINEL) {
                UploadError::TooLarge(format!(
                    "artifact exceeds the size limit ({} MiB) or the session's \
                     remaining storage budget",
                    MAX_ARTIFACT_BYTES / (1024 * 1024)
                ))
            } else {
                UploadError::Internal(format!("store artifact: {e}"))
            });
        }
    };

    if let Err(e) = state
        .services
        .meta
        .insert_artifact(
            artifact_id,
            session,
            &key,
            &media_type,
            size as i64,
            caption.as_deref(),
            file_name.as_deref(),
        )
        .await
    {
        let _ = state.services.blob.delete(&key).await;
        return Err(UploadError::Internal(format!("record artifact: {e}")));
    }

    let id_str = artifact_id.simple().to_string();
    if emit_event {
        if let Err(e) = state
            .emit(
                session,
                SessionEvent::FileShared {
                    artifact_id: id_str.clone(),
                    media_type: media_type.clone(),
                    size_bytes: size,
                    caption,
                    file_name,
                    at: state.services.clock.now_utc(),
                },
            )
            .await
        {
            tracing::warn!(session = %session, error = %e, "emit FileShared failed (artifact stored)");
        }
    }

    Ok(SharedArtifact {
        artifact_id: id_str,
        media_type,
        size_bytes: size,
    })
}

/// Authorize an untrusted in-guest [`UploadRequest`] as the calling VM's
/// session and run the shared core with its body stream, rendering the
/// wire [`UploadResponse`]. Shared by the vsock and split-mode HTTP
/// transports.
async fn authorized_untrusted_upload(
    state: &SharedState,
    caller: GuestCaller,
    header: UploadRequest,
    body: ByteStream,
) -> UploadResponse {
    let session_id = match crate::api::host_http::guest_session(
        state,
        caller.host_id,
        caller.sandbox_id,
        caller.host_session,
        header.session_id,
    )
    .await
    {
        Ok(session_id) => session_id,
        Err(message) => {
            return UploadResponse::Error {
                message: message.into(),
            }
        }
    };
    let (ext, caption, file_name) = match header.op {
        UploadOp::ShareFile { ext, caption, .. } => (ext, caption, None),
        UploadOp::ShareFileNamed {
            ext,
            file_name,
            caption,
            ..
        } => (ext, caption, Some(file_name)),
    };
    match process_upload(
        state,
        session_id,
        body,
        &ext.to_ascii_lowercase(),
        sanitize_caption(caption),
        sanitize_file_name(file_name),
        true,
    )
    .await
    {
        Ok(a) => UploadResponse::Shared {
            artifact_id: a.artifact_id,
            media_type: a.media_type,
            size_bytes: a.size_bytes,
        },
        Err(e) => UploadResponse::Error {
            message: e.message().to_string(),
        },
    }
}

/// The VM a guest upload comes from, as its host names it.
struct GuestCaller {
    host_id: HostId,
    sandbox_id: SandboxId,
    /// The session the host's binding store holds for the sandbox (split
    /// mode); the in-process host has no store of its own.
    host_session: Option<SessionId>,
}

/// Adapt a capped `AsyncRead` (the vsock body after the header frame)
/// into a [`ByteStream`], reading at most `max` bytes.
#[cfg(feature = "embedded-host")]
fn reader_to_bytestream<R>(reader: R, max: u64) -> ByteStream
where
    R: tokio::io::AsyncRead + Send + Unpin + 'static,
{
    let s = async_stream::stream! {
        let mut reader = reader;
        let mut remaining = max;
        let mut buf = vec![0u8; 64 * 1024];
        while remaining > 0 {
            let want = (buf.len() as u64).min(remaining) as usize;
            match tokio::io::AsyncReadExt::read(&mut reader, &mut buf[..want]).await {
                Ok(0) => break,
                Ok(n) => {
                    remaining -= n as u64;
                    yield Ok(Bytes::copy_from_slice(&buf[..n]));
                }
                Err(e) => {
                    yield Err(BlobError::Io(e));
                    return;
                }
            }
        }
    };
    ByteStream::new(s)
}

// ---- vsock transport (Firecracker, in-proc) ----------------------------

/// Handle one in-guest upload connection: read the [`UploadRequest`]
/// header, stream the capped raw body into the shared core, write the
/// [`UploadResponse`]. Wired as the in-process host's `UploadSink` in
/// `lib.rs`. Errors (incl. a refusal) come back as `UploadResponse::Error`.
#[cfg(feature = "embedded-host")]
pub async fn handle_vsock_connection(
    state: SharedState,
    host_id: HostId,
    sandbox_id: SandboxId,
    stream: HarnessByteStream,
) {
    let (mut read_half, mut write_half) = tokio::io::split(stream);
    let header: UploadRequest = match read_msg(&mut read_half).await {
        Ok(h) => h,
        Err(e) => {
            tracing::debug!(error = %e, "upload vsock: malformed header");
            return;
        }
    };
    let body = reader_to_bytestream(read_half, header.op.size_bytes());
    let caller = GuestCaller {
        host_id,
        sandbox_id,
        host_session: None,
    };
    let resp = authorized_untrusted_upload(&state, caller, header, body).await;
    if let Err(e) = write_msg(&mut write_half, &resp).await {
        tracing::debug!(error = %e, "upload vsock: response write failed");
    }
}

// ---- host-facing forwarder (Firecracker split mode) --------------------

/// `POST /api/hosts/{id}/sessions/{session_id}/sandboxes/{sandbox_id}/upload`
/// — ADR 0026 split-mode artifact forwarding.
///
/// The FC host can't run the `UploadSink` locally (it needs the coord's
/// BlobStorage). So the host-agent reads the in-guest [`UploadRequest`]
/// header off the vsock stream, then streams the raw body here; the header
/// rides a base64'd bincode `X-Engram-Upload` request header. The path
/// names the calling sandbox and the session the host's binding store
/// holds for it. Mounted in the bearer-authed `/api/hosts/*` group.
pub async fn upload_forward(
    State(state): State<SharedState>,
    Path((host_id, session_id, sandbox_id)): Path<(HostId, SessionId, SandboxId)>,
    headers: HeaderMap,
    body: Body,
) -> Json<UploadResponse> {
    let header = match decode_upload_header(&headers) {
        Ok(h) => h,
        Err(message) => return Json(UploadResponse::Error { message }),
    };
    let src = ByteStream::new(
        body.into_data_stream()
            .map(|r| r.map_err(|e| BlobError::Protocol(format!("recv artifact body: {e}")))),
    );
    let caller = GuestCaller {
        host_id,
        sandbox_id,
        host_session: Some(session_id),
    };
    Json(authorized_untrusted_upload(&state, caller, header, src).await)
}

// ---- trusted operator pull (any file by path) --------------------------

fn ext_from_path(path: &str) -> String {
    std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("bin")
        .to_ascii_lowercase()
}

/// Adapt an exec event stream (a `cat` of the target file) into a
/// [`ByteStream`]: stdout becomes body bytes; a non-zero exit becomes a
/// stream error so [`process_upload`] aborts + deletes (e.g. the path was
/// missing/unreadable). Ending without an Exit is transport loss, not clean
/// EOF, and also becomes a stream error so truncated bytes are never stored.
/// Refusal is a distinct protocol error. Stderr is dropped.
fn exec_stdout_bytestream(events: ExecEventStream) -> ByteStream {
    let s = async_stream::stream! {
        let mut events = events;
        let mut saw_exit = false;
        while let Some(ev) = events.next().await {
            match ev {
                ExecEvent::Stdout(b) => yield Ok(b),
                ExecEvent::Stderr(_) => {}
                ExecEvent::Exit(Some(0)) => {
                    saw_exit = true;
                    break;
                }
                ExecEvent::Exit(_) => {
                    yield Err(BlobError::Protocol(
                        "reading file from guest failed (cat exited non-zero — \
                         missing or unreadable path?)"
                            .into(),
                    ));
                    return;
                }
                ExecEvent::Refused(reason) => {
                    yield Err(BlobError::Protocol(format!(
                        "reading file from guest exec refused: {reason}"
                    )));
                    return;
                }
            }
        }
        if !saw_exit {
            yield Err(BlobError::Protocol(
                "reading file from guest lost transport mid-read before an Exit frame; \
                 refusing a potentially truncated artifact"
                    .into(),
            ));
        }
    };
    ByteStream::new(s)
}

// ----------------------------------------------------------------
// ADR 0051: transport-agnostic artifact cores for the app-gRPC
// SessionService (`GetArtifact` / `CreateArtifactFromPath`).
//
// Artifacts are served back to the dashboard with MIME-agnostic
// hardening (server-detected `Content-Type`, `X-Content-Type-Options:
// nosniff`, `Content-Disposition: inline`, `Content-Security-Policy:
// sandbox`, `no-store`) applied by the caller — that, not the upload
// allowlist, is what makes serving attacker-controlled bytes to
// operators safe.
// ----------------------------------------------------------------

/// Artifact metadata the gRPC `GetArtifact` stream emits in its first
/// frame (the bytes follow as chunk frames). `size_bytes` is the DB i64;
/// the converter clamps it for the proto u64.
pub struct ArtifactMeta {
    pub media_type: String,
    pub size_bytes: i64,
    pub file_name: String,
}

/// gRPC `GetArtifact` core: resolve the (session-scoped) artifact row and
/// open its blob stream. The gRPC handler re-chunks the `ByteStream` into
/// proto frames; the orchestrator byte route applies the HTTP framing +
/// hardening headers.
pub(crate) async fn get_artifact_core(
    state: &SharedState,
    session: SessionId,
    artifact_id: &str,
) -> Result<(ArtifactMeta, ByteStream), ApiError> {
    let aid = uuid::Uuid::parse_str(artifact_id)
        .map_err(|_| ApiError::BadRequest("invalid artifact id".into()))?;
    // Scoped to the session: a valid-but-mismatched pair 404s.
    let row = state
        .services
        .meta
        .get_artifact(session, aid)
        .await?
        .ok_or_else(|| ApiError::NotFound("artifact not found".into()))?;
    let stream = state
        .services
        .blob
        .get_streaming(&row.blob_key)
        .await
        .map_err(|e| match e {
            BlobError::NotFound => ApiError::NotFound("artifact blob missing".into()),
            other => ApiError::Internal(format!("read artifact blob: {other}")),
        })?;
    // Prefer the stored (sanitized) basename; artifacts from before
    // migration 0110 fall back to `<id>.<ext>`.
    let file_name = row
        .file_name
        .unwrap_or_else(|| format!("{}.{}", aid.simple(), ext_for_media(&row.media_type)));
    Ok((
        ArtifactMeta {
            media_type: row.media_type,
            size_bytes: row.size_bytes,
            file_name,
        },
        stream,
    ))
}

/// gRPC `CreateArtifactFromPath` core: the operator file pull —
/// auto-resume, stream `cat` of the guest path through the shared
/// `process_upload` core.
pub(crate) async fn create_artifact_from_path_core(
    state: &SharedState,
    session: SessionId,
    path: &str,
    caption: Option<String>,
    suppress_event: bool,
) -> Result<SharedArtifact, ApiError> {
    let sandbox_id =
        acquire_live_sandbox(state, session, WakePolicy::AllowWake, EXEC_UNBOUND).await?;
    let exec_req = ExecRequest {
        command: vec!["cat".into(), "--".into(), path.to_string()],
        stdin: None,
        env: std::collections::HashMap::new(),
        workdir: None,
        timeout: Some(std::time::Duration::from_secs(600)),
        exec_id: None,
        stdout_offset: None,
        stderr_offset: None,
        wake: None,
    };
    let stream = state
        .services
        .host
        .exec_stream(sandbox_id, exec_req)
        .await?;
    let body = exec_stdout_bytestream(stream.events);
    let ext = ext_from_path(path);
    let file_name = sanitize_file_name(Some(path.to_string()));
    Ok(process_upload(
        state,
        session,
        body,
        &ext,
        sanitize_caption(caption),
        file_name,
        !suppress_event,
    )
    .await?)
}

/// File extension for a stored media type — used only for the
/// `Content-Disposition` filename (not for stamping; the inverse of
/// [`detect_media_type`] + [`declared_media_type`]). Unknown → `bin`.
fn ext_for_media(media_type: &str) -> &'static str {
    match media_type {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "text/html" => "html",
        "text/markdown" => "md",
        "text/plain" => "txt",
        "text/csv" => "csv",
        "application/json" => "json",
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        "application/xml" => "xml",
        _ => "bin",
    }
}

fn decode_upload_header(headers: &HeaderMap) -> Result<UploadRequest, String> {
    let raw = headers
        .get("x-engram-upload")
        .ok_or_else(|| "missing X-Engram-Upload header".to_string())?
        .to_str()
        .map_err(|_| "X-Engram-Upload not ASCII".to_string())?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(raw)
        .map_err(|e| format!("X-Engram-Upload base64: {e}"))?;
    bincode::deserialize(&bytes).map_err(|e| format!("X-Engram-Upload bincode: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn exec_bytestream_reports_transport_loss_after_delivered_bytes() {
        let events = futures::stream::iter([
            ExecEvent::Stdout(Bytes::from_static(b"hello ")),
            ExecEvent::Stdout(Bytes::from_static(b"world")),
        ]);
        let mut body = exec_stdout_bytestream(Box::pin(events));

        assert!(matches!(
            body.next().await,
            Some(Ok(bytes)) if bytes == Bytes::from_static(b"hello ")
        ));
        assert!(matches!(
            body.next().await,
            Some(Ok(bytes)) if bytes == Bytes::from_static(b"world")
        ));
        match body.next().await {
            Some(Err(BlobError::Protocol(message))) => {
                assert!(message.contains("transport"));
                assert!(message.contains("truncated"));
            }
            other => panic!("expected missing-Exit protocol error, got {other:?}"),
        }
        assert!(body.next().await.is_none());
    }

    #[tokio::test]
    async fn exec_bytestream_zero_exit_ends_cleanly() {
        let events = futures::stream::iter([
            ExecEvent::Stdout(Bytes::from_static(b"complete")),
            ExecEvent::Exit(Some(0)),
        ]);
        let mut body = exec_stdout_bytestream(Box::pin(events));

        assert!(matches!(
            body.next().await,
            Some(Ok(bytes)) if bytes == Bytes::from_static(b"complete")
        ));
        assert!(body.next().await.is_none());
    }

    #[tokio::test]
    async fn exec_bytestream_refusal_is_a_protocol_error() {
        let events = futures::stream::iter([ExecEvent::Refused(
            "journal was GC'd; refusing to spawn".into(),
        )]);
        let mut body = exec_stdout_bytestream(Box::pin(events));

        match body.next().await {
            Some(Err(BlobError::Protocol(message))) => {
                assert!(message.contains("exec refused"), "{message}");
                assert!(message.contains("journal was GC'd"), "{message}");
            }
            other => panic!("expected refusal protocol error, got {other:?}"),
        }
        assert!(body.next().await.is_none());
    }

    #[test]
    fn detects_image_and_video_signatures() {
        assert_eq!(
            detect_media_type(b"\x89PNG\r\n\x1a\n....."),
            Some("image/png")
        );
        assert_eq!(
            detect_media_type(b"\xff\xd8\xff\xe0...."),
            Some("image/jpeg")
        );
        assert_eq!(detect_media_type(b"GIF89a......"), Some("image/gif"));
        assert_eq!(
            detect_media_type(b"RIFF\x00\x00\x00\x00WEBPVP8 "),
            Some("image/webp")
        );
        assert_eq!(
            detect_media_type(b"\x00\x00\x00\x18ftypmp42"),
            Some("video/mp4")
        );
        assert_eq!(
            detect_media_type(b"\x1a\x45\xdf\xa3...."),
            Some("video/webm")
        );
    }

    #[test]
    fn sniffer_ignores_text_formats() {
        // Text formats have no magic bytes; the declared-extension arm
        // of resolve_media_type stamps them.
        assert_eq!(detect_media_type(b"<svg xmlns=\"http"), None);
        assert_eq!(detect_media_type(b"<!DOCTYPE html>."), None);
        assert_eq!(detect_media_type(b"#!/bin/sh\necho ."), None);
    }

    #[test]
    fn resolve_sniff_hit_wins_over_extension() {
        let png = detect_media_type(b"\x89PNG\r\n\x1a\n.....");
        assert_eq!(resolve_media_type(png, "html"), "image/png");
    }

    #[test]
    fn resolve_declared_extension_fills_in_for_text_formats() {
        assert_eq!(resolve_media_type(None, "html"), "text/html");
        assert_eq!(resolve_media_type(None, "htm"), "text/html");
        assert_eq!(resolve_media_type(None, "md"), "text/markdown");
        assert_eq!(resolve_media_type(None, "markdown"), "text/markdown");
        assert_eq!(resolve_media_type(None, "txt"), "text/plain");
        assert_eq!(resolve_media_type(None, "csv"), "text/csv");
        assert_eq!(resolve_media_type(None, "json"), "application/json");
        assert_eq!(resolve_media_type(None, "svg"), "image/svg+xml");
        assert_eq!(resolve_media_type(None, "pdf"), "application/pdf");
        assert_eq!(resolve_media_type(None, "xml"), "application/xml");
    }

    #[test]
    fn resolve_extension_cannot_impersonate_a_sniffable_type() {
        // A .png that is not a PNG must not be stamped image/png.
        for ext in ["png", "jpg", "jpeg", "gif", "webp", "mp4", "webm", "mov"] {
            assert_eq!(
                resolve_media_type(None, ext),
                "application/octet-stream",
                "ext {ext}"
            );
        }
    }

    #[test]
    fn resolve_unknown_extension_is_octet_stream() {
        assert_eq!(resolve_media_type(None, "exe"), "application/octet-stream");
        assert_eq!(resolve_media_type(None, ""), "application/octet-stream");
    }

    #[test]
    fn ext_for_media_inverts_the_stamp_table() {
        for ext in ["html", "md", "txt", "csv", "json", "svg", "pdf", "xml"] {
            let mt = declared_media_type(ext).unwrap();
            // Canonical extension maps back to a declared extension of
            // the same type (html/htm, md/markdown collapse).
            assert_eq!(declared_media_type(ext_for_media(mt)), Some(mt));
        }
        assert_eq!(ext_for_media("application/octet-stream"), "bin");
    }

    #[test]
    fn sanitize_file_name_keeps_basename_and_strips_control() {
        assert_eq!(
            sanitize_file_name(Some("/work/out/report.html".into())).as_deref(),
            Some("report.html")
        );
        assert_eq!(
            sanitize_file_name(Some("..\\..\\evil\\shot.png".into())).as_deref(),
            Some("shot.png")
        );
        assert_eq!(
            sanitize_file_name(Some("a\nb.txt".into())).as_deref(),
            Some("ab.txt")
        );
        assert_eq!(sanitize_file_name(Some("..".into())), None);
        assert_eq!(sanitize_file_name(Some("trailing/".into())), None);
        assert_eq!(sanitize_file_name(Some(String::new())), None);
        assert_eq!(sanitize_file_name(None), None);
        let long = format!("{}.html", "x".repeat(400));
        assert_eq!(
            sanitize_file_name(Some(long)).unwrap().chars().count(),
            MAX_FILE_NAME_CHARS
        );
    }

    #[test]
    fn sanitize_caption_strips_control_and_caps_length() {
        assert_eq!(
            sanitize_caption(Some("hello\nworld\t!".into())).as_deref(),
            Some("helloworld!")
        );
        assert_eq!(sanitize_caption(Some("".into())), None);
        assert_eq!(sanitize_caption(None), None);
        let long: String = "x".repeat(1000);
        assert_eq!(sanitize_caption(Some(long)).unwrap().chars().count(), 280);
    }
}
