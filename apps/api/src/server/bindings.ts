import type { Stores } from "../stores.ts";
import type { ApiSettings } from "./config.ts";

/**
 * What the server gives the API in place of the Worker's bindings: its settings, its stores, and
 * stand-ins for the rate limiters at the edge. Every other binding is of a store that has not
 * moved to PostgreSQL yet (src/server/stores.ts): reading one throws, and the operation answers 500.
 */

/**
 * A rate limiter that lets every call through. The limits move to the server in their own slice
 * (#168), each process counting its share (ADR-0022); until then the server does not limit.
 */
const unlimited: RateLimit = {
  limit: () => Promise.resolve({ success: true }),
};

/** A binding or a store that the server does not have, used by an operation whose store has not moved. */
export class NotOnTheServer extends Error {
  constructor(what: string) {
    super(`${what} is of the Workers runtime: its store has not moved to the server.`);
    this.name = "NotOnTheServer";
  }
}

const bindingName = /^[A-Z][A-Z0-9_]*$/;

/** The bindings of the API on the server. */
export function serverBindings(settings: ApiSettings, stores: Stores): Cloudflare.Env {
  const given = {
    ...settings,
    STORES: stores,
    API_TOKEN_RATE_LIMIT: unlimited,
    API_NETWORK_RATE_LIMIT: unlimited,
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
