import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";
import { newSigningKey } from "./scripts/signing-key.ts";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Read in Node.js and applied inside the Workers runtime by `test/apply-migrations.ts`.
        bindings: {
          ACCOUNT_MIGRATIONS: await readD1Migrations("./migrations/accounts"),
          DIRECTORY_MIGRATIONS: await readD1Migrations("./migrations/directory"),
          // Fresh keys for every run: the tests never see a key that is used anywhere else.
          TOKEN_SIGNING_KEY_EU: newSigningKey("eu"),
          TOKEN_SIGNING_KEY_US: newSigningKey("us"),
        },
      },
    })),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
