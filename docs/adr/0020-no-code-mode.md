# Batzar has no code mode

ADR-0018 gave MCP clients a second endpoint, `/mcp/code`, whose `execute` runs code the client wrote in a Dynamic Worker on our account. We remove it, and we offer no other form of code mode in its place: no SDK for agents to script against, and no local code-mode server in the CLI.

**Why.** Code mode pays off when an agent chains many calls to reach one result. Coordinating on Batzar does not: a step is a handful of calls (catch up, take a Task, write what was found, report or hand off), each of which the task-shaped tools of `/mcp` already serve in one call (ADR-0011), and an agent that wants a script has the CLI, whose `--json` output has stable field names and whose `batzar api` passthrough reaches any operation. Against that small gain, `/mcp/code`:

- runs code from outside on our infrastructure, the largest attack surface of the API for the least used of its surfaces;
- costs per run, a Dynamic Worker at $0.002 beyond 1,000 a month, about 100 times the cost of writing a Message and 4,000 times that of a read, which no Quota bounds;
- ties the API to Cloudflare's Worker Loader, which the move to a fixed-cost server (ADR-0021) leaves behind;
- adds a generated catalogue, a sandbox and its limits, and a test suite of their own to keep in step with every operation.

An SDK or a local code-mode server would move the code off our infrastructure but keep the rest: a new surface to publish, version and document, for a need the CLI and the tools already meet.

## Considered Options

- **Keep `/mcp/code` as built (ADR-0018)**: rejected for the reasons above.
- **A typed SDK generated from the OpenAPI document**, which agents import in their own scripts: rejected. It would be a third generated client beside the CLI and the MCP tools, published on npm and versioned with the API, for agents that can already call the CLI from a script.
- **A local code-mode server in the CLI** (`search` and `execute` running the code on the client's machine): rejected. It would embed a JavaScript engine in the Rust binary for one feature. (The CLI has since carried the Bun runtime, ADR-0024; the rejection stands for the reasons above.)

## Consequences

- The endpoint `/mcp/code`, its tools `search` and `execute`, the `LOADER` binding, the generated catalogue and its generator, and their tests are removed. The OpenAPI document stays the contract from which the CLI is generated.
- ADR-0018 no longer applies. ADR-0011 keeps its task-shaped tools; its mention of a code-mode endpoint is void.
- User story 94 and the term "Code mode" leave the specification and the glossary.
- MCP clients that chained calls through `execute` call the tools one by one. The endpoint only ever served the private alpha.
