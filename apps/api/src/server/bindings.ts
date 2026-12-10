import type { Env } from "../env.ts";
import type { Stores } from "../stores.ts";
import type { ApiSettings } from "./config.ts";
import { coarseLimits, inDatabase, inMemory } from "./rate-limits.ts";
import { serverRegion } from "./stores.ts";

/** What the server gives the API as `c.env`: its settings, its stores and its rate limiters. */
export function serverBindings(settings: ApiSettings, stores: Stores, processes: number): Env {
  // The limits on registrations and codes are counted in the account store of the server's Region.
  const counters = () => stores.accounts(serverRegion).counters;
  return {
    ...settings,
    STORES: stores,
    API_TOKEN_RATE_LIMIT: inMemory(coarseLimits.API_TOKEN_RATE_LIMIT, processes),
    API_NETWORK_RATE_LIMIT: inMemory(coarseLimits.API_NETWORK_RATE_LIMIT, processes),
    REGISTRATION_RATE_LIMIT: inDatabase(counters, "REGISTRATION_RATE_LIMIT", settings),
    CODE_EMAIL_RATE_LIMIT: inDatabase(counters, "CODE_EMAIL_RATE_LIMIT", settings),
    CODE_NETWORK_RATE_LIMIT: inDatabase(counters, "CODE_NETWORK_RATE_LIMIT", settings),
  };
}
