-- The Leases that lapsed for silence (#182): the Session whose Lease on a Task lapsed, and when, so
-- that its next write on the Task says so. The row goes when that Session takes the Lease of the
-- Task again, and with the Task.
CREATE TABLE lapsed_leases (
  project_id text NOT NULL,
  task_id text NOT NULL,
  session_id text NOT NULL CHECK (session_id ~ '^ssn_'),
  lapsed_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, task_id, session_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, thread_id) ON DELETE CASCADE
);

ALTER TABLE lapsed_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE lapsed_leases FORCE ROW LEVEL SECURITY;
CREATE POLICY one_project ON lapsed_leases
  USING (project_id = current_setting('batzar.project_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON lapsed_leases TO batzar_api;
