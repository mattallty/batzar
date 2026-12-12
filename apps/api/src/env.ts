import type { Stores } from "./stores.ts";

/**
 * What the API reads from its deployment: the settings of the server (src/server/config.ts), its
 * stores on PostgreSQL and its rate limiters (src/server/bindings.ts). Hono gives them to every
 * route as `c.env`.
 */
export interface Env {
  /** The origin of the website, where Owners sign in. */
  readonly SITE_ORIGIN: string;
  /** The origin of the API itself, which its tokens and documents name. */
  readonly API_ORIGIN: string;
  /** Whether email goes out (`send`), is printed (`log`) or is kept for the tests (`capture`). */
  readonly EMAIL_DELIVERY: string;
  /** How many emails the deployment sends in 24 hours, as text (src/email.ts). */
  readonly EMAIL_DAILY_CAP: string;
  /** The keys of the Turnstile widget that guards Owner sign-in. */
  readonly TURNSTILE_SITE_KEY?: string;
  readonly TURNSTILE_SECRET_KEY?: string;
  /** The private key that signs the identity service's tokens (ADR-0005, ADR-0029). */
  readonly TOKEN_SIGNING_KEY?: string;
  /** The secret that signs the cookies of Owner sign-in (ADR-0012). */
  readonly AUTH_SECRET?: string;
  /**
   * Where the server sends email through the REST API of Email Service (ADR-0022): the
   * Cloudflare account that holds the sending domain, and an API token of it allowed to send.
   */
  readonly EMAIL_ACCOUNT_ID?: string;
  readonly EMAIL_API_TOKEN?: string;
  /**
   * The secret the website sends with its calls, which lets the API trust the visitor's
   * address the website passes on (src/caller-address.ts). Unset, no call is trusted so.
   */
  readonly SITE_SECRET?: string;
  /**
   * The Owners who run the service, the Operators (ADR-0033): their identifiers, separated by
   * commas or spaces (src/owners/waitlist.ts). Empty or unset, there is none.
   */
  readonly OPERATOR_OWNER_IDS?: string;
  /**
   * The OAuth applications with which Owners sign in with GitHub and Google (ADR-0032): a client
   * identifier and its secret for each. A provider whose two settings are not both set is not
   * offered (src/owners/providers.ts).
   */
  readonly OAUTH_GITHUB_CLIENT_ID?: string;
  readonly OAUTH_GITHUB_CLIENT_SECRET?: string;
  readonly OAUTH_GOOGLE_CLIENT_ID?: string;
  readonly OAUTH_GOOGLE_CLIENT_SECRET?: string;
  /** The stores of the server, on PostgreSQL (src/server/stores.ts). */
  readonly STORES: Stores;
  /** The coarse limits on calls, per access token or session, and per network address (src/limits.ts). */
  readonly API_TOKEN_RATE_LIMIT: RateLimit;
  readonly API_NETWORK_RATE_LIMIT: RateLimit;
  /** The limits on registrations and on sign-in codes (src/server/rate-limits.ts). */
  readonly REGISTRATION_RATE_LIMIT: RateLimit;
  readonly CODE_EMAIL_RATE_LIMIT: RateLimit;
  readonly CODE_NETWORK_RATE_LIMIT: RateLimit;
}

/** A limit on calls per key, in windows of a minute (src/server/rate-limits.ts). */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** The bindings a module needs to reach the stores, and nothing else. */
export type StoreBindings = Pick<Env, "STORES">;
