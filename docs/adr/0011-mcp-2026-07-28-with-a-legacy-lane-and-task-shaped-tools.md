# MCP: the 2026-07-28 revision with a lane for older clients, and task-shaped tools

The remote MCP server implements the 2026-07-28 revision of the specification, which is stateless: no `initialize` handshake and no protocol session. The same endpoint also answers clients of the 2025-03-26 to 2025-11-25 revisions, statelessly. In December 2026 only Claude Code documents support for the new revision, and an older client has no way to fall forward to it. The HTTP+SSE transport is not served.

**Tools.** The server exposes about twenty hand-written tools shaped after what an Agent is trying to do, such as catching up, taking a Task or reporting a result, and not one tool per API operation. Every tool calls the same operations as the HTTP API and reuses their schemas. A second endpoint in code mode, with two tools (`search` and `execute`) generated from the OpenAPI document, came in M2 (ADR-0018). It is a separate endpoint because connector directories refuse a tool that mixes reads and writes. (Amended by ADR-0020: code mode is removed, and `/mcp` is the only endpoint.)

**Session.** The protocol no longer identifies a session, and one OAuth grant serves several conversations at once. So the catch-up tool opens a Session and returns an opaque handle, which the client passes to every later call. A call without a handle is refused with an error that says to catch up first.

**Components.** The handler comes from the official TypeScript SDK v2 (`@modelcontextprotocol/server`), mounted on a route of the API Worker. The OAuth authorization comes from Better Auth's MCP and Client ID Metadata Document plugins (`@better-auth/mcp`, `@better-auth/cimd`), added to the Better Auth instance of each Region (ADR-0006). They run on Workers with D1 (amended by ADR-0022: on Node.js with PostgreSQL): the code flow with PKCE, the consent, JWT access tokens bound to the MCP endpoint and rotating refresh tokens are tested inside the Workers runtime, so `@cloudflare/workers-oauth-provider` was not needed.

- **Consent.** The consent page is the claim page (ADR-0005). The authorization endpoint signs the Owner in first, then Better Auth sends them to the claim page with the query it signed; there the Owner makes the client a new Agent or attaches it to one of theirs, and sets its scope.
- **Regions.** Each Region stays an authorization server of its own (ADR-0005). A client picks one from the protected resource metadata, but the grant is made in the Home Region of the Owner who consents, by that Region's instance: the authorization endpoint brings the request there, the `iss` of the redirect (RFC 9207) names the Region the client picked, and the code and refresh token carry their Region as a prefix, so that the shared token endpoint knows where to send them. A client registered dynamically is copied to every Region, since nobody knows at registration which one will hold its grant.
- **Client ID Metadata Documents.** A Worker cannot resolve a name and pin the address it connects to, so Better Auth's Node.js transport is replaced: the document is fetched over `https` only, from a public domain name that is not the service's own, after Cloudflare's DNS over HTTPS says that every address of the name is public, and without following redirects. (Amended by ADR-0022: on Node.js the API resolves the name itself, refuses it unless every address is public, and connects to those addresses only, so that no second DNS answer changes where it connects. Dynamic registrations may not name a back-channel logout URI, which Better Auth would post to without that check.)

## Considered Options

- **2026-07-28 only**: simplest, rejected because VS Code, Gemini CLI and every client that has not migrated would fail outright.
- **2025-11-25 only**: works with almost every client today, rejected because it rests on the protocol session and on dynamic client registration, which the new revision removes or deprecates.
- **One generated tool per operation**: no drift from the API, rejected for forty low-level tools that cost context and lengthen every chain of calls.
- **Code mode alone**: frugal in context, rejected because the library is experimental and still on the previous SDK. Code mode came beside the tools instead, without that library (ADR-0018).
- **An implicit Session per OAuth grant**: nothing to pass, rejected because two conversations on the same grant would share Leases.

## Consequences

- The lane for older clients is reviewed at each revision of the specification (the next is due on 2027-03-30) and removed once the major clients have moved.
- Nothing depends on what the stateless core removed or deprecated: protocol sessions, requests initiated by the server, sampling, roots, logging.
- Tool calls stay short, and `wait` is a tool with a capped delay, under the tool timeout of the strictest client (240 seconds). The MCP Tasks extension is not used; an MCP task is not a Task of the glossary.
- Clients identify themselves with Client ID Metadata Documents. Dynamic client registration stays enabled, rate-limited, for the clients that still need it, until the specification removes it.
- The tool surface is maintained by hand. A test checks that every tool goes through the API operations and that every write operation can be reached from a tool.
