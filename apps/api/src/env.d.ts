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
    }
  }
}
