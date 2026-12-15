CREATE TABLE mcp_destination (
  fingerprint text PRIMARY KEY,
  destination jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE integration_consent ADD COLUMN destination_hash text;
