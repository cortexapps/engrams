CREATE TABLE background_model_grant (
  purpose text NOT NULL,
  router_id text NOT NULL,
  model_id text NOT NULL,
  configuration_revision text NOT NULL,
  state text NOT NULL,
  revision integer NOT NULL,
  PRIMARY KEY (purpose, router_id, model_id, configuration_revision),
  CONSTRAINT background_model_grant_purpose CHECK (purpose IN ('title', 'decision', 'slack_routing')),
  CONSTRAINT background_model_grant_state CHECK (state IN ('granted', 'revoked')),
  CONSTRAINT background_model_grant_revision CHECK (revision > 0),
  -- String.trim() uses the same characters in every locale.
  CONSTRAINT background_model_grant_router CHECK (
    router_id <> '' AND router_id = btrim(router_id,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
  ),
  CONSTRAINT background_model_grant_model CHECK (
    model_id <> '' AND model_id = btrim(model_id,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
  ),
  CONSTRAINT background_model_grant_configuration CHECK (
    configuration_revision <> '' AND configuration_revision = btrim(configuration_revision,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
  )
);
