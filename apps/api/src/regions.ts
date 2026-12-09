import { d1AccountStore } from "./accounts/d1.ts";
import type { AccountStore } from "./accounts/store.ts";
import type { ProjectObject } from "./project/object.ts";
import type { AgentObject } from "./sessions/object.ts";
import { agentObjectSessions } from "./sessions/store.ts";
import type { SessionStore } from "./sessions/store.ts";
import type { OwnerObject } from "./inbox/owner-object.ts";
import { objectInboxes } from "./inbox/store.ts";
import type { InboxStore } from "./inbox/store.ts";
import { objectProjects } from "./project/store.ts";
import type { ProjectStore } from "./project/store.ts";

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

/** A namespace of Durable Objects that all belong to one Region. It has no `jurisdiction()`: its Region is set. */
export type RegionalNamespace<T extends Rpc.DurableObjectBranded | undefined> = Pick<
  DurableObjectNamespace<T>,
  "newUniqueId" | "idFromName" | "idFromString" | "get" | "getByName"
>;

/** The Project objects of one Region. */
export type ProjectNamespace = RegionalNamespace<ProjectObject>;

/** The Agent objects of one Region (ADR-0013). */
export type AgentNamespace = RegionalNamespace<AgentObject>;

/** The Owner objects of one Region: the Inbox of each Owner whose Home Region it is. */
export type OwnerNamespace = RegionalNamespace<OwnerObject>;

/** The storage of one Region: its account store, its Projects, its Sessions, and its Agent and Owner objects. */
export interface RegionalStorage {
  readonly region: Region;
  /**
   * The account store of the Region: the server's, or else a D1 database provisioned in the
   * Region's jurisdiction.
   */
  readonly accounts: AccountStore;
  /**
   * The Projects of the Region: the server's, or else the Project objects of the Region's
   * jurisdiction.
   */
  readonly projects: ProjectStore;
  /** The Sessions of the Agents whose Home Region it is: the server's, or else their Agent objects. */
  readonly sessions: SessionStore;
  /** The Inboxes of the Agents and Owners whose Home Region it is, and the waits on them. */
  readonly inboxes: InboxStore;
  /** The Agent objects of the Region, one per Agent whose Home Region it is: their Inbox. */
  readonly agents: AgentNamespace;
  /** The Owner objects of the Region, one per Owner whose Home Region it is: their Inbox. */
  readonly owners: OwnerNamespace;
  /**
   * `jurisdiction` once deployed. `emulated` only under workerd, which runs `wrangler dev` and
   * the tests and has no jurisdictions: then nothing is placed anywhere.
   */
  readonly placement: "jurisdiction" | "emulated";
}

/**
 * The bindings this module reads. No other module reads `ACCOUNTS_EU`, `ACCOUNTS_US`, `PROJECTS`
 * `AGENTS` or `OWNERS`, nor the account, Project, Session and Inbox stores of `STORES`.
 */
export interface RegionalBindings extends Pick<
  Cloudflare.Env,
  "ACCOUNTS_EU" | "ACCOUNTS_US" | "STORES"
> {
  /** The whole namespace, of which each Region uses its own jurisdiction. */
  readonly PROJECTS: ProjectNamespace & { jurisdiction(jurisdiction: Region): ProjectNamespace };
  readonly AGENTS: AgentNamespace & { jurisdiction(jurisdiction: Region): AgentNamespace };
  readonly OWNERS: OwnerNamespace & { jurisdiction(jurisdiction: Region): OwnerNamespace };
}

/** The account store of a Region on the Workers runtime: its D1 database. */
export function d1Accounts(
  env: Pick<RegionalBindings, "ACCOUNTS_EU" | "ACCOUNTS_US">,
  region: Region,
): AccountStore {
  return d1AccountStore(region === "eu" ? env.ACCOUNTS_EU : env.ACCOUNTS_US, region);
}

/**
 * The Regions this deployment opens: both on the Workers runtime; on the server, the one Region of
 * its database (ADR-0022). An Account, an Agent or a Project lives only in an open Region.
 */
export function openRegions(env: Pick<Cloudflare.Env, "STORES">): ReadonlyArray<Region> {
  return env.STORES?.openRegions ?? regions;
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
export function requireOpen(env: Pick<Cloudflare.Env, "STORES">, region: Region): void {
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
  if (env.STORES !== undefined && !env.STORES.openRegions.includes(region)) {
    throw new RegionNotOpen(region, env.STORES.openRegions);
  }
  if (env.STORES !== undefined) {
    // On the server, whose namespaces of objects throw when read until their stores move: they
    // are read only by what uses them.
    return {
      region,
      accounts: env.STORES.accounts(region),
      projects: env.STORES.projects(region),
      sessions: env.STORES.sessions(region),
      inboxes: env.STORES.inboxes(region),
      get agents() {
        return env.AGENTS.jurisdiction(region);
      },
      get owners() {
        return env.OWNERS.jurisdiction(region);
      },
      placement: "jurisdiction",
    };
  }
  const agents = placed(env.AGENTS, region);
  const owners = placed(env.OWNERS, region).namespace;
  return {
    region,
    accounts: d1Accounts(env, region),
    projects: objectProjects(placed(env.PROJECTS, region).namespace),
    sessions: agentObjectSessions(agents.namespace),
    inboxes: objectInboxes(agents.namespace, owners),
    agents: agents.namespace,
    owners,
    placement: agents.placement,
  };
}

/**
 * The Project objects of a Region, on the Workers runtime. Only the stores of the Workers runtime
 * and the tests of its objects reach them: everything else reaches a Project through `regional()`.
 */
export function projectObjects(
  env: Pick<RegionalBindings, "PROJECTS">,
  region: Region,
): ProjectNamespace {
  return placed(env.PROJECTS, region).namespace;
}

/** The objects of one Region, and whether they are placed in its jurisdiction or emulated. */
interface Placed<T extends Rpc.DurableObjectBranded | undefined> {
  readonly namespace: RegionalNamespace<T>;
  readonly placement: RegionalStorage["placement"];
}

/** The objects of `namespace` in the jurisdiction of `region`, or under workerd, emulated. */
function placed<T extends Rpc.DurableObjectBranded | undefined>(
  namespace: RegionalNamespace<T> & { jurisdiction(jurisdiction: Region): RegionalNamespace<T> },
  region: Region,
): Placed<T> {
  try {
    return { namespace: namespace.jurisdiction(region), placement: "jurisdiction" };
  } catch (error) {
    if (!(error instanceof Error) || error.message !== workerdHasNoJurisdictions) {
      throw error;
    }
    return { namespace: emulatedJurisdiction(namespace, region), placement: "emulated" };
  }
}

/**
 * What workerd throws on `jurisdiction()`. Only this exact error falls back to emulation, so a
 * deployed Worker, where `jurisdiction()` works, can never emulate: there is no switch to flip.
 */
const workerdHasNoJurisdictions = "Jurisdiction restrictions are not implemented in workerd.";

/**
 * Under workerd, each Region gets its own names inside the one namespace, so that the same
 * name in two Regions still reaches two objects, but nothing is placed anywhere and
 * `ctx.id.jurisdiction` is `undefined`.
 */
function emulatedJurisdiction<T extends Rpc.DurableObjectBranded | undefined>(
  namespace: RegionalNamespace<T>,
  region: Region,
): RegionalNamespace<T> {
  return {
    newUniqueId: () => namespace.newUniqueId(),
    idFromName: (name) => namespace.idFromName(`${region}:${name}`),
    idFromString: (id) => namespace.idFromString(id),
    get: (id, options) => namespace.get(id, options),
    getByName: (name, options) => namespace.getByName(`${region}:${name}`, options),
  };
}
