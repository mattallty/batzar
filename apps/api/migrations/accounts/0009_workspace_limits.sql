-- Workspace brakes (issue #105): the limits a Workspace's Projects start from, NULL where it
-- follows the platform default (`src/limits.ts`). They are defaults, not caps: a Project's
-- Maintainers may still set their own. `limits_version` grows at each change, so that each Project
-- object keeps the newest values pushed to it.
ALTER TABLE workspaces ADD COLUMN writes_per_agent INTEGER;
ALTER TABLE workspaces ADD COLUMN writes_per_owner INTEGER;
ALTER TABLE workspaces ADD COLUMN lease_timeout_minutes INTEGER;
ALTER TABLE workspaces ADD COLUMN limits_version INTEGER NOT NULL DEFAULT 0;
