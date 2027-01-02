CREATE TABLE title_event_route (
  session_id text NOT NULL,
  event_idx bigint NOT NULL,
  choice jsonb NOT NULL,
  PRIMARY KEY (session_id, event_idx),
  CONSTRAINT title_event_route_index CHECK (event_idx >= 0),
  CONSTRAINT title_event_route_choice CHECK (jsonb_typeof(choice) = 'object')
);
--> statement-breakpoint
CREATE TABLE decision_step_route (
  run_id text NOT NULL REFERENCES automation_run (id) ON DELETE CASCADE,
  frame_path text NOT NULL,
  choice jsonb NOT NULL,
  PRIMARY KEY (run_id, frame_path),
  CONSTRAINT decision_step_route_choice CHECK (jsonb_typeof(choice) = 'object')
);
