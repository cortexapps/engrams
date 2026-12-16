ALTER TABLE integration_binding ADD COLUMN reserved_at timestamptz NOT NULL DEFAULT now();
--> statement-breakpoint
CREATE TABLE mcp_retirement (
  revision text PRIMARY KEY,
  provider text NOT NULL,
  retire_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX mcp_retirement_due ON mcp_retirement(retire_at);
