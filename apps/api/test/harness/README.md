# The test harness

The API tests reach the API through this harness only. It is the only code of the tests that
knows where the API runs: in the Workers runtime, with its Durable Objects and D1 databases, and
on the server, on Node.js with PostgreSQL (ADR-0022). A test file imports `./harness/index.ts` and
nothing of `cloudflare:test` or `cloudflare:workers`, and reads nothing inside a Durable Object or
a database: what a test checks, it checks in the answers of the API, in the emails it sent and in
the requests it sent out.

Each runtime is a backend of the harness, which `vite.config.ts` gives a project of tests as
`#harness-backend`: `./workers/runtime.ts` for the project `api`, `./node/runtime.ts` for the
project `api-server`. Both run every test of `test/`.

What it gives a test:

- **`send`** a request to the API, as the network delivers it, from a continent if the test names
  one; **`sendWith`** sends it to the API run with other settings, such as a lower daily cap of
  emails or an email service that refuses every message; **`setting`** reads a setting the API
  runs with, such as the site key of Turnstile.
- **`clock`**, the time the API reads. `clock.advance(ms)` moves it forward and runs what came
  due on the way, once, at the new time, as after a pause of the server; `clock.runDue()` runs
  what is due without moving it, such as what a write left for the Inboxes; `clock.stop()` holds
  it still so that a test can check times to the millisecond. The clock never goes back: each
  test starts where the last one of its file left it, so that nothing a test left in storage is
  ahead of the next.
- **`emailsTo`**, the emails the API sent to an address; **`captureLog`**, the lines it writes to
  its log.
- **`answerFromTheInternet`**, to answer the requests the API sends out, such as a DNS query or
  the document of a client, in place of the hosts they name. Turnstile is answered by the harness:
  the token `turnstile.human` passes.
- **`accept`**, the WebSocket of an answer to an upgrade.
- **`withinOneLimitWindow`**, to call the API past one of its rate limits inside one window of
  it: the clock stops and moves a minute on, so that no earlier call counts and no window rolls
  over on the server. Cloudflare's limiters, in the Workers runtime, count in windows of the wall
  clock instead: where one rolled over while the calls ran, they run again, from keys of their
  own, and the test checks only what they saw in one window.
- **`seed`**, the states that no operation of the API creates yet, such as a membership of a
  Workspace. Each goes once the API has the operation.
- **`expiredSessionsEndLeases`**, whether a Session that expires ends its Leases: on the server,
  where a Lease timeout may then exceed the Session inactivity timeout (issue #127), and not in
  the Workers runtime, where its ceiling stays 30 minutes; **`leaseTimeoutCeiling`** is that
  ceiling.
- **`accessLossRechecksReviews`**, whether a loss of access, an Agent revoked or its scope
  changed or an Owner out of a Workspace, has the Workspace's Projects check their Tasks in review
  again and tell their Maintainers of a result nobody left may review (issue #156): on the server,
  not in the Workers runtime.
- **`inboxItemsNameTheirSender`**, whether an Inbox item names its sender, the Author of the
  Message it is about, with their kind and Standing (issue #102): on the server, which reads it
  beside the item, not in the Workers runtime, whose Inboxes live apart from their Projects.
- **`itemsForLostAccessReachMaintainers`**, whether an Inbox item meant for an Agent or an Owner
  who no longer reaches its Project reaches the Project's Maintainers instead (issue #241): on the
  server, not in the Workers runtime, which still delivers it to its recipient.
- **`unmetStaysUntilReviewerTold`**, whether the Maintainers' `review_unmet` stays in their Inbox
  until a reviewer of the result has an unsettled `review_requested`, or the result leaves review
  (issue #231): on the server, not in the Workers runtime.
- **`leasesRenewOncePerMinute`**, whether the calls of a Session renew its Leases in a Project at
  most once a minute, unless one was warned of its lapse (issue #244): on the server, not in the
  Workers runtime, where every call renews them.
- **`membersDepart`**, whether a Member leaves a Workspace or is removed from it through the API
  (issue #95): on the server, not in the Workers runtime, which answers `not_on_this_deployment`.
- **`accountsDeleted`**, whether an Owner deletes their account through the API (issue #109): on
  the server, not in the Workers runtime, which answers `not_on_this_deployment`.
- **`openRegions`**, the Regions the API opens: both in the Workers runtime, the EU alone on the
  server, which refuses the other with `region_not_open`. **`secondRegion`** is the last of them,
  the US where both are open: a test names it where it puts something in another Region than the
  EU if it can. A test of what crosses the two Regions runs with `test.runIf(bothRegionsOpen)`.

What comes due when the clock moves: in the Workers runtime, the alarm of each Project object (the
warning and the lapse of Leases, the delivery of Inbox items, the erasure of a deleted Project)
and the cron trigger; on the server, its jobs (the warning and the lapse of Leases, the erasure of
a deleted Project: `src/server/jobs.ts`), and the purges every 15 minutes of the clock, as that
trigger. The clock is
`src/server/clock.ts`: the `Date` that the API, Better Auth and jose all read, moved in the
process that runs the API. That process is the one of the tests in both backends: the Workers
runtime runs the API in the isolate of the tests, and the server's backend starts one process of
the server in the process of each test file. The server's rate limiters follow the
clock, as they read the same `Date`; Cloudflare's do not, as they count in windows of the wall
clock, which the clock does not move.

## The tests on the server

The project `api-server` runs where `BATZAR_TEST_DATABASE_URL` names a PostgreSQL, at a database
from which its role may create others, such as the maintenance database `postgres`; without it,
the project is skipped with a warning. CI starts PostgreSQL 19 as a service. On a computer:

```bash
docker run -d --name batzar-postgres -e POSTGRES_PASSWORD=postgres -p 55432:5432 postgres:19-alpine
export BATZAR_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres
```

`./node/global-setup.ts` migrates a template database once per run, and prints the tests that
wait for their store. Each test file then copies a database of its own from the template, and
starts the server over it on a port of the loopback. `send` reaches it over HTTP as Cloudflare
Tunnel does, with the address the caller used in `Host` and its scheme in `X-Forwarded-Proto`, and
where the network says the caller is in Cloudflare's visitor location headers. The server
sends email through the REST API of Email Service, which the harness answers in place of
Cloudflare: its stand-in refuses every message where `emailServiceDown` is set, as the Workers
runtime's failing binding does. What the server does not do yet throws, naming the slice that
brings it: a Workspace across Regions, which one open Region has none of. The WebSocket of `wait`
goes through a pair of local sockets (src/local-socket.ts), which the harness joins to a real
WebSocket client.

## The tests of the stores

`./workers/` holds the backend of the harness for the Workers runtime, and the tests of its
stores: what the API promises about what it keeps (codes stored hashed, rows purged once they
expire, nothing left of an erased Project), and how its Durable Objects and D1 databases behave
where no request reaches (migrations, races between objects, faults of a database). These tests
read the storage, and go with it.

`./node/` holds the backend of the server and its own tests: the migrations applied once, the
entry point in several processes that stops cleanly, the clock that the API, jose and Better Auth
read in the server's process, and the waits of each process woken through `NOTIFY`. Each store that moves brings here the
tests of what it keeps: for the accounts, a Directory that holds no email address, hashed or not,
times as `timestamptz` and flags as booleans, and the share of the coarse limits each process
counts.
