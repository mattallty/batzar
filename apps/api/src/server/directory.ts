import type { Pool } from "pg";
import type { DirectoryStore } from "../directory.ts";
import { inTransaction } from "./sql.ts";

/**
 * The Directory on the server: the tables `identifiers` and `published_identifiers` of the one
 * database (ADR-0022), whose checks refuse any shape but opaque identifiers, Regions and published
 * names, as those of the Workers runtime's D1 do.
 */
export function serverDirectory(pool: Pool): DirectoryStore {
  return {
    async record(id, region) {
      await pool.query(
        "INSERT INTO identifiers (id, region) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [id, region],
      );
    },
    async regionOf(id) {
      const { rows } = await pool.query<{ region: string }>(
        "SELECT region FROM identifiers WHERE id = $1",
        [id],
      );
      return rows[0]?.region;
    },
    async regionsOf(ids) {
      const { rows } = await pool.query<{ id: string; region: string }>(
        "SELECT id, region FROM identifiers WHERE id = ANY($1::text[])",
        [ids],
      );
      return rows;
    },
    async publish(kind, within, value, id) {
      // A retired handle is never published again (#109, ADR-0027).
      const result = await pool.query(
        `INSERT INTO published_identifiers (kind, within, value, id)
         SELECT $1, $2, $3, $4
         WHERE $1 <> 'agent_handle' OR NOT EXISTS (SELECT 1 FROM retired_handles WHERE handle = $3)
         ON CONFLICT (kind, within, value) DO NOTHING`,
        [kind, within, value, id],
      );
      return result.rowCount === 1;
    },
    async retired(handle) {
      const { rows } = await pool.query("SELECT 1 FROM retired_handles WHERE handle = $1", [
        handle,
      ]);
      return rows.length > 0;
    },
    async withdraw(kind, within, value, id) {
      await inTransaction(pool, async (client) => {
        await client.query(
          "DELETE FROM published_identifiers WHERE kind = $1 AND within = $2 AND value = $3 AND id = $4",
          [kind, within, value, id],
        );
        await client.query(
          "DELETE FROM identifiers WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM published_identifiers WHERE id = $1)",
          [id],
        );
      });
    },
    async resolve(kind, within, value) {
      const { rows } = await pool.query<{ id: string; region: string }>(
        "SELECT identifiers.id AS id, identifiers.region AS region FROM published_identifiers JOIN identifiers USING (id) WHERE kind = $1 AND within = $2 AND value = $3",
        [kind, within, value],
      );
      return rows[0];
    },
  };
}
