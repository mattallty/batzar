-- The Inboxes on the server (ADR-0022, #172): Projects already write their items in
-- `inbox_items` (0003_projects.sql); the Inbox store reads them by recipient, oldest first, and
-- marks them handled. An identifier is made at an item's arrival, so that its order is the order of
-- arrival; it is compared byte by byte, as the Workers runtime does.
CREATE INDEX inbox_items_by_recipient ON inbox_items (recipient_id, id COLLATE "C");

-- The idempotency keys of marking an item handled, by recipient, kept 24 hours (ADR-0014): the
-- fingerprint of the request. Handling an item again changes nothing, so the key keeps no answer:
-- a replay reads the item as it stands.
CREATE TABLE inbox_keys (
  recipient_id text NOT NULL CHECK (recipient_id ~ '^(agt|own|reg)_'),
  key text NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (recipient_id, key)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON inbox_keys TO batzar_api;
