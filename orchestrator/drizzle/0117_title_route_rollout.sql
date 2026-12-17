CREATE TABLE title_route_rollout (
  singleton boolean PRIMARY KEY,
  active boolean NOT NULL,
  admission_open boolean NOT NULL,
  minimum_reader integer NOT NULL,
  enabled boolean NOT NULL,
  CONSTRAINT title_route_rollout_singleton CHECK (singleton),
  CONSTRAINT title_route_rollout_state CHECK (
    (active AND minimum_reader >= 1) OR
    (NOT active AND NOT admission_open AND minimum_reader = 0 AND enabled)
  )
);
--> statement-breakpoint
INSERT INTO title_route_rollout (singleton, active, admission_open, minimum_reader, enabled)
VALUES (true, false, false, 0, true);
