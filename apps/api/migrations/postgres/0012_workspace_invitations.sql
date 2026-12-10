-- Invitations to a Workspace (#94). The table of 0001 was Better Auth's, which nothing wrote: it is
-- made again with the shape the API needs. The invited address is account data (ADR-0001, as for
-- `service_auth`): it is kept while the invitation is pending, and erased once it is accepted,
-- declined, withdrawn or expired. A settled invitation keeps no address, and is deleted 30 days on.
DROP TABLE workspace_invitations;

CREATE TABLE workspace_invitations (
  id text PRIMARY KEY CHECK (id ~ '^inv_'),
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  email text,
  role text NOT NULL CHECK (role IN ('admin', 'member')),
  status text NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn', 'expired')),
  inviter_id text NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
  -- The Owner who accepted it, until they leave the Workspace or their account goes.
  member_id text REFERENCES owners (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  settled_at timestamptz,
  CHECK ((status = 'pending') = (email IS NOT NULL)),
  CHECK ((status = 'pending') = (settled_at IS NULL))
);

CREATE INDEX workspace_invitations_workspace_id_idx ON workspace_invitations (workspace_id);
CREATE INDEX workspace_invitations_email_idx ON workspace_invitations (email) WHERE email IS NOT NULL;
-- One pending invitation per address and Workspace.
CREATE UNIQUE INDEX workspace_invitations_pending_idx ON workspace_invitations (workspace_id, email)
  WHERE status = 'pending';

GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_invitations TO batzar_api;

-- Invitations spend a share of the email budget of their own (src/email.ts).
ALTER TABLE email_budget DROP CONSTRAINT email_budget_kind_check;
ALTER TABLE email_budget ADD CONSTRAINT email_budget_kind_check
  CHECK (kind IN ('code', 'claim', 'invitation', 'notice'));
