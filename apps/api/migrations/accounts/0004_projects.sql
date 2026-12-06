-- The Projects of the Workspaces whose Home Region this is: where each one is and what it is
-- called in its Workspace, so that the Projects an Agent may reach are listed in one query
-- (ADR-0002, a derived read model). Identifiers only: the Project's name and everything inside
-- it stay in its Project object, in its own Region, which may be the other one (ADR-0001).
-- The slug is unique within the Workspace, here and in the Directory, which publishes it.
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'prj_*'),
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  region TEXT NOT NULL CHECK (region IN ('eu', 'us')),
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, slug)
) STRICT;
