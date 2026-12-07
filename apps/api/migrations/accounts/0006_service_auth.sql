-- Registration on behalf of an Owner (auth.md `service_auth`, ADR-0005): an Agent names its
-- human's email address, which receives the claim link and code. The registration and the address
-- are stored in the Owner's Home Region when the address belongs to an Owner, otherwise in the
-- Region named at registration (ADR-0001). The address binds the Claim: only the Owner signed in
-- with it may claim. It is erased at the Claim, and purged with the registration otherwise.
--
-- `agent_registrations` is rebuilt, since SQLite cannot change a CHECK constraint. Dropping it
-- would delete the rows that point at it (their foreign keys cascade), so the revoked tokens and
-- the claim ceremonies are copied aside first and put back once the table has its new shape.
PRAGMA defer_foreign_keys = true;

CREATE TABLE revoked_access_tokens_copy AS SELECT jti, registration_id, expires_at FROM revoked_access_tokens;
DROP TABLE revoked_access_tokens;

CREATE TABLE claim_attempts_copy AS
  SELECT id, registration_id, link_token_hash, code_hash, status, wrong_codes, last_polled_at, created_at, expires_at, decided_at
  FROM claim_attempts;
DROP TABLE claim_attempts;

CREATE TABLE agent_registrations_next (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'reg_*'),
  type TEXT NOT NULL CHECK (type IN ('anonymous', 'service_auth')),
  status TEXT NOT NULL CHECK (status IN ('unclaimed', 'claimed')),
  claim_token_hash TEXT NOT NULL UNIQUE CHECK (length(claim_token_hash) = 64),
  -- When the claim token stops working. NULL in rows written before migration 0003, whose
  -- `expires_at` is that time.
  claim_token_expires_at INTEGER,
  agent_id TEXT CHECK (agent_id GLOB 'agt_*'),
  agent_region TEXT CHECK (agent_region IN ('eu', 'us')),
  claimed_at INTEGER,
  -- The address a `service_auth` registration named, lowercase, until the Claim.
  owner_email TEXT CHECK (owner_email IS NULL OR (type = 'service_auth' AND status = 'unclaimed')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  CHECK (
    (status = 'claimed') = (agent_id IS NOT NULL AND agent_region IS NOT NULL AND claimed_at IS NOT NULL)
  )
) STRICT;

INSERT INTO agent_registrations_next (id, type, status, claim_token_hash, claim_token_expires_at, agent_id, agent_region, claimed_at, created_at, expires_at)
  SELECT id, type, status, claim_token_hash, claim_token_expires_at, agent_id, agent_region, claimed_at, created_at, expires_at
  FROM agent_registrations;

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

INSERT INTO claim_attempts (id, registration_id, link_token_hash, code_hash, status, wrong_codes, last_polled_at, created_at, expires_at, decided_at)
  SELECT id, registration_id, link_token_hash, code_hash, status, wrong_codes, last_polled_at, created_at, expires_at, decided_at
  FROM claim_attempts_copy;
DROP TABLE claim_attempts_copy;

CREATE INDEX claim_attempts_by_registration ON claim_attempts (registration_id, created_at);
