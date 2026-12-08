import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { randomBytes } from "node:crypto";
import { defineConfig } from "vite-plus";
import { newSigningKey } from "./scripts/signing-key.ts";

/** The Workers runtime of the tests, with `extra` bindings on top of those every test has. */
function workers(extra: Record<string, string> = {}) {
  return cloudflareTest(async () => ({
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
        // The tests of code mode reach its time limit in two seconds (src/mcp/code/limits.ts).
        CODE_MODE_TIME_LIMIT_MS: "2000",
        ...extra,
      },
    },
  }));
}

const setupFiles = ["./test/apply-migrations.ts"];

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [workers()],
        test: {
          name: "api",
          include: ["test/**/*.test.ts"],
          exclude: ["test/brakes.test.ts", "test/mcp-code-brakes.test.ts"],
          setupFiles,
        },
      },
      // The tests of the write quotas reach them in a few writes: 3 per Agent, 5 per Owner.
      {
        plugins: [workers({ WRITE_QUOTAS: "3/5" })],
        test: {
          name: "brakes",
          include: ["test/brakes.test.ts", "test/mcp-code-brakes.test.ts"],
          setupFiles,
        },
      },
    ],
  },
});
