-- Invitations to a Workspace (#94). The table of 0002 was Better Auth's, which nothing wrote: it is
-- made again with the shape the API needs. The invited address is account data (ADR-0001, as for
-- `service_auth`): it is kept while the invitation is pending, and erased once it is accepted,
-- declined, withdrawn or expired. A settled invitation keeps no address, and is deleted 30 days on.
-- Times are milliseconds since the epoch.
DROP TABLE workspace_invitations;

CREATE TABLE workspace_invitations (
  id TEXT PRIMARY KEY NOT NULL CHECK (id LIKE 'inv\_%' ESCAPE '\'),
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn', 'expired')),
  inviter_id TEXT NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  member_id TEXT REFERENCES owners (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  settled_at INTEGER,
  CHECK ((status = 'pending') = (email IS NOT NULL)),
  CHECK ((status = 'pending') = (settled_at IS NULL))
) STRICT;

CREATE INDEX workspace_invitations_workspace_id_idx ON workspace_invitations (workspace_id);
CREATE INDEX workspace_invitations_email_idx ON workspace_invitations (email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX workspace_invitations_pending_idx ON workspace_invitations (workspace_id, email)
  WHERE status = 'pending';
