// Bindings the Worker reads but no environment of wrangler.jsonc sets.
declare global {
  namespace Cloudflare {
    interface Env {
      /**
       * A shorter time limit for an execution of code mode, in milliseconds, for its tests only
       * (vite.config.ts), so that they reach it quickly. Unset everywhere else (ADR-0017).
       */
      CODE_MODE_TIME_LIMIT_MS?: string;
    }
  }
}

export {};
