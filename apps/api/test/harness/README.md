# The test harness

The API tests reach the API through this harness only. It is the only code of the tests that
knows where the API runs: on the server, on Node.js with PostgreSQL (ADR-0022), which
`./node/runtime.ts` starts. A test file imports `./harness/index.ts` and nothing of the runtime,
and reads nothing inside the database: what a test checks, it checks in the answers of the API, in
the emails it sent and in the requests it sent out.

What it gives a test:

- **`send`** a request to the API, as the network delivers it; **`sendWith`** sends it to the API run with other settings, such as a lower daily cap of
  emails or an email service that refuses every message; **`setting`** reads a setting the API
  runs with, such as the site key of Turnstile.
- **`clock`**, the time the API reads. `clock.advance(ms)` moves it forward and runs what came
  due on the way, once, at the new time, as after a pause of the server; `clock.runDue()` runs
  what is due without moving it, such as what a write left for the Inboxes; `clock.advanceWith(ms,
  settings)` moves it and runs what came due as a process run with other settings, such as a lower
  daily cap of emails; `clock.stop()` holds
  it still so that a test can check times to the millisecond. The clock never goes back: each
  test starts where the last one of its file left it, so that nothing a test left in storage is
  ahead of the next.
- **`emailsTo`**, the emails the API sent to an address; **`captureLog`**, the lines it writes to
  its log.
- **`answerFromTheInternet`**, to answer the requests the API sends out, such as the document of
  a client, in place of the hosts they name. Turnstile is answered by the harness: the token
  `turnstile.human` passes. **`answerNames`** answers the names the API resolves before it
  fetches a client's metadata, and **`metadataConnections`** tells which addresses each of those
  fetches connected to.
- **`providers`**, GitHub and Google, which the harness answers in place of their hosts for the
  OAuth applications of the test settings (`./providers.ts`): `providers.signInAtProvider(url,
  person)` signs `person` in at the provider whose page the API sent the browser to, verified or
  not, and gives the callback the provider sends the browser back to; `providers.readAuthorization`
  reads what that page was asked for. No real application or credential is used.
- **`accept`**, the WebSocket of an answer to an upgrade.
- **`withinOneLimitWindow`**, to call the API past one of its rate limits inside one window of
  it: the clock stops and moves a minute on, so that no earlier call counts and no window rolls
  over: the server's limiters count on the clock of the tests.
- **`seed`**, the states that no operation of the API creates yet, such as a membership of a
  Workspace. Each goes once the API has the operation. `seed.admit` admits an address from the
  Waitlist, as an Operator does, for the tests that need an Owner and are not about the Waitlist:
  `signUp` of `test/ceremony.ts` calls it.

What comes due when the clock moves: the server's jobs (the warning and the lapse of Leases, the
erasure of a deleted Project: `src/server/jobs.ts`), and its purges every 15 minutes of the clock.
The clock is `src/server/clock.ts`: the `Date` that the API, Better Auth and jose all read, moved in
the process that runs the API, which is the process of the tests: the harness starts one process of
the server in the process of each test file. The server's rate limiters follow the clock, as they
read the same `Date`.

## PostgreSQL

The API tests need a PostgreSQL, which `BATZAR_TEST_DATABASE_URL` names, at a database from which
its role may create others, such as the maintenance database `postgres`; without it, the project
`api` is skipped with a warning. CI starts PostgreSQL 19 as a service. On a computer:

```bash
docker run -d --name batzar-postgres -e POSTGRES_PASSWORD=postgres -p 55432:5432 postgres:19-alpine
export BATZAR_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres
```

`./node/global-setup.ts` migrates a template database once per run, and prints the tests that
wait for their store. Each test file then copies a database of its own from the template, and
starts the server over it on a port of the loopback. `send` reaches it over HTTP as Cloudflare
Tunnel does, with the address the caller used in `Host` and its scheme in `X-Forwarded-Proto`. The server
sends email through the REST API of Email Service, which the harness answers in place of
Cloudflare: its stand-in refuses every message where `emailServiceDown` is set. The WebSocket of `wait`
goes through a pair of local sockets (src/local-socket.ts), which the harness joins to a real
WebSocket client.

## The tests of the stores

`./node/` holds the runtime of the server and the tests of what no request reaches: the migrations
applied once, the entry point in several processes that stops cleanly, the clock that the API,
jose and Better Auth read in the server's process, the waits of each process woken through
`NOTIFY`, and what the stores keep: a Directory that holds no email address, hashed or not, times as
`timestamptz` and flags as booleans, and the share of the coarse limits each process counts.
