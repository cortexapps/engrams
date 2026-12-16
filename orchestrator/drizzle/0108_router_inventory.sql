CREATE TABLE router_inventory (
  router_id text NOT NULL,
  configuration_revision text NOT NULL,
  operation text NOT NULL,
  targets jsonb,
  last_successful_sync_at timestamptz,
  last_attempt_at timestamptz NOT NULL,
  last_error text,
  PRIMARY KEY (router_id, configuration_revision, operation),
  CONSTRAINT router_inventory_router CHECK (router_id ~ '[^[:space:]]'),
  CONSTRAINT router_inventory_revision CHECK (configuration_revision ~ '[^[:space:]]'),
  CONSTRAINT router_inventory_operation CHECK (operation ~ '[^[:space:]]'),
  CONSTRAINT router_inventory_array CHECK (jsonb_typeof(targets) = 'array'),
  CONSTRAINT router_inventory_success CHECK ((targets IS NULL) = (last_successful_sync_at IS NULL))
);
