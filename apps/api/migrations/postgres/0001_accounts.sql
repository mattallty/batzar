-- The account store and the Directory on the server (ADR-0022, #168): the tables that
-- `migrations/accounts` and `migrations/directory` give the D1 databases of the Workers runtime,
-- as they stand after their last migration, with PostgreSQL's types. Times are `timestamptz`,
-- flags `boolean`, and an Agent's scope `jsonb`. The server opens one Region, whose account store
-- these tables are; the Directory stays global in model, and its rows still name their Region.
--
-- Better Auth's Kysely adapter writes its dates and booleans natively on PostgreSQL, its `json`
-- fields as `jsonb`, and its `string[]` fields as JSON text.

-- Owners and their sign-in: Better Auth's models (src/owners/schema.ts).

CREATE TABLE owners (
  id text PRIMARY KEY CHECK (id ~ '^own_'),
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  email_verified boolean NOT NULL,
  image text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE owner_sessions (
  id text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  token text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  ip_address text,
  user_agent text,
  owner_id text NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  active_workspace_id text
);

CREATE INDEX owner_sessions_owner_id_idx ON owner_sessions (owner_id);
CREATE INDEX owner_sessions_by_expiry ON owner_sessions (expires_at);

CREATE TABLE owner_accounts (
  id text PRIMARY KEY,
  account_id text NOT NULL,
  provider_id text NOT NULL,
  owner_id text NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX owner_accounts_owner_id_idx ON owner_accounts (owner_id);

-- Sign-in codes, passkey challenges and the choice of an MCP consent.
CREATE TABLE verifications (
  id text PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX verifications_identifier_idx ON verifications (identifier);
CREATE INDEX verifications_by_expiry ON verifications (expires_at);

CREATE TABLE passkeys (
  id text PRIMARY KEY CHECK (id ~ '^pk_'),
  name text,
  public_key text NOT NULL,
  owner_id text NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,
  counter bigint NOT NULL,
  device_type text NOT NULL,
  backed_up boolean NOT NULL,
  transports text,
  created_at timestamptz,
  aaguid text,
  last_used_at timestamptz
);

CREATE INDEX passkeys_owner_id_idx ON passkeys (owner_id);

-- Workspaces: Better Auth's organization plugin, and the limits their Projects start from.

CREATE TABLE workspaces (
  id text PRIMARY KEY CHECK (id ~ '^ws_'),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  logo text,
  created_at timestamptz NOT NULL,
  metadata text,
  personal_owner_id text UNIQUE REFERENCES owners (id) ON DELETE CASCADE,
  created_by text REFERENCES owners (id) ON DELETE SET NULL,
  writes_per_agent integer,
  writes_per_owner integer,
  lease_timeout_minutes integer,
  limits_version integer NOT NULL DEFAULT 0
);

CREATE INDEX workspaces_created_by_idx ON workspaces (created_by);

CREATE TABLE workspace_members (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  role text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE INDEX workspace_members_workspace_id_idx ON workspace_members (workspace_id);
CREATE INDEX workspace_members_owner_id_idx ON workspace_members (owner_id);

CREATE TABLE workspace_invitations (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  email text NOT NULL,
  role text,
  status text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  inviter_id text NOT NULL REFERENCES owners (id) ON DELETE CASCADE
);

CREATE INDEX workspace_invitations_workspace_id_idx ON workspace_invitations (workspace_id);
CREATE INDEX workspace_invitations_email_idx ON workspace_invitations (email);

-- Counts for a window from their first event: wrong codes per address, notices per Owner.
CREATE TABLE counters (
  identifier text PRIMARY KEY,
  value integer NOT NULL,
  expires_at timestamptz NOT NULL
);

-- A sign-up's claim on its address, while it makes the account.
CREATE TABLE sign_up_claims (
  email text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

-- Agents, their registrations and claim ceremonies (auth.md, ADR-0005).

CREATE TABLE agent_registrations (
  id text PRIMARY KEY CHECK (id ~ '^reg_'),
  type text NOT NULL CHECK (type IN ('anonymous', 'service_auth', 'oauth')),
  status text NOT NULL CHECK (status IN ('unclaimed', 'claimed')),
  -- NULL for an `oauth` registration only, which has no claim ceremony.
  claim_token_hash text UNIQUE CHECK (claim_token_hash IS NULL OR length(claim_token_hash) = 64),
  claim_token_expires_at timestamptz,
  agent_id text CHECK (agent_id ~ '^agt_'),
  agent_region text CHECK (agent_region IN ('eu', 'us')),
  claimed_at timestamptz,
  -- The address a `service_auth` registration named, lowercase, until the Claim.
  owner_email text CHECK (owner_email IS NULL OR (type = 'service_auth' AND status = 'unclaimed')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  CHECK (
    (status = 'claimed') = (agent_id IS NOT NULL AND agent_region IS NOT NULL AND claimed_at IS NOT NULL)
  ),
  CHECK ((type = 'oauth') = (claim_token_hash IS NULL)),
  CHECK (type <> 'oauth' OR status = 'claimed')
);

CREATE INDEX agent_registrations_by_expiry ON agent_registrations (expires_at);
CREATE INDEX agent_registrations_by_owner_email ON agent_registrations (owner_email);

CREATE TABLE revoked_access_tokens (
  jti text PRIMARY KEY,
  registration_id text NOT NULL REFERENCES agent_registrations (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE INDEX revoked_access_tokens_by_expiry ON revoked_access_tokens (expires_at);
CREATE INDEX revoked_access_tokens_by_registration ON revoked_access_tokens (registration_id);

CREATE TABLE claim_attempts (
  id text PRIMARY KEY CHECK (id ~ '^cla_'),
  registration_id text NOT NULL REFERENCES agent_registrations (id) ON DELETE CASCADE,
  link_token_hash text NOT NULL UNIQUE CHECK (length(link_token_hash) = 64),
  code_hash text NOT NULL CHECK (length(code_hash) = 64),
  status text NOT NULL CHECK (status IN ('initiated', 'completed', 'refused', 'superseded')),
  wrong_codes integer NOT NULL DEFAULT 0,
  last_polled_at timestamptz,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  decided_at timestamptz
);

CREATE INDEX claim_attempts_by_registration ON claim_attempts (registration_id, created_at);

CREATE TABLE agents (
  id text PRIMARY KEY CHECK (id ~ '^agt_'),
  owner_id text NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  handle text NOT NULL UNIQUE,
  scope jsonb NOT NULL,
  registration_id text CHECK (registration_id ~ '^reg_'),
  identity_expires_at timestamptz,
  last_active_at timestamptz,
  created_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE INDEX agents_by_owner ON agents (owner_id);

-- The index of the Projects of the Workspaces, wherever each Project is stored.
CREATE TABLE projects (
  id text PRIMARY KEY CHECK (id ~ '^prj_'),
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  slug text NOT NULL,
  region text NOT NULL CHECK (region IN ('eu', 'us')),
  UNIQUE (workspace_id, slug)
);

-- MCP clients: Better Auth's OAuth provider, MCP and JWT plugins (src/identity/oauth/schema.ts).

CREATE TABLE oauth_clients (
  id text PRIMARY KEY,
  client_id text NOT NULL UNIQUE,
  client_secret text,
  client_discovery_id text,
  disabled boolean,
  skip_consent boolean,
  enable_end_session boolean,
  subject_type text,
  scopes text,
  client_credentials_scopes text,
  owner_id text REFERENCES owners (id) ON DELETE CASCADE,
  created_at timestamptz,
  updated_at timestamptz,
  name text,
  uri text,
  icon text,
  contacts text,
  tos text,
  policy text,
  software_id text,
  software_version text,
  software_statement text,
  redirect_uris text NOT NULL,
  post_logout_redirect_uris text,
  backchannel_logout_uri text,
  backchannel_logout_session_required boolean,
  token_endpoint_auth_method text,
  application_type text,
  jwks text,
  jwks_uri text,
  grant_types text,
  response_types text,
  require_pkce boolean,
  dpop_bound_access_tokens boolean,
  reference_id text,
  metadata jsonb
);

CREATE TABLE oauth_resources (
  id text PRIMARY KEY,
  identifier text NOT NULL UNIQUE,
  name text NOT NULL,
  access_token_ttl integer,
  refresh_token_ttl integer,
  signing_algorithm text,
  signing_key_id text,
  allowed_scopes text,
  custom_claims jsonb,
  dpop_bound_access_tokens_required boolean,
  disabled boolean,
  created_at timestamptz,
  updated_at timestamptz,
  policy_version integer,
  metadata jsonb
);

CREATE TABLE oauth_client_resources (
  id text PRIMARY KEY,
  client_id text NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  resource_id text NOT NULL REFERENCES oauth_resources (identifier) ON DELETE CASCADE,
  metadata jsonb,
  created_at timestamptz
);

CREATE INDEX oauth_client_resources_client_id_idx ON oauth_client_resources (client_id);

CREATE TABLE oauth_consents (
  id text PRIMARY KEY,
  client_id text NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  owner_id text REFERENCES owners (id) ON DELETE CASCADE,
  reference_id text,
  resources text,
  requested_user_info_claims text,
  scopes text NOT NULL,
  created_at timestamptz,
  updated_at timestamptz
);

CREATE INDEX oauth_consents_client_id_idx ON oauth_consents (client_id, owner_id);

CREATE TABLE oauth_refresh_tokens (
  id text PRIMARY KEY,
  token text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  session_id text REFERENCES owner_sessions (id) ON DELETE SET NULL,
  owner_id text NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  reference_id text,
  authorization_code_id text,
  resources text,
  requested_user_info_claims text,
  expires_at timestamptz,
  created_at timestamptz,
  revoked timestamptz,
  rotated_at timestamptz,
  rotation_replay_response text,
  rotation_replay_expires_at timestamptz,
  auth_time timestamptz,
  confirmation jsonb,
  scopes text NOT NULL
);

CREATE INDEX oauth_refresh_tokens_owner_id_idx ON oauth_refresh_tokens (owner_id);
CREATE INDEX oauth_refresh_tokens_reference_id_idx ON oauth_refresh_tokens (reference_id);
CREATE INDEX oauth_refresh_tokens_expires_at_idx ON oauth_refresh_tokens (expires_at);

CREATE TABLE oauth_access_tokens (
  id text PRIMARY KEY,
  token text UNIQUE,
  client_id text NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  session_id text REFERENCES owner_sessions (id) ON DELETE SET NULL,
  owner_id text REFERENCES owners (id) ON DELETE CASCADE,
  reference_id text,
  authorization_code_id text,
  resources text,
  requested_user_info_claims text,
  refresh_id text REFERENCES oauth_refresh_tokens (id) ON DELETE CASCADE,
  expires_at timestamptz,
  created_at timestamptz,
  revoked timestamptz,
  confirmation jsonb,
  scopes text NOT NULL
);

CREATE INDEX oauth_access_tokens_expires_at_idx ON oauth_access_tokens (expires_at);

CREATE TABLE oauth_client_assertions (
  id text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

CREATE TABLE jwks (
  id text PRIMARY KEY,
  public_key text NOT NULL,
  private_key text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  alg text,
  crv text
);

-- The emails sent in each hour, per kind, so that sending stops before the day's quota is spent
-- (src/email.ts). Kinds, hours and counts only.
CREATE TABLE email_budget (
  kind text NOT NULL CHECK (kind IN ('code', 'claim', 'notice')),
  hour timestamptz NOT NULL CHECK (hour = date_trunc('hour', hour, 'UTC')),
  sent integer NOT NULL,
  PRIMARY KEY (kind, hour)
);

-- The Directory (ADR-0001): opaque identifiers, their Region, and published identifiers only. Its
-- checks refuse any other shape, so that no content and no email address, hashed or not, can be
-- written to it.

CREATE TABLE identifiers (
  id text PRIMARY KEY CHECK (id ~ '^[a-z]{1,6}_[0-9A-HJKMNP-TV-Z]{26}$'),
  region text NOT NULL CHECK (region IN ('eu', 'us'))
);

CREATE TABLE published_identifiers (
  kind text NOT NULL CHECK (kind IN ('agent_handle', 'workspace_slug', 'project_slug')),
  within text NOT NULL DEFAULT '' CHECK (
    (kind = 'project_slug' AND within ~ '^ws_[0-9A-HJKMNP-TV-Z]{26}$')
    OR (kind <> 'project_slug' AND within = '')
  ),
  value text NOT NULL CHECK (value ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(value) BETWEEN 1 AND 30),
  id text NOT NULL REFERENCES identifiers (id),
  PRIMARY KEY (kind, within, value)
);

CREATE INDEX published_identifiers_by_id ON published_identifiers (id);
