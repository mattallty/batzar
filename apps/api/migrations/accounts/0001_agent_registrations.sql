-- Agent registrations through auth.md (ADR-0005), stored in the Region the Agent named or
-- in the one nearest its request. An unclaimed registration holds no personal data: no
-- email address, no network address, no name. Times are milliseconds since the epoch.

-- One row per registration at `/agent/identity`. The claim token is kept as its SHA-256
-- hash only; the plaintext leaves the server once, in the registration response. A row is
-- purged once it expires, with the revoked tokens that point at it.
CREATE TABLE agent_registrations (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'reg_*'),
  type TEXT NOT NULL CHECK (type IN ('anonymous')),
  status TEXT NOT NULL CHECK (status IN ('unclaimed')),
  claim_token_hash TEXT NOT NULL UNIQUE CHECK (length(claim_token_hash) = 64),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
) STRICT;

CREATE INDEX agent_registrations_by_expiry ON agent_registrations (expires_at);

-- Access tokens revoked at `/oauth2/revoke` before their expiry, kept until they expire.
CREATE TABLE revoked_access_tokens (
  jti TEXT PRIMARY KEY NOT NULL,
  registration_id TEXT NOT NULL REFERENCES agent_registrations (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX revoked_access_tokens_by_expiry ON revoked_access_tokens (expires_at);
CREATE INDEX revoked_access_tokens_by_registration ON revoked_access_tokens (registration_id);
