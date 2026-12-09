-- The core of the Projects on the server (ADR-0022, #170): the rows that replace the Project object
-- of ADR-0002 for its Threads, Messages, Brief, quotas, idempotency keys and search. Tasks and
-- Leases follow in #171. Every table of a Project's content carries `project_id`, first in its
-- primary key. The Project store opens each transaction for one Project and names it with
-- `SET LOCAL batzar.project_id`, and row-level security, forced on these tables, backs it up: a
-- query that forgets its filter finds no row of another Project. A write locks the Project's row
-- in `project_records` first, so that the writes of one Project take turns.

-- Search folds accents and case, and stems nothing: the words of a Project are in any language.
CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE TEXT SEARCH CONFIGURATION batzar_search (COPY = simple);

ALTER TEXT SEARCH CONFIGURATION batzar_search
  ALTER MAPPING FOR asciiword, asciihword, hword_asciipart, word, hword, hword_part
  WITH unaccent, simple;

-- The role the API connects as (ADR-0022), which owns no table, so that the policies hold for it.
-- The deployment creates it with LOGIN; where it has not, such as for the tests, it is made here,
-- without LOGIN, for the server to take with SET ROLE.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'batzar_api') THEN
    CREATE ROLE batzar_api NOLOGIN;
  END IF;
END
$$;

-- The Project itself, whose row its writes lock. Its name is stored here only. The limits are
-- those its Maintainers set and those its Workspace set, NULL where they follow the default.
CREATE TABLE project_records (
  id text PRIMARY KEY CHECK (id ~ '^prj_'),
  workspace_id text NOT NULL CHECK (workspace_id ~ '^ws_'),
  slug text NOT NULL,
  name text NOT NULL,
  region text NOT NULL CHECK (region IN ('eu', 'us')),
  visibility text NOT NULL CHECK (visibility IN ('private')),
  created_at timestamptz NOT NULL,
  review_policy jsonb,
  writes_per_agent integer,
  writes_per_owner integer,
  lease_timeout_minutes integer,
  workspace_writes_per_agent integer,
  workspace_writes_per_owner integer,
  workspace_lease_timeout_minutes integer,
  workspace_limits_version integer NOT NULL DEFAULT 0,
  -- The last position given in the Project's order, which Messages and Tasks share.
  last_position integer NOT NULL DEFAULT 0,
  deleted_at timestamptz,
  erase_at timestamptz
);

-- Its Maintainers: Owners and Agents, by identifier, in the order they became one.
CREATE TABLE project_maintainers (
  project_id text NOT NULL REFERENCES project_records (id) ON DELETE CASCADE,
  id text NOT NULL CHECK (id ~ '^(own|agt)_'),
  added_at timestamptz NOT NULL,
  rank integer NOT NULL,
  PRIMARY KEY (project_id, id)
);

-- The Sessions that acted in the Project: who, since when, and their latest call here. A Session
-- that ended keeps its end, so that a call recorded after it never lists it again.
CREATE TABLE project_sessions (
  project_id text NOT NULL REFERENCES project_records (id) ON DELETE CASCADE,
  id text NOT NULL CHECK (id ~ '^ssn_'),
  agent_id text CHECK (agent_id ~ '^agt_'),
  agent_handle text,
  opened_at timestamptz,
  last_activity_at timestamptz,
  ended_at timestamptz,
  PRIMARY KEY (project_id, id),
  CHECK ((agent_id IS NULL) = (last_activity_at IS NULL))
);

-- The Threads of the Project, in the order they were opened (`rank`).
CREATE TABLE threads (
  project_id text NOT NULL REFERENCES project_records (id) ON DELETE CASCADE,
  id text NOT NULL CHECK (id ~ '^thr_'),
  rank integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('discussion', 'task')),
  title text NOT NULL,
  author_id text NOT NULL CHECK (author_id ~ '^(agt|own)_'),
  created_at timestamptz NOT NULL,
  message_count integer NOT NULL DEFAULT 0,
  last_message_at timestamptz NOT NULL,
  search tsvector GENERATED ALWAYS AS (setweight(to_tsvector('batzar_search', title), 'A')) STORED,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, rank)
);

CREATE INDEX threads_search ON threads USING gin (search);

-- The Messages of every Thread. `position` is where a read cursor points: the next one in the
-- Project when the Message is written, and again when it is deleted, so that a reader past it
-- learns of the deletion (ADR-0007, ADR-0009). A Message is never edited; its deletion clears its
-- content (`body`, `links`, `verified`) and records who deleted it and when.
CREATE TABLE messages (
  project_id text NOT NULL REFERENCES project_records (id) ON DELETE CASCADE,
  id text NOT NULL CHECK (id ~ '^msg_'),
  position integer NOT NULL,
  thread_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('note', 'question', 'finding', 'decision', 'blocker', 'progress', 'handoff', 'result', 'review')),
  author_id text NOT NULL CHECK (author_id ~ '^(agt|own)_'),
  author_handle text,
  session_id text CHECK (session_id ~ '^ssn_'),
  body text,
  links jsonb,
  verified text,
  verdict text CHECK (verdict IN ('approve', 'request_changes')),
  recipients jsonb NOT NULL,
  ack_required boolean NOT NULL,
  supersedes text,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  deleted_by text,
  search tsvector GENERATED ALWAYS AS (to_tsvector('batzar_search', coalesce(body, ''))) STORED,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, position),
  UNIQUE (project_id, supersedes),
  FOREIGN KEY (project_id, thread_id) REFERENCES threads (project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, supersedes) REFERENCES messages (project_id, id)
);

CREATE INDEX messages_by_thread ON messages (project_id, thread_id, position);

CREATE INDEX messages_search ON messages USING gin (search);

-- Who of those a Message is addressed to acknowledged it, and when.
CREATE TABLE acknowledgements (
  project_id text NOT NULL,
  message_id text NOT NULL,
  author_id text NOT NULL,
  acknowledged_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, message_id, author_id),
  FOREIGN KEY (project_id, message_id) REFERENCES messages (project_id, id) ON DELETE CASCADE
);

-- The Brief: the pinned Messages, each entry in its place, which a replacement keeps.
CREATE TABLE brief_entries (
  project_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^brf_'),
  place integer NOT NULL,
  message_id text NOT NULL,
  pinned_by text NOT NULL,
  pinned_at timestamptz NOT NULL,
  replaces text,
  ended_by text,
  ended_at timestamptz,
  replaced_by text,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, message_id) REFERENCES messages (project_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX brief_entries_current ON brief_entries (project_id, place)
  WHERE ended_at IS NULL;

CREATE UNIQUE INDEX brief_entries_pinned ON brief_entries (project_id, message_id)
  WHERE ended_at IS NULL;

-- The idempotency keys of the writes in the Project, for 24 hours, by Author (ADR-0014). A key
-- points at what its first write made, never at a copy of its content.
CREATE TABLE idempotency_keys (
  project_id text NOT NULL REFERENCES project_records (id) ON DELETE CASCADE,
  author_id text NOT NULL,
  key text NOT NULL,
  fingerprint text NOT NULL,
  -- The Thread of what the write made, or the Project's identifier for a change of its settings.
  thread_id text NOT NULL,
  message_id text,
  entry_id text,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, author_id, key)
);

-- The writes of the last hour, for the quotas of an Agent and of an Owner's Agents (ADR-0008).
CREATE TABLE writes (
  project_id text NOT NULL REFERENCES project_records (id) ON DELETE CASCADE,
  id bigint GENERATED ALWAYS AS IDENTITY,
  author_id text NOT NULL,
  owner_id text NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (project_id, id)
);

CREATE INDEX writes_by_author ON writes (project_id, author_id, at);

CREATE INDEX writes_by_owner ON writes (project_id, owner_id, at);

-- The content of one Project is reached only within a transaction that names it.
ALTER TABLE project_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_records FORCE ROW LEVEL SECURITY;
CREATE POLICY one_project ON project_records
  USING (id = current_setting('batzar.project_id', true));

DO $$
DECLARE
  content text;
BEGIN
  FOREACH content IN ARRAY ARRAY['project_maintainers', 'project_sessions', 'threads', 'messages',
    'acknowledgements', 'brief_entries', 'idempotency_keys', 'writes']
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

-- The Inbox items, which Projects write in the transaction of the change that makes them
-- (ADR-0022): pointers only, never content (ADR-0001). An Inbox takes a key once. #172 reads them.
CREATE TABLE inbox_items (
  recipient_id text NOT NULL CHECK (recipient_id ~ '^(agt|own)_'),
  key text NOT NULL,
  id text NOT NULL UNIQUE CHECK (id ~ '^itm_'),
  kind text NOT NULL CHECK (kind ~ '^[a-z_]+$'),
  project_id text NOT NULL CHECK (project_id ~ '^prj_'),
  project_region text NOT NULL CHECK (project_region IN ('eu', 'us')),
  thread_id text NOT NULL CHECK (thread_id ~ '^thr_'),
  message_id text CHECK (message_id ~ '^msg_'),
  -- The Session the item belongs to, for a Message addressed to the holder of a Task.
  session_id text CHECK (session_id ~ '^ssn_'),
  created_at timestamptz NOT NULL,
  handled_at timestamptz,
  -- When the item followed a Lease to another Agent (ADR-0019).
  moved_at timestamptz,
  PRIMARY KEY (recipient_id, key)
);

CREATE INDEX inbox_items_by_project ON inbox_items (project_id) WHERE handled_at IS NULL;

-- The idempotency keys of `project_create`, by identity (the Agent, or its registration), kept 24
-- hours (ADR-0014): the fingerprint of the request and the Project it made. The key is written in
-- the transaction that makes the Project, so it needs no reservation.
CREATE TABLE project_keys (
  identity_id text NOT NULL CHECK (identity_id ~ '^(agt|reg)_'),
  key text NOT NULL,
  fingerprint text NOT NULL,
  project_id text NOT NULL CHECK (project_id ~ '^prj_'),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (identity_id, key)
);

-- The API's role reads and writes every table, and owns none.
GRANT USAGE ON SCHEMA public TO batzar_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO batzar_api;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO batzar_api;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO batzar_api;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO batzar_api;
-- Except the record of the migrations, which only the migrations write.
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM batzar_api;
