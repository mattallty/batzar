import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";

/**
 * The migrations of the server's database (ADR-0022): plain SQL files, applied in the order of
 * their names, each once, in a transaction of its own, and recorded in `schema_migrations`. They
 * run at deploy, for the whole database, before the processes restart.
 */

/** Where the migrations of the server are kept. */
export const migrationsDirectory = join(import.meta.dirname, "../../migrations/postgres");

/**
 * A number that no other lock of the API takes: whoever holds it applies the migrations, so that
 * two deploys that run at once do not apply the same file twice.
 */
const migrationLock = 0x62_61_74_7a; // "batz"

/** A migration file's name: a number, an underscore and words, such as `0001_accounts.sql`. */
const migrationName = /^\d{4}_[a-z0-9_]+\.sql$/;

/**
 * Applies the migrations of `directory` that `pool`'s database has not recorded yet, and returns
 * the names of those it applied, in order. A migration that fails is rolled back, with those
 * after it left unapplied, and its error thrown. A `.sql` file whose name is not of the form
 * `NNNN_words.sql` stops it before anything runs, so that no migration is skipped unseen.
 */
export async function migrate(
  pool: Pool,
  directory: string = migrationsDirectory,
): Promise<ReadonlyArray<string>> {
  const sqlFiles = (await readdir(directory)).filter((name) => name.endsWith(".sql"));
  const misnamed = sqlFiles.filter((name) => !migrationName.test(name));
  if (misnamed.length > 0) {
    throw new Error(`Migrations named against NNNN_words.sql: ${misnamed.join(", ")}.`);
  }
  const files = sqlFiles.toSorted();
  const client = await pool.connect();
  try {
    // Held for the session: it ends with the connection if anything below fails.
    await client.query("SELECT pg_advisory_lock($1)", [migrationLock]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const recorded = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const done = new Set(recorded.rows.map((row) => row.name));
    const applied: Array<string> = [];
    for (const name of files) {
      if (done.has(name)) {
        continue;
      }
      const sql = await readFile(join(directory, name), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        // The migration's own error is the one thrown, whatever the rollback meets.
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
      applied.push(name);
    }
    await client.query("SELECT pg_advisory_unlock($1)", [migrationLock]);
    client.release();
    return applied;
  } catch (error) {
    // The connection is closed rather than given back: that ends the lock and any transaction.
    client.release(true);
    throw error;
  }
}
