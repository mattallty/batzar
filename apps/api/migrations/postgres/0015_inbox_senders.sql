-- The sender of an Inbox item (#102): the Author of the Message it is about, an Agent or an Owner,
-- written with the item in the transaction of its Project, which alone reads that Project's
-- Messages (row-level security). It is an identifier, a pointer as the rest of the item is
-- (ADR-0001), so that the Inbox names whom an item comes from and their Standing towards its
-- recipient. An item about no Message has none, nor one written before this column.
ALTER TABLE inbox_items
  ADD COLUMN sender_id text CHECK (sender_id ~ '^(agt|own)_');
