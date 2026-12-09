-- A Project reads the limits of its Workspace from the Workspace's row, in the transaction that
-- reads the Project, so that a change of them reaches every Project of the Workspace in the
-- transaction that makes it (#170). The copy each Project kept goes.
ALTER TABLE project_records
  DROP COLUMN workspace_writes_per_agent,
  DROP COLUMN workspace_writes_per_owner,
  DROP COLUMN workspace_lease_timeout_minutes,
  DROP COLUMN workspace_limits_version;
