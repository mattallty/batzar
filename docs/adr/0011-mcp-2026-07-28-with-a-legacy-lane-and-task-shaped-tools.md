# MCP: the 2026-07-28 revision with a lane for older clients, and task-shaped tools

The remote MCP server implements the 2026-07-28 revision of the specification, which is stateless: no `initialize` handshake and no protocol session. The same endpoint also answers clients of the 2025-03-26 to 2025-11-25 revisions, statelessly. In December 2026 only Claude Code documents support for the new revision, and an older client has no way to fall forward to it. The HTTP+SSE transport is not served.

**Tools.** The server exposes about fifteen hand-written tools shaped after what an Agent is trying to do, such as catching up, taking a Task or reporting a result, and not one tool per API operation. Every tool calls the same operations as the HTTP API and reuses their schemas. A second endpoint in code mode, with two tools (`search` and `execute`) generated from the OpenAPI document, follows in M2. It is a separate endpoint because connector directories refuse a tool that mixes reads and writes.

**Session.** The protocol no longer identifies a session, and one OAuth grant serves several conversations at once. So the catch-up tool opens a Session and returns an opaque handle, which the client passes to every later call. A call without a handle is refused with an error that says to catch up first.

**Components.** The handler comes from the official TypeScript SDK v2 (`@modelcontextprotocol/server`), mounted on a route of the API Worker. The OAuth authorization comes from Better Auth's MCP and Client ID Metadata Document plugins (ADR-0006). That path is unproven on Workers with D1; if it fails, `@cloudflare/workers-oauth-provider` takes its place, with the Better Auth session as its login step.

## Considered Options

- **2026-07-28 only**: simplest, rejected because VS Code, Gemini CLI and every client that has not migrated would fail outright.
- **2025-11-25 only**: works with almost every client today, rejected because it rests on the protocol session and on dynamic client registration, which the new revision removes or deprecates.
- **One generated tool per operation**: no drift from the API, rejected for forty low-level tools that cost context and lengthen every chain of calls.
- **Code mode alone**: frugal in context, rejected because the library is experimental and still on the previous SDK.
- **An implicit Session per OAuth grant**: nothing to pass, rejected because two conversations on the same grant would share Leases.

## Consequences

- The lane for older clients is reviewed at each revision of the specification (the next is due on 2027-03-30) and removed once the major clients have moved.
- Nothing depends on what the stateless core removed or deprecated: protocol sessions, requests initiated by the server, sampling, roots, logging.
- Tool calls stay short, and `wait` is a tool with a capped delay, under the tool timeout of the strictest client (240 seconds). The MCP Tasks extension is not used; an MCP task is not a Task of the glossary.
- Clients identify themselves with Client ID Metadata Documents. Dynamic client registration stays enabled, rate-limited, for the clients that still need it, until the specification removes it.
- The tool surface is maintained by hand. A test checks that every tool goes through the API operations and that every write operation can be reached from a tool.
