import { randomBytes } from "node:crypto";
import pg from "pg";

// The databases of the tests on the server: one template, migrated once per run of the tests,
// and one database per test file, copied from it (ADR-0022). PostgreSQL is the one that
// BATZAR_TEST_DATABASE_URL names, through its maintenance database: CI starts it as a service,
// and on a computer it is any PostgreSQL that accepts `CREATE DATABASE` from that role.

/** The variable of the environment that names the PostgreSQL of the tests. */
export const testDatabaseVariable = "BATZAR_TEST_DATABASE_URL";

/** The URL of the PostgreSQL of the tests, at its maintenance database, if one is configured. */
export function testDatabaseUrl(): string | undefined {
  const url = process.env[testDatabaseVariable];
  return url === undefined || url === "" ? undefined : url;
}

/** The URL of `database` on the PostgreSQL of the tests. */
export function databaseUrl(database: string): string {
  const url = new URL(requireTestDatabaseUrl());
  url.pathname = `/${database}`;
  return url.toString();
}

function requireTestDatabaseUrl(): string {
  const url = testDatabaseUrl();
  if (url === undefined) {
    throw new Error(`${testDatabaseVariable} names no PostgreSQL for the tests on the server.`);
  }
  return url;
}

/** A name for a database of this run: lower case, so that PostgreSQL keeps it as it is. */
export function databaseName(purpose: "template" | "file"): string {
  return `batzar_${purpose}_${randomBytes(6).toString("hex")}`;
}

/** Runs `work` with a connection to the maintenance database. */
export async function asAdministrator<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: requireTestDatabaseUrl() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Makes `database` as a copy of `template`. */
export function copyDatabase(template: string, database: string): Promise<void> {
  return asAdministrator(async (client) => {
    await client.query(
      `CREATE DATABASE ${pg.escapeIdentifier(database)} TEMPLATE ${pg.escapeIdentifier(template)}`,
    );
  });
}

/** Drops `database`, ending the connections still open to it. */
export function dropDatabase(database: string): Promise<void> {
  return asAdministrator(async (client) => {
    await client.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(database)} WITH (FORCE)`);
  });
}
