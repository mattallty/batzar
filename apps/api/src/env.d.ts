import type { Stores } from "./stores.ts";

// What the Worker reads from its bindings although no environment of wrangler.jsonc sets it.
declare global {
  namespace Cloudflare {
    interface Env {
      /**
       * The stores of the server, on PostgreSQL, which the Node.js entry point gives with its
       * bindings (src/server/bindings.ts). The Workers runtime has none: its stores are those of
       * its bindings (src/workers-stores.ts).
       */
      readonly STORES?: Stores;
      /**
       * Where the server sends email through the REST API of Email Service (ADR-0022): the
       * Cloudflare account that holds the sending domain, and an API token of it allowed to send.
       * The Workers runtime sends through its `EMAIL` binding instead.
       */
      readonly EMAIL_ACCOUNT_ID?: string;
      readonly EMAIL_API_TOKEN?: string;
      /**
       * The secret the website sends with its calls, which lets the API trust the visitor's
       * address the website passes on (src/caller-address.ts). Unset, no call is trusted so.
       */
      readonly SITE_SECRET?: string;
    }
  }
}
