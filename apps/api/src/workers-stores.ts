import { d1Directory } from "./accounts/d1-directory.ts";
import { d1Accounts, regional, regions } from "./regions.ts";
import { workersHealth } from "./routes/health.ts";
import type { Stores } from "./stores.ts";

// The stores of each set of bindings, kept for the life of the isolate.
const made = new WeakMap<object, Stores>();

/**
 * The stores of the Workers runtime: Durable Objects and D1 databases, until the switch to the
 * server (ADR-0022).
 */
export function workersStores(env: Cloudflare.Env): Stores {
  let stores = made.get(env);
  if (stores === undefined) {
    stores = {
      openRegions: regions,
      health: workersHealth(env),
      directory: d1Directory(env.DIRECTORY),
      accounts: (region) => d1Accounts(env, region),
      projects: (region) => regional(env, region).projects,
      sessions: (region) => regional(env, region).sessions,
      inboxes: (region) => regional(env, region).inboxes,
      emailBudget: {
        take: (kind, limit) =>
          env.EMAIL_BUDGET.get(env.EMAIL_BUDGET.idFromName("budget")).take(kind, limit),
      },
      // An expired Session ends at its next call, and its Leases lapse on their own timeout.
      expiredSessionsEndLeases: false,
    };
    made.set(env, stores);
  }
  return stores;
}
