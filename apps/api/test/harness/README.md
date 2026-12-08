# The test harness

The API tests reach the API through this harness only. It is the only code of the tests that
knows where the API runs: today in the Workers runtime, with its Durable Objects and D1 databases;
after ADR-0022, on Node.js with PostgreSQL. A test file imports `./harness/index.ts` and nothing
of `cloudflare:test` or `cloudflare:workers`, and reads nothing inside a Durable Object or a
database: what a test checks, it checks in the answers of the API, in the emails it sent and in
the requests it sent out.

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
- **`seed`**, the states that no operation of the API creates yet, such as a membership of a
  Workspace. Each goes once the API has the operation.

What comes due when the clock moves: today the alarm of each Project object (the warning and the
lapse of Leases, the delivery of Inbox items, the erasure of a deleted Project) and the cron
trigger; on the server, its jobs. Today the clock is the `Date` of the isolate the API runs in,
which the API, Better Auth and jose all read; the server reads a clock that its backend sets.
Cloudflare's rate limiters do not follow it: a test that needs a fresh limit sends from a fresh
network address.

## The tests of the stores

`./workers/` holds the backend of the harness for the Workers runtime, and the tests of its
stores: what the API promises about what it keeps (codes stored hashed, rows purged once they
expire, nothing left of an erased Project), and how its Durable Objects and D1 databases behave
where no request reaches (migrations, races between objects, faults of a database). These tests
read the storage, and go with it: the backend of #167 brings its own.
