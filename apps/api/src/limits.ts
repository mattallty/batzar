/**
 * The brakes on writing (ADR-0008, docs/spec.md "Defaults"), in one place. Each limit has the
 * default that applies today and the platform ceiling beside it: a Workspace or a Project may
 * tune a limit later, never above its ceiling.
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
