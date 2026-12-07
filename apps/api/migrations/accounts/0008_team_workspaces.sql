-- Team Workspaces (issue #93): an Owner creates Workspaces beside their personal one, up to a
-- ceiling (`src/limits.ts`). `created_by` is the Owner who created a team Workspace, which the
-- ceiling counts; NULL for a personal Workspace, which is not counted, and once its creator's
-- account is deleted.
ALTER TABLE workspaces ADD COLUMN created_by TEXT REFERENCES owners (id) ON DELETE SET NULL;

CREATE INDEX workspaces_created_by_idx ON workspaces (created_by);
