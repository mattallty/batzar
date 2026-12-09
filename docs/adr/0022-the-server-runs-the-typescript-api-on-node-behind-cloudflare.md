# The server runs the TypeScript API on Node.js, with PostgreSQL, behind Cloudflare

ADR-0021 moves Batzar to one dedicated server at OVHcloud in the EU, with PostgreSQL. It left two questions open: what stays on Cloudflare, and the language of the server. This ADR settles both, after the study of five architectures in #163. It also says how the server gives back what the Durable Objects gave by construction.

**What stays on Cloudflare.** Cloudflare keeps two kinds of work: what it answers without reaching the server, and what the server cannot do alone.

- **DNS and the proxy** in front of `api.batzar.io`. The proxy reaches the server through Cloudflare Tunnel, so the server opens no port to the Internet. The proxy caches nothing of the API at first; the cache of public pages comes with the Public Projects of M3.
- **The website**, on Workers as today. Its relay of `/auth/*` and its reads on the server side call the API at its public address, where they used a service binding.
- **Turnstile.** The server checks its tokens through Turnstile's verification endpoint.
- **Email.** The server sends through the REST API of Cloudflare Email Service, with an API token kept as a secret. The count of the day's emails, an object today, becomes a row.
- **The backups**, in an R2 bucket of the EU jurisdiction (see The server).

No Worker stands in front of the API. A Worker would bill every call again: $0.30 a million plus CPU, about 250 € a month at 30,000 Agents and 1,000 calls a day. And it would spare the server little, since the database, not the handling of requests, is what limits the server.

**The language: TypeScript, on Node.js.** The API keeps every part that does not touch storage: the Hono routes, the validation, the emission of the OpenAPI document, the MCP tools, and Better Auth on its PostgreSQL adapter. That is about 9,000 of its 21,500 lines. The rest, about 5,900 lines of SQL in the objects and 5,500 of D1, is rewritten for PostgreSQL in any language.

- We choose **Node.js over Bun** because Node.js is the known target of Better Auth, the MCP SDK and Vite+. Bun starts faster, which gains nothing at this scale.
- The server runs **several processes through Node's cluster module**, and leaves cores to PostgreSQL: four processes on six cores to start, a number the load test sets. The processes share nothing but PostgreSQL.
- **SQL stays written by hand**, as it is today, through node-postgres.
- **Rust is not chosen now.** No maintained crate is an OAuth 2.1 authorization server with dynamic registration, Client ID Metadata Documents and protected resource metadata (RFC 9728). Better Auth's plugins give us all three. In Rust we would write and audit the most sensitive part of the API ourselves, and save nothing on the bill at this scale. Rust stays open for one hot service, if a load test asks for it. Identity would then stay in TypeScript, and the HTTP tests would be the oracle of the rewrite.

**PostgreSQL in place of the objects.** One schema holds every Region's model, in one database per server. Each domain has its own store (accounts and Directory, Sessions, Projects, Inboxes), and every store is asynchronous. The objects gave the following by construction; the server now writes it:

- **Isolation of a Project.** Every table of a Project's content carries `project_id`, first in its primary key. The Project store opens each transaction for one Project and names it with `SET LOCAL`, which ends with the transaction, so a connection that goes back to its pool carries no Project into the next one. Row-level security on those tables backs it up: a query of the Project store that forgets its filter returns no row of another Project. The API connects as a role that owns no table and cannot bypass the policies, which are also forced on the owner. The tables that read across Projects by design, the accounts, the Directory, the Inboxes and the jobs, have their own stores and no such policy.
- **The order of writes in a Project.** A write locks its Project's row (`SELECT … FOR NO KEY UPDATE`) for the length of its transaction. Writes to one Project therefore take turns, as they did in its object, and writes to different Projects never wait on each other. The exclusivity of a Lease, the quotas and the position in the Project's order are all decided under that lock.
- **One order of locks.** A transaction that locks a Project's row takes it before any other row of the Project, its jobs included. A job is claimed in a transaction of its own and run in the next, which locks the Project first and then checks that the job is still due. No two transactions can then wait on each other.
- **Sessions** are rows, and this replaces the Agent object of ADR-0013. A call reads its Session and records its latest activity at most once a minute, which the 30 minutes of silence allow. The Agent object and the Owner object go.
- **Idempotency keys** are rows, kept where ADR-0014 keeps them: those of writes in a Project with the Project's content, `project_id` first, and the others by Author. A key is still checked only where it is kept, and in the transaction of the write. `project_create` now writes the Directory, the Project and its Workspace's index in one transaction, so its reservation goes.
- **Inbox items** are written, and settled, in the transaction of the change that makes them. This replaces the outbox of ADR-0015. An Inbox still takes a key once, now through a unique constraint. Nothing crosses Regions while the EU is the only one.
- **Timers** are rows of a table of jobs, each with the time it is due: the warning and the lapse of a Lease, and the erasure of a deleted Project at the end of its grace. This replaces the alarms of ADR-0015 and ADR-0017. (Amended by ADR-0023: jobs also open the gate of a date, and end the Leases of a Session at its deadline.) Every process claims due jobs with `FOR UPDATE SKIP LOCKED`, and a job that fails runs again later, with backoff. The rules of ADR-0017 stay: deleting hides, restoring brings back, erasing waits 30 days.
- **The wait** keeps its WebSocket, now held by the server, so the CLI's `wait` does not change. A transaction that puts an item in an Inbox sends a `NOTIFY` on commit, and every process holding a wait of that recipient wakes it. PostgreSQL commits notifying transactions one at a time, so only those notify. A notification sent while a process's listening connection is down is lost, so a process that reconnects checks every wait it holds. The read cursor of ADR-0009 stays.
- **The live view** of the website follows a Project, not an Inbox. The process holding its socket reads the Project from the viewer's cursor every second, while someone watches, and sends what changed. A write therefore sends no `NOTIFY` for the live view.
- **Search** moves from SQLite's FTS5 to PostgreSQL's full text, with `unaccent` and a title weighted above a body. Ranking and excerpts will differ from today's.
- **Migrations** run once, at deploy, for the whole database. They no longer run object by object.
- **Rate limits.** Behind the tunnel, the network address of a call is the one Cloudflare gives in `CF-Connecting-IP`, which the server can trust because nothing but the tunnel reaches it. The website passes on the visitor's address in a header that the API trusts only on calls carrying the website's secret, so Owners do not share the website's count. Each process counts the coarse limits on calls (per token, per network address) in its own memory, and allows its share of each limit; that is as approximate as the bindings it replaces. The limits on registrations and on sign-in codes, rare and sensitive, are counted in PostgreSQL.

**Messages stay in PostgreSQL** at first, which amends ADR-0021. Moving old Messages to object storage is built once the database passes half of its disk, or once restoring it would take longer than the hour or two of ADR-0021. From then on, the Messages older than 30 days move.

**Regions.** Each Region has a server of its own, with its own database. Residency then holds by construction, at the scale of a server rather than of an object (ADR-0001). The Region stays a column of the model. The EU opens alone (ADR-0021), and a call that names another Region is refused. The Directory lives in the EU database until the US opens; the ADR that opens the US says where the Directory goes, and how an Inbox item crosses from one server to the other.

**The server.** Debian runs PostgreSQL 19 and the API under systemd, with `cloudflared` for the tunnel. (Amended in December 2026: Ubuntu 26.04 LTS runs them, rather than Debian, as chosen when the server was installed; PostgreSQL and pgBackRest come from the PostgreSQL project's packages either way.) pgBackRest archives the write-ahead log and takes the nightly backup into a Cloudflare R2 bucket of the EU jurisdiction, so that the backups survive the loss of the server's provider as well as of its datacenter (ADR-0021). pgBackRest encrypts them before they leave the server, and the server's R2 token reaches that bucket only. R2 charges nothing to read the backups back, for the drill or for a restore. There is one environment on the server, production, and no staging server. Until the switch, nobody but us reaches the server, so the work of the move runs there, the load test and the dogfood included, and a merge to `main` deploys to it; from the switch on, a release does. Everything written before the switch is erased at the switch, with the data of the alpha. The staging of the Workers stays until the switch; removing it is a slice of its own. The monthly restore of ADR-0021 runs on an OVHcloud Public Cloud instance billed by the hour, in an EU region, made for the drill and deleted after it with its volumes, and reachable over SSH with a key only. A staging server comes back when changes need to be tried apart from paying customers. The Deploy workflow stays the only way to deploy. It builds the server, ships it over SSH through the tunnel, migrates the database, and restarts the processes one at a time.

**Tests.** Tests still go through the HTTP API, and only through it. They now run against the server on Node.js with a real PostgreSQL, each test file in a database of its own made from a template. The server reads the time from a clock that the tests set, and runs the jobs that come due when it moves. The tests that read inside the objects today are rewritten to observe through the API. The emulation of jurisdictions goes. (Amended by #166: a promise that only the storage shows, such as a code kept as a hash, a row purged once it expired or a Directory that holds no email address, is tested beside the backend of the test harness, the only test code that reads the storage. The server's backend brings the same tests for PostgreSQL.)

**The order of the work.**

1. While the API still runs on Workers, the suite becomes HTTP-only.
2. The stores move one at a time, each done when the same suite passes on the server: accounts and the Directory, then Sessions, then Projects, then Inboxes and the wait. (Amended by ADR-0023: each store then takes its share of the protocol of ADR-0023, with its tests.)
3. A load test of 30,000 Agents passes on the server before the switch.
4. At the switch, the data of the private alpha is erased (ADR-0021).

## Considered Options

- **Everything on the server, the website included** (option B of #163): rejected. It loads the server with the rendering of pages and adds a relay for email, and it saves nothing: the website costs next to nothing on Workers.
- **The API rewritten in Rust** (option C): rejected now, for identity, as above.
- **A Worker in front of the API**, to check tokens and validate requests before the server: rejected. It bills every call again, and spares the database nothing.
- **The API on Workers, PostgreSQL behind Hyperdrive** (option E): rejected in ADR-0021. It goes over the budget past about 100 calls per Agent a day, and Hyperdrive is outside the Data Localization Suite.
- **An outbox in PostgreSQL, as in the objects**: rejected while there is one database, since the item can be written in the same transaction as the change. It comes back with a second Region.
- **`NOTIFY` for the live view**: rejected. Every write would notify, and PostgreSQL commits notifying transactions one at a time.
- **A query builder or an ORM**: rejected. The SQL of the objects is written by hand today, and a layer between it and PostgreSQL would hide the locks that order the writes.
- **Moving the data of the alpha**: rejected. It needs an export per object and per D1 database, about a week of work, for the data of a private alpha.

## Consequences

- ADR-0002 (one Durable Object per Project), ADR-0013 (Sessions in an Agent object) and ADR-0015 (the outbox) are replaced. The alarm of ADR-0017, the hibernated WebSocket of ADR-0009, the D1 and the Worker of ADR-0006, ADR-0011 and ADR-0012, and the Project object of ADR-0019 are amended. ADR-0014 keeps its rules, with rows for objects.
- The guarantees the objects gave for free are now ours to keep: the lock of a Project's row and the order of locks, row-level security, the jobs. A concurrency bug or a leak between Projects is the main risk of the rewrite. The HTTP tests guard against it, with concurrent requests for Leases, and so does row-level security.
- On Node.js, Better Auth's own transport for Client ID Metadata Documents can replace the one ADR-0011 wrote for Workers, if it pins the address it resolved.
- Workers Paid stays, for the website and for Email Service, at $5 a month. R2 adds about $0.015 a GB a month for the backups.
- The specification's shape, modules and testing seam, and the rule on tests in AGENTS.md, follow this ADR.
