import type { Stores } from "../stores.ts";
import type { ApiSettings } from "./config.ts";
import { coarseLimits, inDatabase, inMemory } from "./rate-limits.ts";
import { serverRegion } from "./stores.ts";

/**
 * What the server gives the API in place of the Worker's bindings: its settings, its stores, and
 * its rate limiters (src/server/rate-limits.ts). Every other binding is of a store that has not
 * moved to PostgreSQL yet (src/server/stores.ts): reading one throws, and the operation answers 500.
 */

/** A binding or a store that the server does not have, used by an operation whose store has not moved. */
export class NotOnTheServer extends Error {
  constructor(what: string) {
    super(`${what} is of the Workers runtime: its store has not moved to the server.`);
    this.name = "NotOnTheServer";
  }
}

const bindingName = /^[A-Z][A-Z0-9_]*$/;

/** The bindings of the API on the server. */
export function serverBindings(
  settings: ApiSettings,
  stores: Stores,
  processes: number,
): Cloudflare.Env {
  // The limits on registrations and codes are counted in the account store of the server's Region.
  const counters = () => stores.accounts(serverRegion).counters;
  const given = {
    // The settings a deployment may leave out read as unset, as on the Workers runtime.
    EMAIL_ACCOUNT_ID: undefined,
    EMAIL_API_TOKEN: undefined,
    SITE_SECRET: undefined,
    ...settings,
    STORES: stores,
    API_TOKEN_RATE_LIMIT: inMemory(coarseLimits.API_TOKEN_RATE_LIMIT, processes),
    API_NETWORK_RATE_LIMIT: inMemory(coarseLimits.API_NETWORK_RATE_LIMIT, processes),
    REGISTRATION_RATE_LIMIT: inDatabase(counters, "REGISTRATION_RATE_LIMIT", settings),
    CODE_EMAIL_RATE_LIMIT: inDatabase(counters, "CODE_EMAIL_RATE_LIMIT", settings),
    CODE_NETWORK_RATE_LIMIT: inDatabase(counters, "CODE_NETWORK_RATE_LIMIT", settings),
  } satisfies Partial<Cloudflare.Env>;
  const isGiven = (name: string): name is keyof typeof given => Object.hasOwn(given, name);
  const bindings = new Proxy(given, {
    get(target, property) {
      if (typeof property !== "string") {
        return undefined;
      }
      if (isGiven(property)) {
        return target[property];
      }
      // A binding's name is in capitals; anything else, such as `then`, is no binding.
      if (bindingName.test(property)) {
        throw new NotOnTheServer(`The binding ${property}`);
      }
      return undefined;
    },
  });
  // The bindings that are missing throw when read, as the Proxy above says.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return bindings as Cloudflare.Env;
}
