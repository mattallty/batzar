-- The Region columns and the sign-up claims across Regions leave the schema (ADR-0029). No
-- release of the API writes or reads them since 0.6.0 (#259), whose rolling reload
-- 0019_one_region.sql made possible, and 0.6.1 is deployed: its processes, which keep serving
-- while this one reloads, find nothing missing. Dropping a column drops the checks on it.

-- Each drop holds its table exclusively until the transaction commits: wait 5 seconds at most for
-- a table, so that a long transaction of the running processes fails the deploy instead of
-- stalling the API behind the tables already locked.
SET LOCAL lock_timeout = '5s';

ALTER TABLE agent_registrations DROP COLUMN agent_region;
ALTER TABLE projects DROP COLUMN region;
ALTER TABLE identifiers DROP COLUMN region;
ALTER TABLE session_projects DROP COLUMN project_region;
ALTER TABLE project_records DROP COLUMN region;
ALTER TABLE inbox_items DROP COLUMN project_region;

DROP TABLE sign_up_claims;
