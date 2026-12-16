ALTER TABLE integration_binding ADD COLUMN target_hash text;
--> statement-breakpoint
CREATE TABLE integration_consent (
  state text PRIMARY KEY,
  session_id text NOT NULL,
  user_id text NOT NULL,
  binding_id text NOT NULL REFERENCES integration_binding(id) ON DELETE CASCADE,
  previous_revision text NOT NULL,
  revision text NOT NULL UNIQUE,
  target_hash text NOT NULL,
  resource text NOT NULL,
  sealed_flow text NOT NULL,
  expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX integration_consent_expiry ON integration_consent(expires_at);
--> statement-breakpoint
CREATE TABLE integration_registration (
  fingerprint text PRIMARY KEY,
  client_id text NOT NULL
);
