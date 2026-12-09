import type { CounterStore } from "../accounts/store.ts";
import { limits } from "../limits.ts";
import { authSecret, keyedHash } from "../owners/signing.ts";

/**
 * The rate limiters of the server, in place of the Worker's rate limiting bindings (ADR-0022).
 * Their numbers are those that `wrangler.jsonc` gives the bindings: a number of calls per key in a
 * window of a minute, counted from the window's first call.
 */

/** How long a window of every limiter lasts: the `period` that wrangler.jsonc gives each binding. */
export const windowMs = 60_000;

/** The calls a minute that the limiters of registrations and of sign-in codes allow, as wrangler.jsonc says. */
export const rareLimits = {
  REGISTRATION_RATE_LIMIT: 5,
  CODE_EMAIL_RATE_LIMIT: 3,
  CODE_NETWORK_RATE_LIMIT: 10,
} as const;

export type RareLimit = keyof typeof rareLimits;

/**
 * A coarse limit on calls, per access token or per network address, counted in this process's
 * memory. Each process of the server allows its share of the limit, which is as approximate as the
 * bindings it replaces: a caller whose calls are spread over the processes meets the whole limit.
 */
export function inMemory(limit: number, processes: number): RateLimit {
  const share = Math.max(1, Math.ceil(limit / processes));
  const windows = new Map<string, { calls: number; endsAt: number }>();
  let nextSweep = 0;
  return {
    limit({ key }) {
      const now = Date.now();
      // The windows that ended are forgotten once a window, so that the map holds only callers of
      // the last minute.
      if (now >= nextSweep) {
        for (const [each, window] of windows) {
          if (window.endsAt <= now) {
            windows.delete(each);
          }
        }
        nextSweep = now + windowMs;
      }
      const window = windows.get(key);
      if (window === undefined || window.endsAt <= now) {
        windows.set(key, { calls: 1, endsAt: now + windowMs });
        return Promise.resolve({ success: true });
      }
      window.calls += 1;
      return Promise.resolve({ success: window.calls <= share });
    },
  };
}

/**
 * A limit on registrations or on sign-in codes, rare and sensitive, counted in PostgreSQL for every
 * process at once. Its key, a network address or an email address's keyed hash, is stored only as
 * a keyed hash of its own, and only for its window: the purges delete the counters that ended.
 */
export function inDatabase(
  counters: () => CounterStore,
  name: RareLimit,
  settings: Pick<Cloudflare.Env, "AUTH_SECRET">,
): RateLimit {
  return {
    async limit({ key }) {
      const now = Date.now();
      const hash = await keyedHash(authSecret(settings), key);
      const identifier = `rate:${name}:${hash.slice(0, 32)}`;
      const calls = await counters().add(identifier, now, now + windowMs);
      return { success: calls <= rareLimits[name] };
    },
  };
}

/** The coarse limits of the API at its edge, as src/limits.ts holds them. */
export const coarseLimits = {
  API_TOKEN_RATE_LIMIT: limits.requestsPerToken.ceiling,
  API_NETWORK_RATE_LIMIT: limits.requestsPerAddress.ceiling,
} as const;
