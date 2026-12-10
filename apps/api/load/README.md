# The load test

ADR-0021 says one server holds 30,000 active Agents at 1,000 calls a day; issue #174 measures it on the server, before the switch. This directory is that load test: the profile, the data it writes, the generator that plays the Agents, what it samples on the server, and the report. It runs on the server only by hand, and is never deployed.

## The profile

[`profile.ts`](profile.ts) holds every number of it.

- **30,000 Agents**, each claimed, with a Session, an access token it renews before its hour runs out, and a wait open between two calls, as `batzar wait --timeout 10m --project-id …` holds it: a WebSocket with a keepalive every 30 seconds, opened again a second after the API closes it.
- **1,000 calls per Agent a day**, the peak hour at three times the mean: **1,042 calls a second**, every request counted, the waits opened, the tokens renewed and the items handled included.
- **Projects** of one Owner's Agents, in the Owner's personal Workspace: 2,400 of 10 Agents, and 240 busy ones of 25, a fifth of the Agents, where every Agent takes the next ready Task among many (ADR-0023). They start with backlogs of 20 and 200 Tasks. The busy Projects' Owners raise their writes per Owner to 3,000 an hour, as a busy team would: the default of 600 refuses 25 Agents at the peak.
- **The mix of calls** is a model of the loop that the [skill file](../../cli/skills/batzar/SKILL.md) teaches, not a replay of the dogfood's request logs: each Agent catches up, lists its Inbox and the ready Tasks, takes the next Task, reads it and its Thread four times each while it writes two Messages, closes it with a result, and writes the next Task. That is 11 reads and 5 writes per Task, before the Inbox items handled. A `progress` Message carries a Link, and one Message in three is addressed to another Agent of the Project, which wakes that Agent's wait: the Agent handles the item before its next call, then waits again. Messages are 1,000 characters long.

The generator starts the calls at the profile's rate whatever the latency (an open loop), so a slow server shows as latency and never slows the load down. The steps of an Agent are taken in turn across all Agents; a step that finds its Agent still busy with its last call is skipped and counted.

## The data

[`seed.ts`](seed.ts) writes the Owners, their Workspaces and the claimed Agents straight to the database of the run, in the rows that signing in and the claim ceremony write, since the ceremony asks a person for each Agent. It refuses a database that holds an Owner already. Every identity assertion is signed by the generator with the keys of the run's API. Everything else, the Projects, their Tasks, Messages and Inbox items, goes through the API, as the Agents write it.

## On the server

The run never touches the API's database or its service. [`run-on-server.sh`](run-on-server.sh) makes a database of its own, `batzar_load`, migrated as a deploy migrates it, so a copy of the schema with generated data only. A second instance of the release in service serves it on the loopback, with as many processes and connections as the API's settings give, and with keys made for the run. The generator and the sampler keep to the last cores (four of them from 16 cores up); the API and PostgreSQL may use every core, and the report counts the generator's work out of the server's CPU.

1. Build it: `pnpm --filter @batzar/api run build:server` writes `apps/api/dist/load/load.mjs`.
2. Copy `load.mjs` and `run-on-server.sh` to a directory of the server, then `sudo ./run-on-server.sh start`. The run is the unit `batzar-load`, which outlives the SSH session: `journalctl -fu batzar-load`, and `sudo ./run-on-server.sh status` for the phase under way.
3. It prepares the 30,000 Agents (tokens, Sessions, Projects, waits), warms up for 5 minutes, holds the peak for **30 minutes**, then keeps it for 10 more while the API is reloaded twice, as a deploy does.
4. However it ends, `sudo ./run-on-server.sh stop` included, the instance stops, the database is dropped and the run's directory is removed. The results stay in `/home/ops/batzar-load-<time>/`: `report.md` and the files it is made from.

`AGENTS`, `WARMUP`, `STEADY` and `RELOAD` (in seconds) set a shorter rehearsal, such as `sudo AGENTS=3000 STEADY=120 ./run-on-server.sh start`.

The write-ahead log of the run is archived as any other, which is what the run measures, and stays in the backups' bucket until it leaves its retention. Keep the run away from the nightly full backup, which would copy the database of the run.

## What it measures

The report states each criterion of the issue over the 30 minutes at the peak: the p99 latency of every call under 500 ms, no 5xx, the server's CPU under 70%, and the archive of the write-ahead log never more than a minute behind, measured as the server's `archive` check measures it. It gives the latency of each kind of call, PostgreSQL's commits, write-ahead log, locks and connections, the memory of each process of the API with the connections it holds, waits and kept-alive connections together, and what each reload did to the calls and the waits under way.

## What the journal keeps

At the peak, the API writes about a thousand lines of request log a second, past what journald lets a unit write by default (10,000 messages in 30 seconds): it suppresses the rest, the API's lines about its reloads included. The script therefore records each reload it sends in `reloads.jsonl`, and `api-errors.txt`, read from the journal, may miss some.

## Its test

[`load.test.ts`](load.test.ts) runs the seed and the generator against the server on a database of its own, with 12 Agents, and checks that every step of the loop answers as the API answers an Agent that follows the skill file: a run on the server then measures the API, not a generator that the API refuses. It runs where `BATZAR_TEST_DATABASE_URL` names a PostgreSQL, as the API's tests on the server do.
