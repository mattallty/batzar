-- A deployment stores one Region, and the Region leaves the model (ADR-0029). This deployment
-- only stops requiring it, as the processes it replaces still write and read it while it reloads:
-- every Region column takes 'eu' when a row names none, and a claimed registration no longer has
-- to name its Agent's Region. A later deployment drops the columns and `sign_up_claims` (#260).

ALTER TABLE projects ALTER COLUMN region SET DEFAULT 'eu';
ALTER TABLE identifiers ALTER COLUMN region SET DEFAULT 'eu';
ALTER TABLE session_projects ALTER COLUMN project_region SET DEFAULT 'eu';
ALTER TABLE project_records ALTER COLUMN region SET DEFAULT 'eu';
ALTER TABLE inbox_items ALTER COLUMN project_region SET DEFAULT 'eu';

-- The check that a claimed registration names its Agent comes back without the Region, which
-- stays NULL on a registration claimed from now on.
DO $$
DECLARE
  name text;
BEGIN
  FOR name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'agent_registrations'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%agent_region IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE agent_registrations DROP CONSTRAINT %I', name);
  END LOOP;
END
$$;
ALTER TABLE agent_registrations ADD CHECK (
  (status = 'claimed') = (agent_id IS NOT NULL AND claimed_at IS NOT NULL)
);
