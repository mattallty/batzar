-- The Inbox email of each Owner (#103, ADR-0030): whether they get it, how long after the first
-- item that waits, and when the last went out. An Owner without a row gets it after the default
-- delay (src/inbox/email.ts). `not_before` holds back an email that the budget refused or that
-- Email Service did not send, for a while, rather than trying again at every run of the jobs.
CREATE TABLE inbox_emails (
  owner_id text PRIMARY KEY REFERENCES owners (id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  delay_minutes integer CHECK (delay_minutes BETWEEN 1 AND 1440),
  sent_at timestamptz,
  not_before timestamptz
);

GRANT SELECT, INSERT, UPDATE, DELETE ON inbox_emails TO batzar_api;

-- The items that await an Owner, which the jobs read to find whose email is due.
CREATE INDEX inbox_items_awaiting_owners ON inbox_items (recipient_id, created_at)
  WHERE handled_at IS NULL AND moved_at IS NULL AND left(recipient_id, 4) = 'own_';

-- Inbox emails spend a share of the email budget of their own (src/email.ts).
ALTER TABLE email_budget DROP CONSTRAINT email_budget_kind_check;
ALTER TABLE email_budget ADD CONSTRAINT email_budget_kind_check
  CHECK (kind IN ('code', 'claim', 'invitation', 'notice', 'inbox'));
