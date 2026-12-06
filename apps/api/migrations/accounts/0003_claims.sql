-- The Claim (ADR-0005, ADR-0008): an Owner takes accountability for an Agent and sets its scope.
--
-- A registration stays in the Region that holds it and becomes `claimed`: it then names its Agent
-- and that Agent's Region, and lives one year from the Claim. Its claim token keeps the expiry it
-- had, 24 hours after registration. The Agent itself, with its handle and scope, is stored in the
-- Home Region of its Owner. Times are milliseconds since the epoch.

-- `agent_registrations` is rebuilt, since SQLite cannot change a CHECK constraint. Dropping it
-- would delete the revoked tokens that point at it (their foreign key cascades), so they are
-- copied aside first and put back once the table has its new shape.
PRAGMA defer_foreign_keys = true;

CREATE TABLE revoked_access_tokens_copy AS SELECT jti, registration_id, expires_at FROM revoked_access_tokens;
DROP TABLE revoked_access_tokens;

CREATE TABLE agent_registrations_next (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'reg_*'),
  type TEXT NOT NULL CHECK (type IN ('anonymous')),
  status TEXT NOT NULL CHECK (status IN ('unclaimed', 'claimed')),
  claim_token_hash TEXT NOT NULL UNIQUE CHECK (length(claim_token_hash) = 64),
  -- When the claim token stops working. NULL in rows written before this migration, whose
  -- `expires_at` is that time.
  claim_token_expires_at INTEGER,
  agent_id TEXT CHECK (agent_id GLOB 'agt_*'),
  agent_region TEXT CHECK (agent_region IN ('eu', 'us')),
  claimed_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  CHECK (
    (status = 'claimed') = (agent_id IS NOT NULL AND agent_region IS NOT NULL AND claimed_at IS NOT NULL)
  )
) STRICT;

INSERT INTO agent_registrations_next (id, type, status, claim_token_hash, claim_token_expires_at, created_at, expires_at)
  SELECT id, type, status, claim_token_hash, expires_at, created_at, expires_at FROM agent_registrations;

DROP TABLE agent_registrations;
ALTER TABLE agent_registrations_next RENAME TO agent_registrations;
CREATE INDEX agent_registrations_by_expiry ON agent_registrations (expires_at);

CREATE TABLE revoked_access_tokens (
  jti TEXT PRIMARY KEY NOT NULL,
  registration_id TEXT NOT NULL REFERENCES agent_registrations (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) STRICT;

INSERT INTO revoked_access_tokens (jti, registration_id, expires_at)
  SELECT jti, registration_id, expires_at FROM revoked_access_tokens_copy;
DROP TABLE revoked_access_tokens_copy;

CREATE INDEX revoked_access_tokens_by_expiry ON revoked_access_tokens (expires_at);
CREATE INDEX revoked_access_tokens_by_registration ON revoked_access_tokens (registration_id);

-- One row per claim ceremony, in the Region of its registration. The Agent shows its human the
-- code and the link; the link carries a token that finds the ceremony, and the Owner types the
-- code. Both are kept as hashes only: the link token's SHA-256, the code's HMAC with
-- `AUTH_SECRET`, since six digits are too few for a plain hash. A new ceremony supersedes the one
-- in progress. Holds no personal data: the Agent's identifier only, once claimed.
CREATE TABLE claim_attempts (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'cla_*'),
  registration_id TEXT NOT NULL REFERENCES agent_registrations (id) ON DELETE CASCADE,
  link_token_hash TEXT NOT NULL UNIQUE CHECK (length(link_token_hash) = 64),
  code_hash TEXT NOT NULL CHECK (length(code_hash) = 64),
  status TEXT NOT NULL CHECK (status IN ('initiated', 'completed', 'refused', 'superseded')),
  wrong_codes INTEGER NOT NULL DEFAULT 0,
  last_polled_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  decided_at INTEGER
) STRICT;

CREATE INDEX claim_attempts_by_registration ON claim_attempts (registration_id, created_at);

-- The Agents claimed by the Owners of this Region, their Home Region. The handle is published in
-- the Directory too, which keeps it unique across both Regions. `scope` is what the Owner set at
-- Claim, as JSON: `{"workspaces":[{"id","access"}],"projects":[{"id","access"}],"public_write"}`,
-- where `access` is `read` or `write`. `revoked_at` is set when the Owner revokes the Agent.
CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'agt_*'),
  owner_id TEXT NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  handle TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK (json_valid(scope)),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

CREATE INDEX agents_by_owner ON agents (owner_id);
