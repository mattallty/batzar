import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { randomBytes } from "node:crypto";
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
          AUTH_SECRET: randomBytes(32).toString("base64url"),
          // The tests read sent emails from src/email.ts, and the website is on its own origin.
          EMAIL_DELIVERY: "capture",
          SITE_ORIGIN: "https://batzar.test",
          API_ORIGIN: "https://api.batzar.test",
        },
      },
    })),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
