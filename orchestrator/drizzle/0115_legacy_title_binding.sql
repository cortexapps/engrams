CREATE TABLE legacy_title_binding (
  singleton boolean PRIMARY KEY,
  purpose text NOT NULL,
  router_id text NOT NULL,
  model_id text NOT NULL,
  configuration_revision text NOT NULL,
  CONSTRAINT legacy_title_binding_singleton CHECK (singleton),
  CONSTRAINT legacy_title_binding_purpose CHECK (purpose = 'title'),
  CONSTRAINT legacy_title_binding_router CHECK (router_id = 'openrouter'),
  CONSTRAINT legacy_title_binding_model CHECK (model_id = 'deepseek/deepseek-v4-flash'),
  FOREIGN KEY (purpose, router_id, model_id, configuration_revision)
    REFERENCES background_model_grant (purpose, router_id, model_id, configuration_revision)
    ON DELETE RESTRICT
);
