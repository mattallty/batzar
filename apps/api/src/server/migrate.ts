import { Pool } from "pg";
import { logServerEvent } from "../request-log.ts";
import { migrate } from "./migrations.ts";

// Applies the migrations of the server's database, once, at deploy, before the processes restart
// (ADR-0022): `DATABASE_URL=… node src/server/migrate.ts`. It needs only DATABASE_URL.

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || databaseUrl === "") {
  logServerEvent({ event: "configuration_invalid", pid: process.pid, variables: ["DATABASE_URL"] });
  process.exit(78);
}
const pool = new Pool({ connectionString: databaseUrl, max: 1 });
try {
  const migrations = await migrate(pool);
  logServerEvent({ event: "migrations_applied", pid: process.pid, migrations });
} finally {
  await pool.end();
}
