# The migrations of the server

The schema of the server's PostgreSQL database (ADR-0022), as plain SQL files named
`NNNN_words.sql`. `src/server/migrate.ts` applies them at deploy, in the order of their names, each
once and in a transaction of its own, and records each in `schema_migrations`. A file that was
applied is never changed: a change of the schema is a new file.

Each store brings its tables when it moves to the server (docs/roadmap.md, S.4 to S.8):
`0001_accounts.sql` holds the account store of the server's Region, its Better Auth tables, the
email budget and the Directory; `0002_sessions.sql` the Sessions of the Agents, the Projects each
acted in, and the idempotency keys of opening and ending them. A time is a `timestamptz` and a flag a `boolean`, where D1 kept
integers and text.
