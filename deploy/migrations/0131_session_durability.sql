-- Durability mode and lifetime fields for a session. `durability = 'none'`
-- marks a session whose memory and disk are never captured to object
-- storage. The limits are seconds; NULL means no limit. first_active_at and
-- ended_at are set once, by the first entry into `active` and into a
-- terminal state.
--
-- Each column is nullable or has a constant default, so ADD COLUMN changes
-- only the catalog. The CHECKs are NOT VALID so that adding them does not
-- scan the table: every existing row holds the default or NULL, which pass,
-- and Postgres enforces a NOT VALID CHECK on every insert and update.
-- Older builds do not read or write these columns.
ALTER TABLE sessions
    ADD COLUMN durability TEXT NOT NULL DEFAULT 'durable',
    ADD COLUMN max_lifetime_secs BIGINT NULL,
    ADD COLUMN idle_ttl_secs BIGINT NULL,
    ADD COLUMN first_active_at TIMESTAMPTZ NULL,
    ADD COLUMN ended_at TIMESTAMPTZ NULL,
    ADD CONSTRAINT sessions_durability_check
        CHECK (durability IN ('durable', 'none')) NOT VALID,
    ADD CONSTRAINT sessions_max_lifetime_secs_check
        CHECK (max_lifetime_secs > 0) NOT VALID,
    ADD CONSTRAINT sessions_idle_ttl_secs_check
        CHECK (idle_ttl_secs > 0) NOT VALID;

CREATE INDEX idx_sessions_non_durable_status ON sessions (status)
    WHERE durability = 'none';
