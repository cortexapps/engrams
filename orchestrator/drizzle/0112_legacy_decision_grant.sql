CREATE TABLE legacy_decision_grant (
  automation_id text NOT NULL,
  version integer NOT NULL,
  definition_hash text NOT NULL,
  block_id text NOT NULL,
  purpose text NOT NULL,
  router_id text NOT NULL,
  configuration_revision text NOT NULL,
  selection_kind text NOT NULL,
  model_id text,
  PRIMARY KEY (automation_id, version, definition_hash, block_id),
  FOREIGN KEY (automation_id, version) REFERENCES automation_version (automation_id, version) ON DELETE CASCADE,
  CONSTRAINT legacy_decision_grant_version CHECK (version > 0),
  CONSTRAINT legacy_decision_grant_hash CHECK (definition_hash ~ '^sha256:[0-9a-f]{64}$'),
  CONSTRAINT legacy_decision_grant_purpose CHECK (purpose IN ('decision', 'slack_routing')),
  CONSTRAINT legacy_decision_grant_router CHECK (router_id = 'openrouter'),
  CONSTRAINT legacy_decision_grant_selection CHECK (
    (selection_kind IN ('omitted', 'literal') AND model_id IS NOT NULL) OR
    (selection_kind IN ('template', 'reference') AND model_id IS NULL)
  ),
  -- Match String.trim() independently of the database locale.
  CONSTRAINT legacy_decision_grant_automation CHECK (
    automation_id <> '' AND automation_id = btrim(automation_id,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
  ),
  CONSTRAINT legacy_decision_grant_block CHECK (
    block_id <> '' AND block_id = btrim(block_id,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
  ),
  CONSTRAINT legacy_decision_grant_configuration CHECK (
    configuration_revision <> '' AND configuration_revision = btrim(configuration_revision,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
  ),
  CONSTRAINT legacy_decision_grant_model CHECK (
    model_id <> '' AND model_id = btrim(model_id,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
  )
);
