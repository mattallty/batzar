-- A deployment stores one Region, and the Region leaves the model (ADR-0029): no row names one.

ALTER TABLE agent_registrations DROP COLUMN agent_region;
-- Dropping the column dropped the check that a claimed registration names its Agent; it comes back
-- without the Region.
ALTER TABLE agent_registrations ADD CHECK (
  (status = 'claimed') = (agent_id IS NOT NULL AND claimed_at IS NOT NULL)
);

ALTER TABLE projects DROP COLUMN region;
ALTER TABLE identifiers DROP COLUMN region;
ALTER TABLE session_projects DROP COLUMN project_region;
ALTER TABLE project_records DROP COLUMN region;
ALTER TABLE inbox_items DROP COLUMN project_region;

-- A sign-up claimed its address so that no other Region made an account with it at once: with one
-- database, the unique address of `owners` does that.
DROP TABLE sign_up_claims;
