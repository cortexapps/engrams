-- Operator labels: a flat string-to-string JSON object set at create and
-- never changed. The list filter runs over the live set, which
-- idx_sessions_status already narrows, so the column has no index.
ALTER TABLE sessions ADD COLUMN labels JSONB NOT NULL DEFAULT '{}'::jsonb;
