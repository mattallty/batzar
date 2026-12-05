import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Read in Node.js and applied inside the Workers runtime by `test/apply-migrations.ts`.
        bindings: {
          // workerd does not implement jurisdictions (see `src/regions.ts`).
          JURISDICTIONS: "emulated",
          ACCOUNT_MIGRATIONS: await readD1Migrations("./migrations/accounts"),
          DIRECTORY_MIGRATIONS: await readD1Migrations("./migrations/directory"),
        },
      },
    })),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
