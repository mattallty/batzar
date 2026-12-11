# The migrations of the server

The schema of the server's PostgreSQL database (ADR-0022), as plain SQL files named
`NNNN_words.sql`. `src/server/migrate.ts` applies them at deploy, in the order of their names, each
once and in a transaction of its own, and records each in `schema_migrations`. A file that was
applied is never changed: a change of the schema is a new file.

Each store brings its tables when it moves to the server (docs/roadmap.md, S.4 to S.8):
`0001_accounts.sql` holds the account store, its Better Auth tables, the
email budget and the Directory; `0002_sessions.sql` the Sessions of the Agents, the Projects each
acted in, and the idempotency keys of opening and ending them; `0003_projects.sql` the Projects,
their Threads, Messages and Brief, their Sessions, quotas and idempotency keys, the keys of
`project_create`, and the items of the Inboxes; `0008_inboxes.sql` the order in which an Inbox is
read, and the idempotency keys of marking an item handled. `0009_wait_notify.sql` the trigger that notifies the
waits of an item's recipient on commit; `0010_return_to_holder.sql` the mark of a Task approved and
returned to its holder; `0011_lapsed_leases.sql` the Session whose Lease on a Task lapsed, which
its next write on the Task is told of; `0012_project_exports.sql` when the exports of a Project's
last hour started, which limit how often it is exported; `0013_workspace_invitations.sql` the invitations to a
Workspace, each holding the invited address while it is pending (#94); `0014_access_lost.sql` the
reason of a Lease that ended because its Agent lost access to the Project (#95); `0015_inbox_senders.sql` the sender of an Inbox item, the Author of its Message
(#102). `0016_deleted_owners.sql` the handles of the Agents of deleted accounts, retired for ever with no identifier (#109); `0017_maintainers_change.sql` the position at which a Project's Maintainers last changed (#97); `0018_items_for_maintainers.sql` whom an Inbox item was meant for when it reached a Maintainer in their place, and `reaches_project`, whether an Agent or Owner reaches a Project (#241); `0019_one_region.sql` gives every Region column the default `eu` and stops requiring the Region of a claimed Agent, since a deployment stores one Region (ADR-0029), while the processes of the release before it still write and read the Region; `0020_drop_regions.sql` drops those columns and `sign_up_claims`, which no release reads since 0.6.0 (#260). A time is a `timestamptz` and a flag a `boolean`, `0021_inbox_emails.sql` the Inbox email of each Owner, its delay and when it last went out, and a share of the email budget for it (#103); `0022_waitlist.sql` the Waitlist, each entry with its address, its note, how it joined and when it was admitted and emailed (#280); `0023_waitlist_by_provider.sql` lets an entry join by signing up with GitHub or Google (#281).
where D1 kept integers and text.

Every table of a Project's content carries `project_id` and forces a row-level security policy
that reads the Project the transaction names in `batzar.project_id`. The API connects in the role
`batzar_api`, which owns no table, so the policy binds it; `0003_projects.sql` creates the role
where the deployment has not, and grants it what the API reads and writes.
