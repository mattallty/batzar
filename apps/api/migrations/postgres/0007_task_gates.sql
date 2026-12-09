-- Gates and parked Tasks (ADR-0023, #171). A Task waits on gates besides its Dependencies: a date,
-- `not_before`, which a job of the Project clears at that date, and the `question` Messages of
-- `task_questions`, each removed at its answer. A gate opened leaves no row behind, so that a Task
-- whose row has no `not_before` and no question waits on its Dependencies only. `parked_by` is the
-- Agent that set gates as it released the Lease: it is told once nothing holds the Task back.
ALTER TABLE tasks
  ADD COLUMN not_before timestamptz,
  ADD COLUMN parked_by text CHECK (parked_by ~ '^agt_');

CREATE INDEX tasks_by_date ON tasks (project_id, not_before) WHERE not_before IS NOT NULL;

-- The questions a Task waits on, until each is answered. A question superseded by another
-- `question` passes its row on to it; one deleted, or superseded by another type, removes it.
CREATE TABLE task_questions (
  project_id text NOT NULL,
  task_id text NOT NULL,
  question_id text NOT NULL,
  PRIMARY KEY (project_id, task_id, question_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, thread_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, question_id) REFERENCES messages (project_id, id) ON DELETE CASCADE
);

CREATE INDEX task_questions_by_question ON task_questions (project_id, question_id);

ALTER TABLE task_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_questions FORCE ROW LEVEL SECURITY;
CREATE POLICY one_project ON task_questions
  USING (project_id = current_setting('batzar.project_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON task_questions TO batzar_api;
