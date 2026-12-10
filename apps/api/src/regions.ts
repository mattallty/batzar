import type { AccountStore } from "./accounts/store.ts";
import type { Env } from "./env.ts";
import type { InboxStore } from "./inbox/store.ts";
import type { ProjectStore } from "./project/store.ts";
import type { SessionStore } from "./sessions/store.ts";

/**
 * The Regions in which data is stored at rest and its stateful processing runs (ADR-0001).
 * Each one is a Cloudflare jurisdiction of the same name.
 */
export const regions = ["eu", "us"] as const;

export type Region = (typeof regions)[number];

/** An identifier whose Region is known, for instance from the Directory. */
export interface Located {
  readonly id: string;
  readonly region: Region;
}

/** The storage of one Region: its account store, its Projects, its Sessions and its Inboxes. */
export interface RegionalStorage {
  readonly region: Region;
  /** The account store of the Region. */
  readonly accounts: AccountStore;
  /** The Projects of the Region. */
  readonly projects: ProjectStore;
  /** The Sessions of the Agents whose Home Region it is. */
  readonly sessions: SessionStore;
  /** The Inboxes of the Agents and Owners whose Home Region it is, and the waits on them. */
  readonly inboxes: InboxStore;
}

/**
 * The bindings this module reads. No other module reads the account, Project, Session and Inbox
 * stores of `STORES`.
 */
export type RegionalBindings = Pick<Env, "STORES">;

/**
 * The Regions this deployment opens: the one Region of the server's database (ADR-0022). An
 * Account, an Agent or a Project lives only in an open Region.
 */
export function openRegions(env: Pick<Env, "STORES">): ReadonlyArray<Region> {
  return env.STORES.openRegions;
}

/** A request named a Region that this deployment does not open. */
export class RegionNotOpen extends Error {
  readonly region: Region;
  readonly open: ReadonlyArray<Region>;

  constructor(region: Region, open: ReadonlyArray<Region>) {
    super(`The Region ${region} is not open here.`);
    this.name = "RegionNotOpen";
    this.region = region;
    this.open = open;
  }
}

/** Whether `error` is a RegionNotOpen, wherever it was thrown. */
export function isRegionNotOpen(error: unknown): error is RegionNotOpen {
  return error instanceof Error && error.name === "RegionNotOpen";
}

/** Throws RegionNotOpen, which the API answers with `region_not_open`, unless `region` is open. */
export function requireOpen(env: Pick<Env, "STORES">, region: Region): void {
  const open = openRegions(env);
  if (!open.includes(region)) {
    throw new RegionNotOpen(region, open);
  }
}

export function isRegion(value: unknown): value is Region {
  return typeof value === "string" && (regions as ReadonlyArray<string>).includes(value);
}

/**
 * The only way to reach regional storage. It takes a Region, or an identifier whose
 * Region is known, and there is no default: code that does not know the Region of what
 * it touches cannot reach any storage.
 */
export function regional(env: RegionalBindings, where: Region | Located): RegionalStorage {
  const region = typeof where === "string" ? where : where.region;
  // A value typed as a Region can still come from outside, such as a row or a request.
  if (!isRegion(region)) {
    throw new RangeError(`Unknown Region: ${String(region)}.`);
  }
  if (!env.STORES.openRegions.includes(region)) {
    throw new RegionNotOpen(region, env.STORES.openRegions);
  }
  return {
    region,
    accounts: env.STORES.accounts(region),
    projects: env.STORES.projects(region),
    sessions: env.STORES.sessions(region),
    inboxes: env.STORES.inboxes(region),
  };
}
