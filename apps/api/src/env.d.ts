// Bindings the Worker reads but no environment of wrangler.jsonc sets.
declare global {
  namespace Cloudflare {
    interface Env {
      /**
       * Lower write quotas, as `<agent>/<owner>`, for the tests of the quotas only (vite.config.ts),
       * so that they reach a quota in a few writes. Unset everywhere else: the defaults apply.
       */
      WRITE_QUOTAS?: string;
      /**
       * A shorter time limit for an execution of code mode, in milliseconds, for its tests only
       * (vite.config.ts), so that they reach it quickly. Unset everywhere else (ADR-0017).
       */
      CODE_MODE_TIME_LIMIT_MS?: string;
    }
  }
}

export {};
