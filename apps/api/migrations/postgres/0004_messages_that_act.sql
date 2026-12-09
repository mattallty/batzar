-- The share of ADR-0023 in a Project's core (#170): the Message a reply answers, in the same
-- Thread; the first reply from an addressee that answers a `question`; and the proposals for the
-- Brief a Maintainer dismissed, which are not proposed again.
ALTER TABLE messages
  ADD COLUMN replies_to text,
  ADD COLUMN answered_by text,
  ADD COLUMN dismissed_by text CHECK (dismissed_by ~ '^(agt|own)_'),
  ADD COLUMN dismissed_at timestamptz,
  ADD FOREIGN KEY (project_id, replies_to) REFERENCES messages (project_id, id),
  ADD FOREIGN KEY (project_id, answered_by) REFERENCES messages (project_id, id),
  ADD CHECK ((dismissed_by IS NULL) = (dismissed_at IS NULL));

CREATE INDEX messages_replies ON messages (project_id, replies_to) WHERE replies_to IS NOT NULL;
