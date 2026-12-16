ALTER TABLE integration_registration
  ALTER COLUMN client_id DROP NOT NULL,
  ADD COLUMN claim_until timestamptz,
  ADD CONSTRAINT registration_state CHECK ((client_id IS NULL) <> (claim_until IS NULL));
