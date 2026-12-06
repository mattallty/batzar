-- Owners, their sessions, passkeys and Workspaces, written by Better Auth (ADR-0006, ADR-0012)
-- in the Home Region of the Owner. The table and column names are set in
-- `src/owners/schema.ts`; the column types are those Better Auth expects on SQLite.

-- One row per Owner. The email address is stored here, in the Home Region, and nowhere else
-- (ADR-0001).
CREATE TABLE owners (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'own_*'),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  email_verified INTEGER NOT NULL,
  image TEXT,
  created_at DATE NOT NULL,
  updated_at DATE NOT NULL
);

-- Signed-in sessions on the website. The network address is not recorded.
CREATE TABLE owner_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  expires_at DATE NOT NULL,
  token TEXT NOT NULL UNIQUE,
  created_at DATE NOT NULL,
  updated_at DATE NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  owner_id TEXT NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  active_workspace_id TEXT
);

CREATE INDEX owner_sessions_owner_id_idx ON owner_sessions (owner_id);

-- Better Auth's link between an Owner and a way of signing in. Sign-in by emailed code and by
-- passkey creates none; the table exists because Better Auth's core expects it.
CREATE TABLE owner_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  access_token TEXT,
  refresh_token TEXT,
  id_token TEXT,
  access_token_expires_at DATE,
  refresh_token_expires_at DATE,
  scope TEXT,
  password TEXT,
  created_at DATE NOT NULL,
  updated_at DATE NOT NULL
);

CREATE INDEX owner_accounts_owner_id_idx ON owner_accounts (owner_id);

-- Short-lived values: emailed sign-in codes and passkey challenges, each until it is used or
-- expires.
CREATE TABLE verifications (
  id TEXT PRIMARY KEY NOT NULL,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at DATE NOT NULL,
  created_at DATE NOT NULL,
  updated_at DATE NOT NULL
);

CREATE INDEX verifications_identifier_idx ON verifications (identifier);

-- The passkeys of an Owner: the public key only. A credential exists once across both Regions'
-- tables, since its identifier is random. `last_used_at` is ours, not Better Auth's.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'pk_*'),
  name TEXT,
  public_key TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  counter INTEGER NOT NULL,
  device_type TEXT NOT NULL,
  backed_up INTEGER NOT NULL,
  transports TEXT,
  created_at DATE,
  aaguid TEXT,
  last_used_at INTEGER
);

CREATE INDEX passkeys_owner_id_idx ON passkeys (owner_id);

-- Workspaces and their Members. Every Owner has a personal Workspace from sign-up; its slug is
-- also published in the Directory, which keeps slugs unique across Regions. `personal_owner_id`
-- is ours, not Better Auth's: it names the Owner of a personal Workspace, and its uniqueness
-- keeps two sign-ins that overlap from making two.
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'ws_*'),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  logo TEXT,
  created_at DATE NOT NULL,
  metadata TEXT,
  personal_owner_id TEXT UNIQUE REFERENCES owners (id) ON DELETE CASCADE
);

CREATE TABLE workspace_members (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_at DATE NOT NULL
);

CREATE INDEX workspace_members_workspace_id_idx ON workspace_members (workspace_id);
CREATE INDEX workspace_members_owner_id_idx ON workspace_members (owner_id);

CREATE TABLE workspace_invitations (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT,
  status TEXT NOT NULL,
  expires_at DATE NOT NULL,
  created_at DATE NOT NULL,
  inviter_id TEXT NOT NULL REFERENCES owners (id) ON DELETE CASCADE
);

CREATE INDEX workspace_invitations_workspace_id_idx ON workspace_invitations (workspace_id);
CREATE INDEX workspace_invitations_email_idx ON workspace_invitations (email);

-- Counts over a fixed window from their first event: wrong codes per address, notices per
-- Owner (`src/owners/counters.ts`). One row per count, so that a single statement adds to it and
-- reads it back, whatever arrives at the same time. The purge deletes them once expired.
CREATE TABLE counters (
  identifier TEXT PRIMARY KEY NOT NULL,
  value INTEGER NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;

-- An address being signed up in this Region, for a minute. A sign-up writes its claim here, then
-- looks for an account or a claim in the other Region, so that two sign-ups of one address in
-- both Regions at once cannot both succeed (ADR-0012). The address stays in its Region.
CREATE TABLE sign_up_claims (
  email TEXT PRIMARY KEY NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
