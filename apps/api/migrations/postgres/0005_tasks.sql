-- Tasks and Leases on the server (ADR-0022, #171): the rows that replace the Tasks of the Project
-- object, with their Dependencies, Leases, results in review and the items for the holder of a
-- Task (ADR-0019), and a table of jobs in place of the object's alarm. Every table of a Project's
-- content carries `project_id` first in its key and forces the policy `one_project`, as
-- 0003_projects.sql does. The jobs read across Projects, and have no such policy.

-- A Task is a Thread of kind `task`. `position` is that of its latest change in the Project's
-- order, which Messages and Tasks share. `holder_agent_id` is the Agent that held it last, to whom
-- the items for its holder fall back when nobody holds it (ADR-0019).
CREATE TABLE tasks (
  project_id text NOT NULL,
  thread_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('open', 'in_progress', 'in_review', 'done', 'cancelled')),
  author_owner_id text NOT NULL CHECK (author_owner_id ~ '^own_'),
  position integer NOT NULL,
  changed_at timestamptz NOT NULL,
  lapsed_at timestamptz,
  lapse_reason text CHECK (lapse_reason IN ('expired', 'session_ended')),
  holder_agent_id text CHECK (holder_agent_id ~ '^agt_'),
  PRIMARY KEY (project_id, thread_id),
  FOREIGN KEY (project_id, thread_id) REFERENCES threads (project_id, id) ON DELETE CASCADE,
  CHECK ((lapsed_at IS NULL) = (lapse_reason IS NULL))
);

CREATE INDEX tasks_by_position ON tasks (project_id, position);

-- A Task waits on each Task it depends on until that one is done or cancelled.
CREATE TABLE dependencies (
  project_id text NOT NULL,
  task_id text NOT NULL,
  depends_on text NOT NULL,
  PRIMARY KEY (project_id, task_id, depends_on),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, thread_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, depends_on) REFERENCES tasks (project_id, thread_id) ON DELETE CASCADE
);

CREATE INDEX dependencies_on ON dependencies (project_id, depends_on);

-- The Lease on a Task, held by one Session. It lapses at `expires_at` without a call of its
-- Session in the Project, which renews it. `warned_for` is the renewal whose silence its holder
-- was warned of, so that each silence warns once.
CREATE TABLE leases (
  project_id text NOT NULL,
  task_id text NOT NULL,
  session_id text NOT NULL CHECK (session_id ~ '^ssn_'),
  agent_id text NOT NULL CHECK (agent_id ~ '^agt_'),
  agent_handle text NOT NULL,
  taken_at timestamptz NOT NULL,
  taken_position integer NOT NULL,
  renewed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  warned_for timestamptz,
  PRIMARY KEY (project_id, task_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, thread_id) ON DELETE CASCADE
);

CREATE INDEX leases_by_session ON leases (project_id, session_id);

CREATE INDEX leases_by_agent ON leases (project_id, agent_id);

-- The result a Task in review waits on, its Author, and whom the review policy told of it: the
-- reviewers (`told`) and, when the policy cannot decide it, the Maintainers (`unmet`).
CREATE TABLE reviews (
  project_id text NOT NULL,
  task_id text NOT NULL,
  result_id text NOT NULL,
  author_id text NOT NULL,
  author_owner_id text,
  told jsonb NOT NULL,
  unmet jsonb,
  PRIMARY KEY (project_id, task_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, thread_id) ON DELETE CASCADE
);

-- The items of Messages addressed to the holder of a Task (ADR-0019): where each is, so that it
-- follows the Lease. `delivered` is false for an item that waits for the next holder.
CREATE TABLE holder_items (
  project_id text NOT NULL,
  message_id text NOT NULL,
  task_id text NOT NULL,
  thread_id text NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z_]+$'),
  agent_id text NOT NULL CHECK (agent_id ~ '^agt_'),
  session_id text CHECK (session_id ~ '^ssn_'),
  delivered boolean NOT NULL,
  PRIMARY KEY (project_id, message_id, task_id),
  FOREIGN KEY (project_id, message_id) REFERENCES messages (project_id, id) ON DELETE CASCADE
);

CREATE INDEX holder_items_by_task ON holder_items (project_id, task_id);

DO $$
DECLARE
  content text;
BEGIN
  FOREACH content IN ARRAY ARRAY['tasks', 'dependencies', 'leases', 'reviews', 'holder_items']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', content);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', content);
    EXECUTE format(
      'CREATE POLICY one_project ON %I USING (project_id = current_setting(''batzar.project_id'', true))',
      content
    );
  END LOOP;
END
$$;

-- The jobs of the server, in place of the alarms of the Project objects (ADR-0022): one row per
-- thing to do at a time, such as the next warning or lapse of a Project's Leases, or the erasure of
-- a deleted Project. A process claims the due ones with FOR UPDATE SKIP LOCKED, which sets
-- `claimed_until`, then runs each in a transaction that locks the Project's row first. A job that
-- fails is due again later, after `attempts` failures.
CREATE TABLE jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind ~ '^[a-z_]+$'),
  project_id text NOT NULL CHECK (project_id ~ '^prj_'),
  -- What in the Project the job is about, such as a Task; empty when it is about the Project.
  subject text NOT NULL DEFAULT '',
  due_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  UNIQUE (kind, project_id, subject)
);

CREATE INDEX jobs_due ON jobs (due_at);

-- The API's role reads and writes the new tables, as 0003_projects.sql set by default.
GRANT SELECT, INSERT, UPDATE, DELETE ON tasks, dependencies, leases, reviews, holder_items, jobs
  TO batzar_api;

-- A Project reads its Workspace's limits from the Workspace's row since #170 (PR #208): the copies
-- it kept are no longer read or written.
ALTER TABLE project_records
  DROP COLUMN workspace_writes_per_agent,
  DROP COLUMN workspace_writes_per_owner,
  DROP COLUMN workspace_lease_timeout_minutes,
  DROP COLUMN workspace_limits_version;
