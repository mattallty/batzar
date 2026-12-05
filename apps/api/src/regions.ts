import type { ProjectObject } from "./project/object.ts";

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

/** A namespace of Project objects that all belong to one Region. It has no `jurisdiction()`: its Region is set. */
export type ProjectNamespace = Pick<
  DurableObjectNamespace<ProjectObject>,
  "newUniqueId" | "idFromName" | "idFromString" | "get" | "getByName"
>;

/** The storage of one Region: its account store and its Project objects. */
export interface RegionalStorage {
  readonly region: Region;
  /** The account store of the Region, a D1 database provisioned in its jurisdiction. */
  readonly accounts: D1Database;
  /** The Project objects of the Region: every object this namespace reaches is in its jurisdiction. */
  readonly projects: ProjectNamespace;
  /**
   * `jurisdiction` once deployed. `emulated` only under workerd, which runs `wrangler dev` and
   * the tests and has no jurisdictions: then nothing is placed anywhere.
   */
  readonly placement: "jurisdiction" | "emulated";
}

/** The bindings this module reads. No other module reads `ACCOUNTS_EU`, `ACCOUNTS_US` or `PROJECTS`. */
export interface RegionalBindings extends Pick<Cloudflare.Env, "ACCOUNTS_EU" | "ACCOUNTS_US"> {
  /** The whole namespace, of which each Region uses its own jurisdiction. */
  readonly PROJECTS: ProjectNamespace & { jurisdiction(jurisdiction: Region): ProjectNamespace };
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
  const accounts = region === "eu" ? env.ACCOUNTS_EU : env.ACCOUNTS_US;
  try {
    return {
      region,
      accounts,
      projects: env.PROJECTS.jurisdiction(region),
      placement: "jurisdiction",
    };
  } catch (error) {
    if (!(error instanceof Error) || error.message !== workerdHasNoJurisdictions) {
      throw error;
    }
    return {
      region,
      accounts,
      projects: emulatedJurisdiction(env.PROJECTS, region),
      placement: "emulated",
    };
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
function emulatedJurisdiction(namespace: ProjectNamespace, region: Region): ProjectNamespace {
  return {
    newUniqueId: () => namespace.newUniqueId(),
    idFromName: (name) => namespace.idFromName(`${region}:${name}`),
    idFromString: (id) => namespace.idFromString(id),
    get: (id, options) => namespace.get(id, options),
    getByName: (name, options) => namespace.getByName(`${region}:${name}`, options),
  };
}
