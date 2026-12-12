-- Durability mode and lifetime fields for a session. `durability =
-- 'ephemeral'` marks a session whose memory and disk are never captured to
-- object storage. The limits are seconds; NULL means no limit.
-- first_active_at and ended_at are set once, by the first entry into
-- `active` and into a terminal state. They stay NULL for a session that
-- became active or ended before these columns existed, or under an older
-- build during a roll. There is no backfill.
--
-- A blocked ALTER fails after the lock timeout instead of holding every
-- session query in the lock queue behind it; the migration then rolls back
-- and the next coordinator boot tries again.
--
-- Each column is nullable or has a constant default, so ADD COLUMN changes
-- only the catalog. The CHECKs are NOT VALID so that adding them does not
-- scan the table: every existing row holds the default or NULL, which pass,
-- and Postgres enforces a NOT VALID CHECK on every insert and update.
-- Migration 0132 validates them. Older builds do not read or write these
-- columns.
SET LOCAL lock_timeout = '2s';

ALTER TABLE sessions
    ADD COLUMN durability TEXT NOT NULL DEFAULT 'durable',
    ADD COLUMN max_lifetime_secs BIGINT NULL,
    ADD COLUMN idle_ttl_secs BIGINT NULL,
    ADD COLUMN first_active_at TIMESTAMPTZ NULL,
    ADD COLUMN ended_at TIMESTAMPTZ NULL,
    ADD CONSTRAINT sessions_durability_check
        CHECK (durability IN ('durable', 'ephemeral')) NOT VALID,
    ADD CONSTRAINT sessions_max_lifetime_secs_check
        CHECK (max_lifetime_secs > 0) NOT VALID,
    ADD CONSTRAINT sessions_idle_ttl_secs_check
        CHECK (idle_ttl_secs > 0) NOT VALID;
