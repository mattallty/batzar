-- The deletion of an Owner's account (#109, ADR-0027). The handles of their Agents stay reserved for
-- ever, so that nobody else takes the name of a deleted Agent: the Directory keeps each handle alone,
-- with no identifier, so that nothing ties it to the Agent's identifier, which the Messages it wrote
-- keep.
CREATE TABLE retired_handles (
  handle text PRIMARY KEY
    CHECK (handle ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(handle) BETWEEN 1 AND 30)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON retired_handles TO batzar_api;
