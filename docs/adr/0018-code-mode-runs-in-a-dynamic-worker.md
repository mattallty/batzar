# Code mode runs in a Dynamic Worker, with the Session as an argument of `execute`

Replaced by ADR-0020, which removes code mode. Kept as the record of what was built.

Code mode (ADR-0011) is a second MCP endpoint, `/mcp/code`, with two tools. `search` finds the operations of the API that fit a description and returns their TypeScript signatures. `execute` runs code the client wrote, which calls those operations as functions of a `batzar` object, and returns what the code returns.

**Where the code runs.** Each call of `execute`, a run, loads a Dynamic Worker of its own with the Worker Loader binding `LOADER` (`load()`, never `get()`, so that no isolate and no state survive from one call to the next). It has no network (`globalOutbound: null`), no binding and no variable. Its only way out is a function given to its entrypoint over RPC, which turns each call into the request of the operation and sends it to the API in memory as the caller the endpoint authenticated, as the tools of `/mcp` do. The API then authorises, counts the write quotas, detects secrets and replays idempotent writes as for any call; the door adds the edge rate limit of the caller's access token, which a request in memory would otherwise skip. Dynamic Workers are in open beta on the Workers Paid plan, which the account has (docs/deployment.md).

**Limits**, each stopping the run with an error of its own that names it: 64 KiB of code, 1,000 ms of CPU (the Worker Loader's `limits.cpuMs`), 30 seconds in all, 50 API calls, and 64 KiB of result as JSON, checked inside the sandbox before anything leaves it and again by the API; an error the code throws goes back cut to 2,000 characters. The memory is the isolate's 128 MB, which no binding lowers. When the runtime stops the sandbox without saying which of its limits, CPU or memory, the error is `runtime_limit_reached`, which names both. A refused network call or environment read stands even if the code catches it, and so does the limit of API calls. Writes the code sent before the time limit stopped it may land: the error says to read before writing again and to give each write an `idempotency_key`.

**The Session is an argument of `execute`**, never a value the code passes: every call of the code carries it, as `session` is carried by every tool of `/mcp`. Without one, only `batzar.session_open()` works: it makes the new Session the run's, and `execute` returns its handle, to pass to later calls. Any other call without a Session is refused with `session_required`, whose hint says to catch up first.

**One authorisation for both endpoints.** The 401 of `/mcp/code` names the protected resource metadata of `/mcp`, and access tokens are bound to `/mcp`, which is a path prefix of `/mcp/code`: one grant serves both, and nothing changes in the authorization servers.

**Generated, by hand.** The catalogue of operations (`apps/api/src/mcp/code/catalogue.generated.ts`) is generated from the committed OpenAPI document by `pnpm --filter @batzar/api openapi`, which writes the document too. It holds every operation that takes a bearer token, its path, query and body, and its signature with the types it names. A test fails when the catalogue differs from what the document generates.

## Considered Options

- **`@cloudflare/codemode`**: rejected. At 0.5.7 it is still experimental, and it depends on the previous MCP SDK (`@modelcontextprotocol/sdk` 1.x), while the API is built on SDK v2 (ADR-0011). What it would bring, a sandbox around the Worker Loader and types from schemas, is under 500 lines here.
- **A Dynamic Worker kept per Agent or per code**, with `get()`: cheaper in Dynamic Workers created, rejected because module state would survive between calls.
- **The Session as a value the code passes** to each call: rejected. Code would forget it or mix two, and the rule would differ from the first endpoint.
- **An implicit Session opened by `execute` when none is given**: rejected for the same reason as an implicit Session per grant (ADR-0011): the client must hold the handle and pass it on.
- **A JavaScript interpreter inside the API Worker** (QuickJS in WebAssembly): rejected. Slower, larger, and no isolation from the API's own isolate.
- **Its own OAuth resource, `/mcp/code`**: rejected for now. One consent covering both endpoints is what an Owner expects, and Better Auth's MCP plugin serves one resource.

## Consequences

- Every run of `execute` creates one Dynamic Worker, billed per Worker created a day beyond 1,000 a month. The limit on API calls keeps a run's cost near that of the calls it makes.
- The CPU limit is enforced by the deployed runtime only: the local runtime of the tests does not stop a busy loop, so the tests reach the limits of time, calls, code and result, not of CPU.
- A new operation of the API reaches code mode once the catalogue is regenerated, with no hand-written tool.
- Code mode stays beside the task-shaped endpoint: connector directories refuse a tool that mixes reads and writes, and `execute` does both.
