use crate::{error::ApiError, state::SharedState};
use engram_core::SessionId;
use serde::Serialize;
use std::collections::HashMap;
/// Seal the per-request `secrets` overrides under the deployment KEK —
/// PURE crypto, no PG write. Issue #535 (b): the async KEK seal has no
/// place inside `reserve_and_persist_create`'s DB transaction, so it
/// happens here, BEFORE that call, and the sealed row rides
/// `SessionCreateWriteSet::sealed_secrets` into the transaction instead of
/// a separate post-insert `upsert_session_secrets` write. Caller is
/// expected to have validated `overrides` is non-empty.
pub(crate) async fn seal_session_secrets(
    state: &SharedState,
    session_id: SessionId,
    overrides: &HashMap<String, String>,
) -> Result<engram_core::types::registry::SessionSecrets, ApiError> {
    seal_session_json(state, session_id, overrides, &[], "session secrets").await
}

/// Seal `value`, JSON-encoded, under the deployment KEK into the
/// per-session envelope. `aad` is authenticated but not stored (see
/// `CredCipher::seal_with_aad`); [`open_session_json`] needs the same bytes.
/// `what` names the value in errors; the value itself never appears in one.
pub(crate) async fn seal_session_json<T: Serialize>(
    state: &SharedState,
    session_id: SessionId,
    value: &T,
    aad: &[u8],
    what: &str,
) -> Result<engram_core::types::registry::SessionSecrets, ApiError> {
    let plaintext = serde_json::to_vec(value)
        .map_err(|e| ApiError::Internal(format!("serialize {what}: {e}")))?;
    let cipher = engram_crypto::CredCipher::new(state.services.kek.as_ref());
    let sealed = cipher
        .seal_with_aad(&plaintext, aad)
        .await
        .map_err(|e| ApiError::Internal(format!("seal {what}: {e}")))?;
    Ok(engram_core::types::registry::SessionSecrets {
        session_id,
        wrapped_dek: sealed.wrapped_dek,
        nonce: sealed.nonce.to_vec(),
        ciphertext: sealed.ciphertext,
        key_id: sealed.key_id,
        created_at: state.services.clock.now_utc(),
    })
}

/// Reverse of [`seal_session_json`].
pub(crate) async fn open_session_json<T: serde::de::DeserializeOwned>(
    state: &SharedState,
    row: engram_core::types::registry::SessionSecrets,
    aad: &[u8],
    what: &str,
) -> Result<T, ApiError> {
    let nonce: [u8; 12] = row
        .nonce
        .as_slice()
        .try_into()
        .map_err(|_| ApiError::Internal(format!("{what}: nonce wrong length")))?;
    let sealed = engram_crypto::SealedCred {
        wrapped_dek: row.wrapped_dek,
        nonce,
        ciphertext: row.ciphertext,
        key_id: row.key_id,
    };
    let cipher = engram_crypto::CredCipher::new(state.services.kek.as_ref());
    let plaintext = cipher
        .open_with_aad(&sealed, aad)
        .await
        .map_err(|e| ApiError::Internal(format!("open {what}: {e}")))?;
    serde_json::from_slice(&plaintext)
        .map_err(|e| ApiError::Internal(format!("deserialize {what}: {e}")))
}

/// Reverse of [`seal_session_secrets`]: fetch the sealed row,
/// open it under the deployment KEK, and return the original
/// `(name, value)` map. `Ok(None)` when no row exists (the session
/// either had no overrides at create or was created before this
/// persistence path landed).
pub(crate) async fn load_session_secrets(
    state: &SharedState,
    session_id: SessionId,
) -> Result<Option<HashMap<String, String>>, ApiError> {
    match state.services.meta.get_session_secrets(session_id).await? {
        Some(row) => Ok(Some(
            open_session_json(state, row, &[], "session secrets").await?,
        )),
        None => Ok(None),
    }
}
