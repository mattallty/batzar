import type { AccountStore } from "./accounts/store.ts";
import type { DirectoryStore } from "./directory.ts";
import type { InboxStore } from "./inbox/store.ts";
import type { EmailKind } from "./email.ts";
import type { ProjectStore } from "./project/store.ts";
import type { Region } from "./regions.ts";
import type { SessionStore } from "./sessions/store.ts";
import { workersStores } from "./workers-stores.ts";

/**
 * Where the API keeps its state, store by store (ADR-0022). Each store has one interface and two
 * implementations until the switch to the server: the Durable Objects and D1 databases behind
 * the Workers entry point (src/index.ts), and PostgreSQL behind the Node.js entry point
 * (src/server/). A store moves to PostgreSQL in a slice of its own, with the same tests; until it
 * has, the Node.js entry point gives a stand-in for it, or reaches it through the bindings of the
 * Workers runtime, which it does not have, and the operations that need it fail there.
 */
export interface Stores {
  /** The Regions whose data these stores hold: the others are refused (src/regions.ts). */
  readonly openRegions: ReadonlyArray<Region>;
  readonly health: HealthStore;
  /** The global Directory (ADR-0001). */
  readonly directory: DirectoryStore;
  /** The account store of a Region; only `regional()` asks for it (src/regions.ts). */
  accounts(region: Region): AccountStore;
  /** The Projects of a Region; only `regional()` asks for them (src/regions.ts). */
  projects(region: Region): ProjectStore;
  /** The Sessions of a Region's Agents; only `regional()` asks for them (src/regions.ts). */
  sessions(region: Region): SessionStore;
  /** The Inboxes of a Region's Agents and Owners; only `regional()` asks for them (src/regions.ts). */
  inboxes(region: Region): InboxStore;
  /** The emails sent over the last 24 hours, for the whole deployment (src/email.ts). */
  readonly emailBudget: EmailBudgetStore;
  /**
   * Whether a Session that expires ends its Leases at its deadline (ADR-0023), which lets a
   * Project's Lease timeout exceed the Session inactivity timeout (src/limits.ts, `ceilingOf`).
   */
  readonly expiredSessionsEndLeases: boolean;
}

/** The count of the emails sent over the last 24 hours, per kind, in hourly buckets. */
export interface EmailBudgetStore {
  /** Counts one email of `kind` and says yes, unless `limit` went out in the last 24 hours. */
  take(kind: EmailKind, limit: number): Promise<boolean>;
}

/**
 * The stores of a deployment: those the Node.js entry point gives with its bindings, as `STORES`,
 * or else those of the Workers runtime's bindings.
 */
export function storesOf(env: Cloudflare.Env): Stores {
  return env.STORES ?? workersStores(env);
}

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
