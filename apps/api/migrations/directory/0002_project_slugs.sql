-- A Project slug is unique within its Workspace, not across the service: two Workspaces may each
-- have a Project named `website`. Published identifiers gain `within`, the Workspace a Project
-- slug belongs to, and the empty string for Agent handles and Workspace slugs, which are unique
-- across the service. `within` is an opaque identifier, which the Directory holds anyway
-- (ADR-0001). SQLite cannot change a primary key, so the table is rebuilt; no Project exists yet,
-- so every row moves over with an empty `within`.

CREATE TABLE published_identifiers_next (
  kind TEXT NOT NULL CHECK (kind IN ('agent_handle', 'workspace_slug', 'project_slug')),
  within TEXT NOT NULL DEFAULT '' CHECK (
    (kind = 'project_slug' AND within GLOB 'ws_*' AND length(within) = 29)
    OR (kind <> 'project_slug' AND within = '')
  ),
  value TEXT NOT NULL CHECK (
    length(value) BETWEEN 1 AND 30
    AND value NOT GLOB '*[^a-z0-9-]*'
    AND value NOT GLOB '-*'
    AND value NOT GLOB '*-'
    AND value NOT GLOB '*--*'
  ),
  id TEXT NOT NULL REFERENCES identifiers (id),
  PRIMARY KEY (kind, within, value)
) STRICT;

INSERT INTO published_identifiers_next (kind, within, value, id)
SELECT kind, '', value, id FROM published_identifiers;

DROP TABLE published_identifiers;

ALTER TABLE published_identifiers_next RENAME TO published_identifiers;

CREATE INDEX published_identifiers_by_id ON published_identifiers (id);
