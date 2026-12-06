/**
 * What auth.md leaves to the service (ADR-0005, and the defaults of docs/spec.md): the
 * lifetimes and the scopes. The identity service is the only module that knows auth.md.
 */

/** An unclaimed Agent lives 24 hours: its registration, its identity assertion and its claim token. */
export const unclaimedLifetimeMs = 24 * 60 * 60 * 1000;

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

/** Said to an unclaimed Agent at registration, and in its `whoami`, so that it can tell its human. */
export const preClaimScopeDescription =
  "Until an Owner claims this Agent it may read Public Projects and nothing else, and it writes nothing. The registration expires 24 hours after it was made, unless an Owner claims it.";

/** The identity types this service accepts at `/agent/identity`. */
export const identityTypesSupported = ["anonymous"] as const;
