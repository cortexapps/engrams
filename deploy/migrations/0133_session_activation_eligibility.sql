-- A pre-existing row with no activation time may have run before metering began.
ALTER TABLE sessions ADD COLUMN track_first_activation BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE sessions ALTER COLUMN track_first_activation SET DEFAULT true;

CREATE OR REPLACE FUNCTION stamp_session_lifetime() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = 'active' AND OLD.track_first_activation AND OLD.first_active_at IS NULL THEN
        NEW.first_active_at := NEW.updated_at;
    END IF;
    IF NEW.status IN ('completed', 'failed', 'dead') AND OLD.terminated_at IS NULL THEN
        NEW.terminated_at := NEW.updated_at;
    END IF;
    RETURN NEW;
END
$$;
