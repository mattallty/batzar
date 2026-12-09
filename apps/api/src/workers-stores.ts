import { d1Directory } from "./accounts/d1-directory.ts";
import { regional } from "./regions.ts";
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
      health: workersHealth(env),
      directory: d1Directory(env.DIRECTORY),
      accounts: (region) => regional(env, region).accounts,
    };
    made.set(env, stores);
  }
  return stores;
}
