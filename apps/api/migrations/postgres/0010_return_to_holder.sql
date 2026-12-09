-- The return to the holder (ADR-0019, #143). A Task that passes under a review policy that returns
-- it is marked approved, open or in progress, until its holder lands the work and closes it: the
-- `review` Message that approved it (`approved_by_review`), its Author (`approved_by`) and when.
-- The mark goes once the Task is done, cancelled, or in review again.
ALTER TABLE tasks
  ADD COLUMN approved_by_review text,
  ADD COLUMN approved_by text,
  ADD COLUMN approved_at timestamptz,
  ADD CONSTRAINT tasks_approval CHECK (
    (approved_by_review IS NULL) = (approved_by IS NULL)
    AND (approved_by IS NULL) = (approved_at IS NULL)
    AND (approved_by IS NULL OR state IN ('open', 'in_progress'))
  );
