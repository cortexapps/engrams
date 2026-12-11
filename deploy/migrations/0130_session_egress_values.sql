-- The header values an API caller gives in the typed egress field of a
-- session create, sealed under the deployment KEK with the same envelope
-- as session_secrets. The plaintext is a JSON map from the key that the
-- session's integration policy names (IntegrationInject.session_value) to
-- the header value. The values are kept apart from session_secrets because
-- that map is replayed into the guest env, and these must never reach it.
--
-- The coordinator deletes the row when the session ends. ON DELETE CASCADE
-- removes it with the session row as a backstop.
--
-- Expand only: the previous build does not read or write this table.
CREATE TABLE IF NOT EXISTS session_egress_values (
    session_id   UUID        PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    wrapped_dek  BYTEA       NOT NULL,
    nonce        BYTEA       NOT NULL,
    ciphertext   BYTEA       NOT NULL,
    key_id       TEXT        NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL
);
