CREATE TABLE session_route_rollout (
  singleton boolean PRIMARY KEY,
  active boolean NOT NULL,
  admission_open boolean NOT NULL,
  minimum_reader integer NOT NULL,
  CONSTRAINT session_route_rollout_singleton CHECK (singleton),
  CONSTRAINT session_route_rollout_admission CHECK (active OR NOT admission_open),
  CONSTRAINT session_route_rollout_reader CHECK (
    (active AND minimum_reader >= 1) OR (NOT active AND minimum_reader = 0)
  )
);
--> statement-breakpoint
INSERT INTO session_route_rollout (singleton, active, admission_open, minimum_reader)
VALUES (true, false, false, 0);
