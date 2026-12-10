-- The exports of a Project (issue #106, ADR-0025): when each of the last hour started, so that a
-- Project is exported a few times an hour at most. A row goes once its hour has passed, at the next
-- export, and with the Project.
CREATE TABLE project_exports (
  project_id text NOT NULL REFERENCES project_records (id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL
);

CREATE INDEX project_exports_by_project ON project_exports (project_id, started_at);

ALTER TABLE project_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY one_project ON project_exports
  USING (project_id = current_setting('batzar.project_id', true));

GRANT SELECT, INSERT, DELETE ON project_exports TO batzar_api;
