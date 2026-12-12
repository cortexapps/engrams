-- The header values an API caller gives in the typed session policy of a
-- session create, sealed under the deployment KEK with the same envelope
-- as session_secrets, plus associated data that binds each row to its
-- session id. The plaintext is a JSON map from the key that the
-- session's integration policy names (IntegrationInject.session_value) to
-- the header value. The values are kept apart from session_secrets because
-- that map is replayed into the guest env, and these must never reach it.
--
-- Invariant: a session in a terminal state (completed, failed, dead) has
-- no row here. The store deletes the row in the transaction of every status
-- write into a terminal state. ON DELETE CASCADE covers a deleted session
-- row (a pending create that is rolled back).
--
-- Expand only: the previous build does not read or write this table.
CREATE TABLE IF NOT EXISTS session_credential_values (
    session_id   UUID        PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    wrapped_dek  BYTEA       NOT NULL,
    nonce        BYTEA       NOT NULL,
    ciphertext   BYTEA       NOT NULL,
    key_id       TEXT        NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL
);
