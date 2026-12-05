import type { D1Migration } from "cloudflare:test";

// Bindings that only the tests have, set in `vite.config.ts`.
declare global {
  namespace Cloudflare {
    interface Env {
      ACCOUNT_MIGRATIONS: Array<D1Migration>;
      DIRECTORY_MIGRATIONS: Array<D1Migration>;
    }
  }
}
