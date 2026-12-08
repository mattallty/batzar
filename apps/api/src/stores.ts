import type { Region } from "./regions.ts";

/**
 * Where the API keeps its state, store by store (ADR-0022). Each store has one interface and two
 * implementations until the switch to the server: the Durable Objects and D1 databases behind
 * the Workers entry point (src/index.ts), and PostgreSQL behind the Node.js entry point
 * (src/server/). A store moves to PostgreSQL in a slice of its own, with the same tests; until it
 * has, the Node.js entry point reaches it through the bindings of the Workers runtime, which it
 * does not have, and the operations that need it fail there.
 */
export interface Stores {
  readonly health: HealthStore;
}

/** The stores of a deployment, from its bindings. */
export type StoresOf = (env: Cloudflare.Env) => Stores;

/** Whether a part of the storage answers. */
export type PartStatus = "ok" | "unavailable";

/** The parts of a Region's storage that the health operation probes. */
export interface RegionProbe {
  account_store: PartStatus;
  project_object: PartStatus;
}

/** Probes the storage of each Region, for `GET /v1/health`. */
export interface HealthStore {
  probe(region: Region): Promise<RegionProbe>;
}
