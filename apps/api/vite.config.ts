import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { defineConfig } from "vite-plus";
import { newSigningKey } from "./scripts/signing-key.ts";
import { testDatabaseUrl, testDatabaseVariable } from "./test/harness/node/database.ts";

/** The Workers runtime of the tests, with `extra` bindings on top of those every test has. */
function workers(extra: Record<string, string> = {}) {
  return cloudflareTest(async () => ({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: {
      // Read in Node.js and applied inside the Workers runtime by the harness (test/harness/).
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
        ...extra,
      },
    },
  }));
}

// The harness readies the storage and the clock of every test file (test/harness/README.md).
const setupFiles = ["./test/harness/setup.ts"];

/** The backend of the harness that a project's tests reach the API through. */
function backend(path: string) {
  return {
    alias: { "#harness-backend": join(import.meta.dirname, path) },
  };
}

/**
 * The API on the server, on Node.js with PostgreSQL (ADR-0022), where the PostgreSQL of the tests
 * is configured: CI starts one. Without it, these tests are skipped, with a warning.
 */
function server() {
  if (testDatabaseUrl() === undefined) {
    // The one line vite.config.ts writes: why a project of tests does not run.
    // oxlint-disable-next-line no-console
    console.warn(
      `${testDatabaseVariable} is not set: the API tests on the server are skipped (apps/api/README.md).`,
    );
    return [];
  }
  return [
    {
      resolve: backend("./test/harness/node/runtime.ts"),
      test: {
        name: "api-server",
        include: ["test/*.test.ts", "test/harness/node/**/*.test.ts"],
        globalSetup: ["./test/harness/node/global-setup.ts"],
        setupFiles,
        // A test that makes a hundred calls or more, such as filling the Brief or spending a write
        // quota, takes 3 to 4 s, and past 5 s on a machine that runs other tests (issue #236).
        testTimeout: 20_000,
      },
    },
    {
      // The load test's own test (load/README.md): a small run against the server, with no harness.
      test: { name: "api-load", include: ["load/**/*.test.ts"], testTimeout: 60_000 },
    },
  ];
}

export default defineConfig({
  // The build of the server that the Deploy workflow ships (`pnpm run build:server`): its entry
  // point, its migrations' runner and the operator's command to delete an account (#109), with
  // every dependency bundled, so that the server installs nothing. `dist/server` sits two levels
  // under the package, as `src/server` does, so that the runner finds `migrations/postgres` beside
  // it in a release as in the repository.
  pack: [
    {
      entry: {
        server: "src/server/main.ts",
        migrate: "src/server/migrate.ts",
        "delete-owner": "src/server/delete-owner.ts",
      },
      outDir: "dist/server",
      platform: "node",
      deps: { alwaysBundle: [/./], onlyBundle: false },
    },
    // The load test of issue #174 (load/README.md), copied to the server for a run, never deployed.
    {
      entry: { load: "load/main.ts" },
      outDir: "dist/load",
      platform: "node",
      deps: { alwaysBundle: [/./], onlyBundle: false },
    },
  ],
  test: {
    projects: [
      {
        plugins: [workers()],
        resolve: backend("./test/harness/workers/runtime.ts"),
        test: {
          name: "api",
          include: ["test/**/*.test.ts"],
          exclude: ["test/harness/node/**"],
          setupFiles,
        },
      },
      ...server(),
    ],
  },
});
