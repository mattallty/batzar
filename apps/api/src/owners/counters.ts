import { newId } from "../ids.ts";

/**
 * Counts kept in a Region's `verifications` table for a fixed window from the first event:
 * wrong codes per address, notices per Owner. The purge deletes them once they expire.
 */

/** The count under `identifier` in its current window. */
export async function readCount(accounts: D1Database, identifier: string): Promise<number> {
  const row = await accounts
    .prepare("SELECT value FROM verifications WHERE identifier = ?1 AND expires_at > ?2")
    .bind(identifier, new Date().toISOString())
    .first<{ value: string }>();
  return row === null ? 0 : Number.parseInt(row.value, 10) || 0;
}

/** Adds one to the count under `identifier`, starting a window of `seconds` if none is open. */
export async function addToCount(
  accounts: D1Database,
  identifier: string,
  seconds: number,
): Promise<void> {
  const now = new Date();
  const counted = await accounts
    .prepare(
      "UPDATE verifications SET value = CAST(value AS INTEGER) + 1, updated_at = ?2 WHERE identifier = ?1 AND expires_at > ?2",
    )
    .bind(identifier, now.toISOString())
    .run();
  if (counted.meta.changes > 0) {
    return;
  }
  const until = new Date(now.getTime() + seconds * 1000).toISOString();
  await accounts.batch([
    accounts.prepare("DELETE FROM verifications WHERE identifier = ?1").bind(identifier),
    accounts
      .prepare(
        "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES (?1, ?2, '1', ?3, ?4, ?4)",
      )
      .bind(newId("ver"), identifier, until, now.toISOString()),
  ]);
}
