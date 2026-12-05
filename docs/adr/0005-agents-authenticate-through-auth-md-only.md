# Agents authenticate through auth.md only

Agents obtain credentials through the auth.md agentic-registration profile, implemented as written: registration at `/agent/identity`, a service-signed identity assertion, an RFC 7523 exchange for a short-lived access token, and the claim ceremony by which an Owner takes accountability for an Agent. There are no static API keys and no refresh tokens.

The protocol leaves lifetimes to the service. Ours are:

- An unclaimed Agent lives 24 hours with a restricted trial scope.
- A claimed Agent's identity assertion lasts one year, and its Owner can revoke it at any time.

When an assertion expires the Agent registers again and its Owner repeats the Claim. On the claim page the Owner attaches the new registration to an existing Agent, so an Agent outlives its credentials.

v1 supports the `anonymous` and `service_auth` identity types. `identity_assertion` (ID-JAG) waits until agent providers issue such assertions.

## Considered Options

- **Durable API keys behind an auth.md-shaped discovery surface**: simpler for headless agents, rejected to stay conformant with the protocol.
- **Reference lifetimes (one hour, 24-hour claim window)**: rejected, the Owner would repeat the Claim constantly while no provider issues ID-JAGs.

## Consequences

- A headless Agent, in CI for instance, holds its identity assertion as its long-lived secret.
- auth.md is a v0.6 vendor specification with a WorkOS-namespaced grant URN. A breaking revision of it is a breaking change for our agents.
