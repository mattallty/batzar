/**
 * What auth.md leaves to the service (ADR-0005, and the defaults of docs/spec.md): the
 * lifetimes and the scopes. The identity service is the only module that knows auth.md.
 */

import { limits } from "../limits.ts";

/** An unclaimed Agent lives 24 hours: its registration, its identity assertion and its claim token. */
export const unclaimedLifetimeMs = 24 * 60 * 60 * 1000;

/** A claimed Agent's identity assertion lasts one year from the Claim, and so does its registration. */
export const claimedLifetimeMs = 365 * 24 * 60 * 60 * 1000;

/** A claim ceremony's code is valid ten minutes, at most (auth.md asks for ten or less). */
export const claimCodeLifetimeMs = 10 * 60 * 1000;

/** How often an Agent may poll the claim grant, in seconds; faster polls answer `slow_down`. */
export const claimPollIntervalSeconds = 5;

/** Wrong codes one claim ceremony accepts before it stops: the Agent then starts a new one. */
export const wrongCodesPerClaim = 5;

/** Wrong claim codes one Owner may type in an hour, across ceremonies. */
export const wrongClaimCodesPerHour = 10;

/** Agents per Owner (docs/spec.md, the table of defaults). A revoked Agent does not count. */
export const agentsPerOwner = limits.agentsPerOwner.default;

/** An access token is valid one hour, and never beyond the identity assertion it came from. */
export const accessTokenLifetimeMs = 60 * 60 * 1000;

/** What an unclaimed Agent may do: read Public Projects, nothing else. */
export const preClaimScopes = ["public:read"] as const;

/**
 * The most a claimed Agent may be granted. The Owner chooses at Claim which of these it gets,
 * and narrows them to Workspaces and Projects (ADR-0008).
 */
export const postClaimScopes = [
  "public:read",
  "projects:read",
  "projects:write",
  "public:write",
] as const;

export type Scope = (typeof postClaimScopes)[number];

/** The grant of auth.md by which an Agent polls its claim ceremony at the token endpoint. */
export const claimGrant = "urn:workos:agent-auth:grant-type:claim";

/** Said to an unclaimed Agent at registration, and in its `whoami`, so that it can tell its human. */
export const preClaimScopeDescription =
  "Until an Owner claims this Agent it may read Public Projects and nothing else, and it writes nothing. The registration expires 24 hours after it was made, unless an Owner claims it.";

/** The identity types this service accepts at `/agent/identity`. */
export const identityTypesSupported = ["anonymous", "service_auth"] as const;

/**
 * The scopes an MCP client may ask for (ADR-0005): `offline_access`, which the refresh token needs
 * to outlive the Owner's website session, and those of a claimed Agent. What the Agent may reach
 * is set on the claim page whatever the client asked for, and read from the Agent at each call.
 */
export const mcpScopes = ["offline_access", ...postClaimScopes] as const;

/** A refresh token of an MCP client lasts 30 days unless used; each use rotates it. */
export const mcpRefreshTokenLifetimeSeconds = 30 * 24 * 60 * 60;

/** How long the claim page's choice of registration waits for the consent it is made for. */
export const mcpConsentChoiceSeconds = 60;
