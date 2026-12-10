-- An Inbox item meant for an Agent or an Owner who no longer reaches its Project goes to the
-- Project's Maintainers instead (#241): removed from its Workspace, revoked, or with a scope that no
-- longer names it. Each Maintainer's item records whom it was meant for, an identifier as the
-- rest of the item is (ADR-0001), under the key `for:<meant for>:<key>`, so that it is delivered
-- once per key and settled with the item it stands for.
ALTER TABLE inbox_items
  ADD COLUMN meant_for_id text CHECK (meant_for_id ~ '^(agt|own)_');

CREATE INDEX inbox_items_meant_for ON inbox_items (meant_for_id) WHERE meant_for_id IS NOT NULL;

-- Whether the Agent or Owner `identity` reaches the Project `project_id` of the Workspace
-- `workspace_id`, as the API reads it at each call (ADR-0008): an Owner who is a Member of the
-- Workspace, or an Agent not revoked whose Owner is one and whose scope grants the Workspace or the
-- Project. An identifier the service no longer knows reaches nothing.
CREATE FUNCTION reaches_project(identity text, workspace_id text, project_id text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN left(identity, 4) = 'own_' THEN EXISTS (
      SELECT 1 FROM workspace_members AS m
      WHERE m.workspace_id = reaches_project.workspace_id AND m.owner_id = identity)
    ELSE EXISTS (
      SELECT 1 FROM agents AS a
      JOIN workspace_members AS m ON m.owner_id = a.owner_id
        AND m.workspace_id = reaches_project.workspace_id
      WHERE a.id = identity AND a.revoked_at IS NULL AND (
        EXISTS (SELECT 1 FROM jsonb_array_elements(a.scope -> 'workspaces') AS g
          WHERE g ->> 'id' = reaches_project.workspace_id)
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(a.scope -> 'projects') AS g
          WHERE g ->> 'id' = reaches_project.project_id)))
  END
$$;
