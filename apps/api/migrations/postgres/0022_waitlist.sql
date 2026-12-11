-- The Waitlist (#280, ADR-0033): the addresses that wait for an Operator to admit them before they
-- create an Owner account. An entry holds personal data, the address and its note, and is erased
-- when its account is created, when an Operator removes it, or 90 days after an Admission that led
-- to no account. `joined_by` says how it joined: by the Waitlist's form, or by a sign-up with an
-- emailed code, which also proved the address (`verified`). `email_not_before` holds back the
-- Admission's email while one process sends it, or after the budget refused it or Email Service
-- did not send it, rather than trying again at every run of the jobs.
CREATE TABLE waitlist_entries (
  id text PRIMARY KEY CHECK (id ~ '^wle_'),
  email text NOT NULL UNIQUE,
  note text,
  joined_by text NOT NULL CHECK (joined_by IN ('form', 'code')),
  verified boolean NOT NULL DEFAULT false,
  joined_at timestamptz NOT NULL,
  admitted_at timestamptz,
  email_sent_at timestamptz,
  email_not_before timestamptz,
  CHECK (email_sent_at IS NULL OR admitted_at IS NOT NULL)
);

-- The Admissions whose email waits, which the jobs read, and those the purge erases.
CREATE INDEX waitlist_entries_admitted_idx ON waitlist_entries (admitted_at)
  WHERE admitted_at IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON waitlist_entries TO batzar_api;
