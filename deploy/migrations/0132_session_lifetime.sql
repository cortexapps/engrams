-- The transition writer supplies updated_at from the coordinator clock.
-- Keep these times stable when teardown clears the host binding.
ALTER TABLE sessions
    ADD COLUMN first_active_at TIMESTAMPTZ,
    ADD COLUMN terminated_at TIMESTAMPTZ;

CREATE FUNCTION stamp_session_lifetime() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = 'active' AND OLD.first_active_at IS NULL THEN
        NEW.first_active_at := NEW.updated_at;
    END IF;
    IF NEW.status IN ('completed', 'failed', 'dead') AND OLD.terminated_at IS NULL THEN
        NEW.terminated_at := NEW.updated_at;
    END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER session_lifetime BEFORE UPDATE OF status ON sessions
    FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status)
    EXECUTE FUNCTION stamp_session_lifetime();
