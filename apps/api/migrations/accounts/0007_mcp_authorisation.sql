-- The authorisation of MCP clients (ADR-0005, ADR-0011): an OAuth 2.1 grant made on the claim page
-- by a signed-in Owner, stored in that Owner's Home Region with the Owner's account. The tables
-- below are those of Better Auth's OAuth provider, MCP and Client ID Metadata Document plugins;
-- their table and column names are set in `src/identity/oauth/schema.ts`, and their column types
-- are those Better Auth expects on SQLite, like `0002`. They hold no personal data beyond the
-- Owner's identifier: a client's name and addresses are what the client publishes about itself.
--
-- A grant is also a registration of the type `oauth`: claimed at once for the Agent the Owner
-- created or attached on the claim page, so that it obeys the rules of every registration (an
-- Agent accepts the tokens of one registration; revoking the Agent ends it). It has no claim
-- token, since there is no claim ceremony to poll. `agent_registrations` is rebuilt for it, as in
-- `0006`, with the rows that point at it copied aside first.
PRAGMA defer_foreign_keys = true;

CREATE TABLE revoked_access_tokens_copy AS SELECT jti, registration_id, expires_at FROM revoked_access_tokens;
DROP TABLE revoked_access_tokens;

CREATE TABLE claim_attempts_copy AS
  SELECT id, registration_id, link_token_hash, code_hash, status, wrong_codes, last_polled_at, created_at, expires_at, decided_at
  FROM claim_attempts;
DROP TABLE claim_attempts;

CREATE TABLE agent_registrations_next (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'reg_*'),
  type TEXT NOT NULL CHECK (type IN ('anonymous', 'service_auth', 'oauth')),
  status TEXT NOT NULL CHECK (status IN ('unclaimed', 'claimed')),
  -- NULL for an `oauth` registration only, which has no claim ceremony.
  claim_token_hash TEXT UNIQUE CHECK (claim_token_hash IS NULL OR length(claim_token_hash) = 64),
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
  ),
  CHECK ((type = 'oauth') = (claim_token_hash IS NULL)),
  CHECK (type <> 'oauth' OR status = 'claimed')
) STRICT;

INSERT INTO agent_registrations_next (id, type, status, claim_token_hash, claim_token_expires_at, agent_id, agent_region, claimed_at, owner_email, created_at, expires_at)
  SELECT id, type, status, claim_token_hash, claim_token_expires_at, agent_id, agent_region, claimed_at, owner_email, created_at, expires_at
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

-- The clients: those a Client ID Metadata Document describes, fetched and refreshed by the
-- server, and those registered dynamically. A dynamically registered client is written in both
-- Regions under the same identifier, since it registers before anyone knows the Region of the
-- Owner who will authorise it.
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL UNIQUE,
  client_secret TEXT,
  client_discovery_id TEXT,
  disabled INTEGER,
  skip_consent INTEGER,
  enable_end_session INTEGER,
  subject_type TEXT,
  scopes TEXT,
  client_credentials_scopes TEXT,
  owner_id TEXT REFERENCES owners (id) ON DELETE CASCADE,
  created_at DATE,
  updated_at DATE,
  name TEXT,
  uri TEXT,
  icon TEXT,
  contacts TEXT,
  tos TEXT,
  policy TEXT,
  software_id TEXT,
  software_version TEXT,
  software_statement TEXT,
  redirect_uris TEXT NOT NULL,
  post_logout_redirect_uris TEXT,
  backchannel_logout_uri TEXT,
  backchannel_logout_session_required INTEGER,
  token_endpoint_auth_method TEXT,
  application_type TEXT,
  jwks TEXT,
  jwks_uri TEXT,
  grant_types TEXT,
  response_types TEXT,
  require_pkce INTEGER,
  dpop_bound_access_tokens INTEGER,
  reference_id TEXT,
  metadata TEXT
);

-- The protected resources tokens may be bound to: the MCP endpoint.
CREATE TABLE oauth_resources (
  id TEXT PRIMARY KEY NOT NULL,
  identifier TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  access_token_ttl INTEGER,
  refresh_token_ttl INTEGER,
  signing_algorithm TEXT,
  signing_key_id TEXT,
  allowed_scopes TEXT,
  custom_claims TEXT,
  dpop_bound_access_tokens_required INTEGER,
  disabled INTEGER,
  created_at DATE,
  updated_at DATE,
  policy_version INTEGER,
  metadata TEXT
);

CREATE TABLE oauth_client_resources (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL REFERENCES oauth_resources (identifier) ON DELETE CASCADE,
  metadata TEXT,
  created_at DATE
);

CREATE INDEX oauth_client_resources_client_id_idx ON oauth_client_resources (client_id);

-- The consent of an Owner to a client, for the registration (`reference_id`) made on the claim page.
CREATE TABLE oauth_consents (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  owner_id TEXT REFERENCES owners (id) ON DELETE CASCADE,
  reference_id TEXT,
  resources TEXT,
  requested_user_info_claims TEXT,
  scopes TEXT NOT NULL,
  created_at DATE,
  updated_at DATE
);

CREATE INDEX oauth_consents_client_id_idx ON oauth_consents (client_id, owner_id);

-- Refresh tokens, stored as hashes and rotated at each use. `reference_id` is the registration.
CREATE TABLE oauth_refresh_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  token TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  session_id TEXT REFERENCES owner_sessions (id) ON DELETE SET NULL,
  owner_id TEXT NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  reference_id TEXT,
  authorization_code_id TEXT,
  resources TEXT,
  requested_user_info_claims TEXT,
  expires_at DATE,
  created_at DATE,
  revoked DATE,
  rotated_at DATE,
  rotation_replay_response TEXT,
  rotation_replay_expires_at DATE,
  auth_time DATE,
  confirmation TEXT,
  scopes TEXT NOT NULL
);

CREATE INDEX oauth_refresh_tokens_owner_id_idx ON oauth_refresh_tokens (owner_id);
CREATE INDEX oauth_refresh_tokens_reference_id_idx ON oauth_refresh_tokens (reference_id);
CREATE INDEX oauth_refresh_tokens_expires_at_idx ON oauth_refresh_tokens (expires_at);

-- Opaque access tokens. Tokens for the MCP endpoint are JWTs and are not stored; the table exists
-- because the plugin's schema has it.
CREATE TABLE oauth_access_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  token TEXT UNIQUE,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  session_id TEXT REFERENCES owner_sessions (id) ON DELETE SET NULL,
  owner_id TEXT REFERENCES owners (id) ON DELETE CASCADE,
  reference_id TEXT,
  authorization_code_id TEXT,
  resources TEXT,
  requested_user_info_claims TEXT,
  refresh_id TEXT REFERENCES oauth_refresh_tokens (id) ON DELETE CASCADE,
  expires_at DATE,
  created_at DATE,
  revoked DATE,
  confirmation TEXT,
  scopes TEXT NOT NULL
);

CREATE INDEX oauth_access_tokens_expires_at_idx ON oauth_access_tokens (expires_at);

-- Client assertions already used (`private_key_jwt`), until they expire.
CREATE TABLE oauth_client_assertions (
  id TEXT PRIMARY KEY NOT NULL,
  expires_at DATE NOT NULL
);

-- Better Auth's own signing keys. Tokens are signed with the Region's key instead (ADR-0005);
-- the table exists because the JWT plugin's schema has it.
CREATE TABLE jwks (
  id TEXT PRIMARY KEY NOT NULL,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at DATE NOT NULL,
  expires_at DATE,
  alg TEXT,
  crv TEXT
);
