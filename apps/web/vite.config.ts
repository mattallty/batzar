import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

// The website's tests: the Worker through `tests/site.test.ts`, and the components of the design
// system rendered in a DOM (`tests/components.test.tsx`). `@/` is the alias of `tsconfig.json`.
export default defineConfig({
  resolve: { alias: { "@/": fileURLToPath(new URL("src/", import.meta.url)) } },
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
    // Each suite of `site.test.ts` builds the site before its tests, which takes about ten
    // seconds on a CI runner: past the default of 10 s for a hook.
    hookTimeout: 120_000,
  },
});
