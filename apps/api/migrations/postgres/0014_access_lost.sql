-- A Lease ends when its Agent loses access to the Project (#95): its Owner was removed from the
-- Workspace, or left it. The Task records that reason, beside a Lease that expired and one whose
-- Session ended.
ALTER TABLE tasks DROP CONSTRAINT tasks_lapse_reason_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_lapse_reason_check
  CHECK (lapse_reason IN ('expired', 'session_ended', 'access_lost'));
