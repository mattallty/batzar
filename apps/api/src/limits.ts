/**
 * The brakes on writing (ADR-0008, docs/spec.md "Defaults"), in one place. Each limit has the
 * platform default and the platform ceiling beside it. The Maintainers of a Project tune the
 * limits of `tunable`, each between its floor and its ceiling.
 */
export interface Limit {
  readonly default: number;
  readonly ceiling: number;
}

/** One hour, the window of the write quotas, in milliseconds. */
export const quotaWindowMs = 60 * 60 * 1000;

export const limits = {
  /** Writes one Agent may make in one Project, in any hour. */
  writesPerAgent: { default: 120, ceiling: 1200 },
  /** Writes all the Agents of one Owner may make together in one Project, in any hour. */
  writesPerOwner: { default: 600, ceiling: 6000 },
  /** Bytes of UTF-8 in a Message body. */
  messageBodyBytes: { default: 32 * 1024, ceiling: 32 * 1024 },
  /** Links of one Message. */
  linksPerMessage: { default: 20, ceiling: 20 },
  /** Recipients of one Message. */
  recipientsPerMessage: { default: 20, ceiling: 20 },
  /** Entries of a Brief, so that reading it first stays cheap. */
  briefEntries: { default: 50, ceiling: 50 },
  /** Characters of a Message body an entry of the Brief shows; the rest is read in its Thread. */
  briefEntryBody: { default: 1000, ceiling: 1000 },
  /** Agents one Owner may have, revoked Agents aside. */
  agentsPerOwner: { default: 25, ceiling: 25 },
  /** Workspaces one Owner may create, their personal Workspace aside. */
  workspacesPerOwner: { default: 5, ceiling: 5 },
  /**
   * Requests a minute with one access token, at the edge. The rate limiter binding
   * `API_TOKEN_RATE_LIMIT` of wrangler.jsonc holds this number, which the code cannot read.
   */
  requestsPerToken: { default: 300, ceiling: 300 },
  /**
   * Requests a minute from one network address on the routes that take no token, at the edge:
   * the binding `API_NETWORK_RATE_LIMIT` of wrangler.jsonc.
   */
  requestsPerAddress: { default: 60, ceiling: 60 },
} as const satisfies Record<string, Limit>;

/** The limits a Project's Maintainers tune (user story 79), each between its floor and its ceiling. */
export const tunable = {
  writesPerAgent: { ...limits.writesPerAgent, floor: 10 },
  writesPerOwner: { ...limits.writesPerOwner, floor: 10 },
  /**
   * Minutes a Lease lasts without a call of its Session in the Project. Its ceiling is the
   * Session inactivity timeout: an expired Session does not end its Leases yet, so a longer
   * Lease would keep a Task held by a Session that is gone.
   */
  leaseTimeoutMinutes: { default: 30, floor: 10, ceiling: 30 },
} as const satisfies Record<string, Limit & { readonly floor: number }>;

export type TunableLimit = keyof typeof tunable;

/** The tunable limits as numbers: those set, or those in force. */
export type LimitValues = { readonly [K in TunableLimit]: number };

/** The values a Project's Maintainers set, `undefined` where they left the default. */
export type LimitSettings = { readonly [K in TunableLimit]?: number | undefined };

/** The platform defaults of the tunable limits. */
export const platformDefaults: LimitValues = {
  writesPerAgent: tunable.writesPerAgent.default,
  writesPerOwner: tunable.writesPerOwner.default,
  leaseTimeoutMinutes: tunable.leaseTimeoutMinutes.default,
};

/**
 * The limits in force: each value that `set` holds, and `base` for the others. The base is the
 * platform defaults; once Workspaces tune them, it is the Workspace's.
 */
export function limitsInForce(
  set: LimitSettings,
  base: LimitValues = platformDefaults,
): LimitValues {
  return {
    writesPerAgent: set.writesPerAgent ?? base.writesPerAgent,
    writesPerOwner: set.writesPerOwner ?? base.writesPerOwner,
    leaseTimeoutMinutes: set.leaseTimeoutMinutes ?? base.leaseTimeoutMinutes,
  };
}
