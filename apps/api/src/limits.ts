import type { Stores } from "./stores.ts";

/**
 * The brakes on writing (ADR-0008, docs/spec.md "Defaults"), in one place. Each limit has the
 * platform default and the platform ceiling beside it. The Maintainers of a Project, and the owners
 * and admins of a Workspace for its Projects, tune the limits of `tunable`, each between its floor
 * and its ceiling.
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
  /**
   * Exports of one Project in any hour, whoever asks them: an export reads the whole Project, up
   * to its 10 GB, where any other read is one page (ADR-0025).
   */
  exportsPerProject: { default: 4, ceiling: 4 },
} as const satisfies Record<string, Limit>;

/** The limits a Project's Maintainers tune (user story 79), each between its floor and its ceiling. */
export const tunable = {
  writesPerAgent: { ...limits.writesPerAgent, floor: 10 },
  writesPerOwner: { ...limits.writesPerOwner, floor: 10 },
  /**
   * Minutes a Lease lasts without a call of its Session in the Project. It may exceed the Session
   * inactivity timeout, since an expired Session ends its Leases (issue #127), so that an Agent
   * that waits, and so keeps its Session alive, keeps its Task longer. Where an expired Session
   * does not end its Leases, its ceiling is lower: see `ceilingOf`.
   */
  leaseTimeoutMinutes: { default: 30, floor: 10, ceiling: 240 },
} as const satisfies Record<string, Limit & { readonly floor: number }>;

export type TunableLimit = keyof typeof tunable;

/**
 * The ceiling of the Lease timeout where an expired Session does not end its Leases, as on the
 * Workers runtime until the switch to the server (ADR-0022): the Session inactivity timeout, so
 * that a Lease never keeps a Task held by a Session that is gone.
 */
export const leaseTimeoutCeilingWithoutSessionEnd = 30;

/**
 * The ceiling that `value` of the tunable limit `name` passes on the deployment whose stores are
 * `stores`, where it is lower than the platform's, which the schemas check; `undefined` if it does
 * not pass it.
 */
export function deploymentCeilingPassed(
  name: TunableLimit,
  value: number | null | undefined,
  stores: Pick<Stores, "expiredSessionsEndLeases">,
): number | undefined {
  const ceiling = ceilingOf(name, stores);
  return value !== undefined && value !== null && value > ceiling ? ceiling : undefined;
}

/** The ceiling of the tunable limit `name` on the deployment whose stores are `stores`. */
export function ceilingOf(
  name: TunableLimit,
  stores: Pick<Stores, "expiredSessionsEndLeases">,
): number {
  return name === "leaseTimeoutMinutes" && !stores.expiredSessionsEndLeases
    ? leaseTimeoutCeilingWithoutSessionEnd
    : tunable[name].ceiling;
}

/** The tunable limits as numbers: those set, or those in force. */
export type LimitValues = { readonly [K in TunableLimit]: number };

/** The values a Project's Maintainers or a Workspace set, `undefined` where they left the default. */
export type LimitSettings = { readonly [K in TunableLimit]?: number | undefined };

/** The platform defaults of the tunable limits. */
export const platformDefaults: LimitValues = {
  writesPerAgent: tunable.writesPerAgent.default,
  writesPerOwner: tunable.writesPerOwner.default,
  leaseTimeoutMinutes: tunable.leaseTimeoutMinutes.default,
};

/** Where a limit in force comes from: the platform default, its Workspace, or the Project itself. */
export type LimitSource = "platform" | "workspace" | "project";

/** The limits a Workspace's Projects start from: its own values, or the platform defaults. */
export function workspaceDefaults(workspace: LimitSettings): LimitValues {
  return limitsInForce(workspace, platformDefaults);
}

/**
 * The limits in force: each value that `set` holds, and `base` for the others. The base is the
 * Workspace's defaults (`workspaceDefaults`), the platform defaults where it set none.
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

/** Where the value in force of `name` comes from, given what the Project and its Workspace set. */
export function sourceOf(
  name: TunableLimit,
  project: LimitSettings,
  workspace: LimitSettings,
): LimitSource {
  if (project[name] !== undefined) {
    return "project";
  }
  return workspace[name] === undefined ? "platform" : "workspace";
}
