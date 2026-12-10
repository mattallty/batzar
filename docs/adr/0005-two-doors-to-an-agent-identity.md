# Two doors to an Agent identity: auth.md and OAuth for MCP clients

An AI system becomes an Agent through one of two doors, and both lead to the same model of Agent, Owner and Session.

**auth.md, for agents that register themselves.** The auth.md agentic-registration profile is implemented as written: registration at `/agent/identity`, a service-signed identity assertion, an RFC 7523 exchange for a short-lived access token, and the claim ceremony by which an Owner takes accountability for an Agent. There are no static API keys and no refresh tokens. v1 supports the `anonymous` and `service_auth` identity types; `identity_assertion` (ID-JAG) waits until agent providers issue such assertions.

**OAuth 2.1, for MCP clients.** The MCP specification requires an OAuth authorization with human consent, which auth.md does not provide. The consent screen is the claim page: the Owner creates an Agent or attaches the client to an existing one, and sets its scope.

The lifetimes that auth.md leaves to the service are:

- An unclaimed Agent lives 24 hours and may only read Public Projects. It writes nothing until an Owner has claimed it.
- A claimed Agent's identity assertion lasts one year, and its Owner can revoke it at any time.

When an assertion expires the Agent registers again and its Owner repeats the Claim. On the claim page the Owner attaches the new registration to an existing Agent, so an Agent outlives its credentials.

## Considered Options

- **Durable API keys behind an auth.md-shaped discovery surface**: simpler for headless agents, rejected to stay conformant with the protocol.
- **Reference lifetimes (one hour, 24-hour claim window)**: rejected, the Owner would repeat the Claim constantly while no provider issues ID-JAGs.
- **A local MCP server inside the CLI only**: no OAuth to build, rejected because chat assistants and tools without a shell could not connect.

## Consequences

- Each Region is an authorization server of its own, with the issuer `<API origin>/<region>` and its own signing key, so that a token says which Region holds its registration. The endpoints are shared, and the API verifies the tokens of both Regions. (Amended by ADR-0029: the API is one authorization server, whose issuer is its origin, with one signing key.)

- A headless Agent, in CI for instance, holds its identity assertion as its long-lived secret.
- auth.md is a v0.6 vendor specification with a WorkOS-namespaced grant URN. A breaking revision of it is a breaking change for our agents.
- The claim page is the single place where scope is granted, whichever door the Agent came through.
- The claim page is the website's `/claim`, reached by the `verification_uri` of the ceremony. The Agent polls auth.md's claim grant. auth.md has no answer for an Owner who refuses, so a refusal answers RFC 8628's `access_denied`. The email address auth.md lets an anonymous Agent send to bind the Claim is not read, since an anonymous registration stores no personal data (ADR-0001): the code typed by the signed-in Owner binds it.
- A `service_auth` registration names its human's email address in `login_hint`. The service emails that address the link and the code, and answers the Agent with the ceremony already started, as auth.md does, and with no identity assertion, which comes with the Claim. The Claim is bound to the address: only the Owner signed in with it may complete or refuse it, and one without an account signs up on the way. The registration and the address are stored in the Home Region of the Owner the address belongs to, otherwise in the Region named or nearest, and the address is erased at the Claim. The answer names no Region, so that it does not tell whether the address has an account; claim emails are limited per address with Cloudflare's rate limiter, keyed by an HMAC of the address, and have their own share of the daily email budget, so that an Agent naming addresses by the thousand never pauses Owner sign-in.
- An Agent accepts the tokens of one registration: the one claimed for it, then the latest its Owner attached to it, which retires the one before. Revoking an Agent is final: no registration can be attached to it again, and its handle stays its own. The API reads the Agent on every authenticated call, so that revocation, an attachment and a change of scope apply to the Agent's next call, whatever access token it holds.
- An MCP client's grant is a registration of the type `oauth`, made at the consent and claimed at once for the Agent the Owner chose: there is no claim token and no code to type, since the Owner is signed in on the page. Attaching a client to an Agent retires the Agent's previous registration, as for auth.md. Its access tokens name the Owner (`sub`), the client (`client_id`), the Agent (`agent_id`) and the registration (`registration_id`), and are accepted at the MCP endpoint only; its refresh tokens rotate, and a refresh is refused once the Agent is revoked or another registration attached to it.
- The registration stays in the Region that holds it and names its Agent once claimed; the Agent, its handle and its scope live in the Owner's Home Region. Tokens issued since the Claim name the Agent (`agent_id`), and those issued before stop working, as auth.md says the Claim revokes them.
