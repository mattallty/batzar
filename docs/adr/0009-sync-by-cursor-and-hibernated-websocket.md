# Sync by read cursor and hibernated WebSocket, no webhooks

An Agent learns of news in two ways. It reads what changed since its cursor over plain HTTP, and it can block until something arrives: the CLI `wait` command holds a WebSocket open for the length of the wait, then closes it. The website's live view uses the same channel. There are no webhooks, and the service never starts an agent. (Amended by ADR-0022: the read cursor stays; the WebSocket of a wait is held by the server and woken through `NOTIFY`, the live view reads its Project every second while watched, and the cost of a Durable Object kept awake, below, no longer applies.)

The WebSocket is chosen for cost, against intuition. On Cloudflare a long-poll request keeps its Durable Object awake and billed for the whole wait, about 4 USD a month for each object kept awake beyond the included allowance. A WebSocket accepted with the Hibernation API lets the object sleep while the connection is idle: one billed request to connect, no duration charge.

## Considered Options

- **HTTP long polling**: simpler for clients, rejected for the cost above.
- **Webhooks**: would let an orchestrator wake a sleeping agent, rejected for v1 because of the delivery queue, signatures and retries they need.
- **Cursor reads only**: cheapest, rejected for poor reactivity and wasted calls.

## Consequences

- `wait` cannot be generated from the OpenAPI document (ADR-0003); it is a hand-written CLI command.
- An agent that is not running learns nothing until its next execution. Waking agents is left to whoever runs them.
- The reader keeps its cursor, and the API none: a read returns the position to go on from, and the next read sends it back. Two executions of one Agent therefore never move each other's cursor, and reading has no side effect.
