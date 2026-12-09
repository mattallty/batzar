import { appendFile } from "node:fs/promises";
import pg from "pg";
import type { TestProject } from "vite-plus/test/node";
import { migrate } from "../../../src/server/migrations.ts";
import { asAdministrator, databaseName, databaseUrl, dropDatabase } from "./database.ts";
import { pendingOnTheServer } from "./pending.ts";
import type { PendingStore } from "./pending.ts";

// Run once before the tests on the server (vite.config.ts): migrates a template database, from
// which each test file copies its own, and says which tests wait for their store to move.

declare module "vitest" {
  export interface ProvidedContext {
    /** The database that each test file copies (./runtime.ts). */
    templateDatabase: string;
  }
}

/** The tests that wait for their store, by store, as a list in Markdown. */
function pendingReport(): string {
  // Typed as any store's, so that the count of files is any number.
  const lines = Object.values(pendingOnTheServer).map(({ store, issue, files }: PendingStore) =>
    files.length === 0
      ? `- ${store} (#${issue}): no file, only marked tests`
      : `- ${store} (#${issue}): ${files.length} file${files.length === 1 ? "" : "s"}, ${files.join(", ")}`,
  );
  return `Tests of the API pending on the server, by store:\n\n${lines.join("\n")}\n`;
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const template = databaseName("template");
  await asAdministrator(async (client) => {
    await client.query(`CREATE DATABASE ${pg.escapeIdentifier(template)}`);
  });
  const pool = new pg.Pool({ connectionString: databaseUrl(template), max: 1 });
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
  project.provide("templateDatabase", template);

  const report = pendingReport();
  process.stdout.write(`\n${report}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary !== "") {
    await appendFile(summary, `${report}\n`);
  }

  return async () => {
    await dropDatabase(template);
  };
}
