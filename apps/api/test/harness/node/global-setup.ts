import pg from "pg";
import type { TestProject } from "vite-plus/test/node";
import { migrate } from "../../../src/server/migrations.ts";
import { asAdministrator, databaseName, databaseUrl, dropDatabase } from "./database.ts";

// Run once before the tests on the server (vite.config.ts): migrates a template database, from
// which each test file copies its own.

declare module "vitest" {
  export interface ProvidedContext {
    /** The database that each test file copies (./runtime.ts). */
    templateDatabase: string;
  }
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

  return async () => {
    await dropDatabase(template);
  };
}
