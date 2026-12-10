-- The Region columns and the sign-up claims across Regions leave the schema (ADR-0029). Since
-- 0019_one_region.sql gave them a default, no release of the API writes or reads them: 0.6.0 is
-- the first without the Region, and 0.6.1 is deployed, so a rolling reload from it finds nothing
-- missing. Dropping a column drops the checks on it.

ALTER TABLE agent_registrations DROP COLUMN agent_region;
ALTER TABLE projects DROP COLUMN region;
ALTER TABLE identifiers DROP COLUMN region;
ALTER TABLE session_projects DROP COLUMN project_region;
ALTER TABLE project_records DROP COLUMN region;
ALTER TABLE inbox_items DROP COLUMN project_region;

DROP TABLE sign_up_claims;
