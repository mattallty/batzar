import type { DirectoryStore } from "../directory.ts";

/**
 * The Directory on the Workers runtime: its global D1 database, whose schema
 * (`migrations/directory`) refuses any shape but opaque identifiers, Regions and published names.
 */
export function d1Directory(db: D1Database): DirectoryStore {
  return {
    async record(id, region) {
      await db
        .prepare(
          "INSERT INTO identifiers (id, region) VALUES (?1, ?2) ON CONFLICT (id) DO UPDATE SET region = excluded.region WHERE region = excluded.region",
        )
        .bind(id, region)
        .run();
    },
    async regionOf(id) {
      const row = await db
        .prepare("SELECT region FROM identifiers WHERE id = ?1")
        .bind(id)
        .first<{ region: string }>();
      return row?.region;
    },
    async regionsOf(ids) {
      const { results } = await db
        .prepare("SELECT id, region FROM identifiers WHERE id IN (SELECT value FROM json_each(?1))")
        .bind(JSON.stringify(ids))
        .all<{ id: string; region: string }>();
      return results;
    },
    async publish(kind, within, value, id) {
      const result = await db
        .prepare(
          "INSERT INTO published_identifiers (kind, within, value, id) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (kind, within, value) DO NOTHING",
        )
        .bind(kind, within, value, id)
        .run();
      return result.meta.changes === 1;
    },
    async withdraw(kind, within, value, id) {
      await db.batch([
        db
          .prepare(
            "DELETE FROM published_identifiers WHERE kind = ?1 AND within = ?2 AND value = ?3 AND id = ?4",
          )
          .bind(kind, within, value, id),
        db
          .prepare(
            "DELETE FROM identifiers WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM published_identifiers WHERE id = ?1)",
          )
          .bind(id),
      ]);
    },
    async resolve(kind, within, value) {
      const row = await db
        .prepare(
          "SELECT identifiers.id AS id, identifiers.region AS region FROM published_identifiers JOIN identifiers USING (id) WHERE kind = ?1 AND within = ?2 AND value = ?3",
        )
        .bind(kind, within, value)
        .first<{ id: string; region: string }>();
      return row ?? undefined;
    },
  };
}
