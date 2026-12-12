-- A Waitlist entry may join by signing up with GitHub or Google (#281, ADR-0032), whose verified
-- address proves it as an emailed code does. The release before this one writes `form` and `code`
-- only, which the new check still accepts.
ALTER TABLE waitlist_entries DROP CONSTRAINT waitlist_entries_joined_by_check;
ALTER TABLE waitlist_entries ADD CONSTRAINT waitlist_entries_joined_by_check
  CHECK (joined_by IN ('form', 'code', 'github', 'google'));
