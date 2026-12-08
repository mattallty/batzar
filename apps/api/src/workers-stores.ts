import { workersHealth } from "./routes/health.ts";
import type { StoresOf } from "./stores.ts";

/**
 * The stores of the Workers runtime: Durable Objects and D1 databases, until the switch to the
 * server (ADR-0022).
 */
export const workersStores: StoresOf = (env) => ({ health: workersHealth(env) });
