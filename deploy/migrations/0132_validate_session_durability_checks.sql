-- Validate the 0131 CHECKs. VALIDATE CONSTRAINT scans sessions under a
-- SHARE UPDATE EXCLUSIVE lock, which does not block reads or writes. The
-- lock timeout keeps it from waiting behind a long-held lock; on timeout
-- the migration rolls back and the next coordinator boot tries again.
SET LOCAL lock_timeout = '2s';

ALTER TABLE sessions VALIDATE CONSTRAINT sessions_durability_check;
ALTER TABLE sessions VALIDATE CONSTRAINT sessions_max_lifetime_secs_check;
ALTER TABLE sessions VALIDATE CONSTRAINT sessions_idle_ttl_secs_check;
