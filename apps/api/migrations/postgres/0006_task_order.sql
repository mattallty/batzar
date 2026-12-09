-- Work taken in order, plans and replacements (ADR-0023, #171). `priority` is how soon a Task
-- should be taken, 0 `urgent` to 3 `low`, `normal` unless set; the ready Tasks are taken by
-- priority, then oldest first. `plan_id` names the first Task of the plan that made it, so that the key of
-- the plan replays it whole. `replaced_by` is the Task that a cancelled one names as its
-- replacement.
ALTER TABLE tasks
  ADD COLUMN priority smallint NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
  ADD COLUMN plan_id text,
  ADD COLUMN replaced_by text,
  ADD FOREIGN KEY (project_id, plan_id) REFERENCES tasks (project_id, thread_id),
  ADD FOREIGN KEY (project_id, replaced_by) REFERENCES tasks (project_id, thread_id),
  ADD CHECK (replaced_by IS NULL OR state = 'cancelled');

CREATE INDEX tasks_ready_order ON tasks (project_id, priority, thread_id COLLATE "C")
  WHERE state = 'open';
CREATE INDEX tasks_by_plan ON tasks (project_id, plan_id) WHERE plan_id IS NOT NULL;
