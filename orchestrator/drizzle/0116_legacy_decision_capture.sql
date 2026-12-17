CREATE TABLE legacy_decision_capture (
  singleton boolean PRIMARY KEY,
  closed boolean NOT NULL,
  configuration_revision text,
  CONSTRAINT legacy_decision_capture_singleton CHECK (singleton),
  CONSTRAINT legacy_decision_capture_closed CHECK (NOT closed OR configuration_revision IS NOT NULL),
  CONSTRAINT legacy_decision_capture_configuration CHECK (
    configuration_revision <> '' AND configuration_revision = btrim(configuration_revision,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
  )
);
--> statement-breakpoint
INSERT INTO legacy_decision_capture (singleton, closed, configuration_revision)
VALUES (true, false, NULL);
