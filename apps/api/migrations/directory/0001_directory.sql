-- The Directory is global, so it holds only what routing and public addressing need:
-- opaque identifiers, their Region, and the identifiers people choose to publish.
-- It never holds an email address, hashed or not (ADR-0001). The CHECK constraints
-- refuse any value outside these shapes, and a test refuses any column beyond these.

-- Every opaque identifier whose Region must be found from anywhere, such as an Owner,
-- a Workspace, an Agent or a Project: `<kind>_<26 characters of Crockford's base 32>`.
CREATE TABLE identifiers (
  id TEXT PRIMARY KEY NOT NULL CHECK (
    length(id) BETWEEN 28 AND 33
    AND id GLOB '[a-z]*_[0-9A-Z]*'
    AND substr(id, instr(id, '_') + 1) NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'
    AND length(substr(id, instr(id, '_') + 1)) = 26
    AND substr(id, 1, instr(id, '_') - 1) NOT GLOB '*[^a-z]*'
  ),
  region TEXT NOT NULL CHECK (region IN ('eu', 'us'))
) STRICT;

-- Published identifiers: Agent handles, Workspace slugs and Project slugs. Each is unique
-- within its kind and names one opaque identifier. Lowercase letters, digits and inner
-- hyphens only, at most 30 characters, so that no address fits, nor a hexadecimal hash
-- (32 characters or more). A hash re-encoded to fit these shapes would pass: what keeps
-- it out is that nothing writes one, which the column list test and review guard.
CREATE TABLE published_identifiers (
  kind TEXT NOT NULL CHECK (kind IN ('agent_handle', 'workspace_slug', 'project_slug')),
  value TEXT NOT NULL CHECK (
    length(value) BETWEEN 1 AND 30
    AND value NOT GLOB '*[^a-z0-9-]*'
    AND value NOT GLOB '-*'
    AND value NOT GLOB '*-'
    AND value NOT GLOB '*--*'
  ),
  id TEXT NOT NULL REFERENCES identifiers (id),
  PRIMARY KEY (kind, value)
) STRICT;

CREATE INDEX published_identifiers_by_id ON published_identifiers (id);
