-- The Sessions of the Agents on the server (ADR-0022, #169): the rows that replace the Agent object
-- of ADR-0013. A Session belongs to its holder: the Agent once claimed, or else its registration,
-- so that a Claim starts the Agent's Sessions afresh. No foreign key reaches the account store: a
-- holder is a row of one of two tables, which the account store purges on its own.

-- The Sessions of each holder. An ended one keeps its row, with why it ended.
CREATE TABLE sessions (
  id text PRIMARY KEY CHECK (id ~ '^ssn_'),
  holder_id text NOT NULL CHECK (holder_id ~ '^(agt|reg)_'),
  opened_at timestamptz NOT NULL,
  -- Recorded at most once a minute, which the 30 minutes of silence allow.
  last_activity_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('ended', 'expired')),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);

CREATE INDEX sessions_by_holder ON sessions (holder_id);

-- The Projects each Session acted in, by identifier and Region: no content (ADR-0001).
CREATE TABLE session_projects (
  session_id text NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  project_id text NOT NULL CHECK (project_id ~ '^prj_'),
  project_region text NOT NULL CHECK (project_region IN ('eu', 'us')),
  PRIMARY KEY (session_id, project_id)
);

-- The idempotency keys of opening and ending a Session, by holder, kept 24 hours (ADR-0014): the
-- fingerprint of the request and the Session the write opened or ended.
CREATE TABLE session_keys (
  holder_id text NOT NULL,
  key text NOT NULL,
  fingerprint text NOT NULL,
  session_id text NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (holder_id, key)
);
