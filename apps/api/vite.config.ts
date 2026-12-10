import { defineConfig } from "vite-plus";
import { testDatabaseUrl, testDatabaseVariable } from "./test/harness/node/database.ts";

// The harness readies the storage and the clock of every test file (test/harness/README.md).
const setupFiles = ["./test/harness/setup.ts"];

/**
 * The tests of the API, on Node.js with PostgreSQL (ADR-0022), where the PostgreSQL of the tests is
 * configured: CI starts one. Without it, these tests are skipped, with a warning.
 */
function tests() {
  if (testDatabaseUrl() === undefined) {
    // The one line vite.config.ts writes: why the tests do not run.
    // oxlint-disable-next-line no-console
    console.warn(
      `${testDatabaseVariable} is not set: the API tests are skipped (apps/api/README.md).`,
    );
    return { include: [], passWithNoTests: true };
  }
  return {
    projects: [
      {
        test: {
          name: "api",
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
    ],
  };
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
        // The primary of this release, which the primary of the release before loads on a reload.
        primary: "src/server/primary.ts",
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
  test: tests(),
});
