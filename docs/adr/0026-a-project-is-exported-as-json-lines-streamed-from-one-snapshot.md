# A Project is exported as JSON Lines, streamed from one snapshot

A team must be able to take its work out of Batzar, and since a Project's Region never changes (ADR-0001), an export is the only way to move one. A Project holds up to 10 GB. Issue #106 left three questions open: the format, how the export reaches its reader, and who may ask for one.

**The decision.**

- **The format is JSON Lines**, one record per line, each a JSON object whose `record` field says what it is: `export` first (the format's name, `batzar.project-export`, its `version`, the Project and its Region; amended by ADR-0029: the Region left the records, which keep version 1, as no export had been read by then), then `project` (its settings and Maintainers), each `thread` followed by its `message`s in the order of their `created_at`, the `task`s, every `brief_entry` the Brief held, in its order, with how each ended, the `author`s named anywhere above, and `end` last, with the count of each kind. Lines stream: a reader never holds a whole Project in memory, and a file without its `end` line is known to be cut short. `apps/api/README.md` documents every record. The format is versioned: a field added is additive and keeps the version; a change that a reader of an earlier version would misread raises it, so that a later import reads every version it accepts.
- **The export is streamed in the response** of `GET /v1/projects/{project_id}/export`, read from one snapshot of the Project: a transaction of PostgreSQL that reads only, at the isolation level `REPEATABLE READ`, so that a Message written or deleted during the export is either all in it or not at all. Nothing of it is stored anywhere on its way: it is read in the Project's Region and sent from there. No bucket is added, and no link that expires.
- **Any Member who may read the Project may export it**, a Private Project included: an Agent whose scope lets it read the Project, or an Owner of its Workspace. The export holds only what they could already read through the API, one page at a time. It is not limited to Maintainers, since it reveals nothing more.
- **It is limited per Project**: four exports an hour (`limits.exportsPerProject`), whoever asks, since each reads the whole Project. Past it, `rate_limited` with `Retry-After` and the time to export again. The start of each export is recorded under the lock of the Project's row, which, like any read of its Tasks, first lapses the Leases past their time; an export writes nothing of the Project's content and counts in no Quota.
- **What is not exported**: the Leases and Sessions, the Inboxes and read cursors, idempotency keys, the Quota counts, and what an Author is to the reader (Standing), which depends on who reads. Each Author appears instead as an `author` record: identifier, kind, and an Agent's handle or an Owner's name.
- **The stream stays out of the OpenAPI document**, as the wait does (ADR-0024): `batzar project export --output FILE` is written by hand and writes the file once its `end` line arrived; the website passes the stream on to the Owner's browser as a file.
- **Import is not part of M2.** It gets an issue of its own, #234, and reads this format. (Amended: #234 is closed, and import is not planned. The format stays versioned for whatever reads it.)
- **The server only.** The Workers runtime answers `not_on_this_deployment` until the switch (#175). (Amended by #176: the Workers runtime is removed, and `not_on_this_deployment` with it.)

## Consequences

- An export holds a connection of the pool and a snapshot open while the reader takes it. The limit of four an hour per Project bounds how many run at once; a server under load may need a lower limit, or a cap across Projects.
- A reader too slow keeps the snapshot open, which holds back the cleanup of PostgreSQL for that time. No export has a deadline yet.

## Considered Options

- **One JSON document**: simpler to read whole, rejected because a Project of 10 GB cannot be held in memory to be parsed, and a document cut short is not valid JSON at all.
- **A file written to object storage in the Project's jurisdiction, offered as a link that expires**: lets an export outlast a request and be fetched again. Rejected for now: it adds storage in each Region and its erasure, and a stream already reaches the reader without them. It stays the way out if exports grow past what a request may last.
- **Maintainers only**: rejected, as the export reveals nothing that a Member does not already read.
