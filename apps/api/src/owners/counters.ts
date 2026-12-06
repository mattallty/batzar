/**
 * Counts kept in a Region's `counters` table for a fixed window from the first event: wrong
 * codes per address, notices per Owner. The purge deletes them once they expire.
 *
 * Adding to a count and reading it back is one statement, so that requests arriving together
 * each see the others: a check made before acting, then a count made after, would let them all
 * through.
 */

/**
 * Adds one to the count under `identifier`, starting a window of `seconds` if none is open, and
 * returns the count, this one included.
 */
export async function addToCount(
  accounts: D1Database,
  identifier: string,
  seconds: number,
): Promise<number> {
  const now = new Date();
  const until = new Date(now.getTime() + seconds * 1000).toISOString();
  const row = await accounts
    .prepare(
      `INSERT INTO counters (identifier, value, expires_at) VALUES (?1, 1, ?3)
       ON CONFLICT (identifier) DO UPDATE SET
         value = CASE WHEN expires_at > ?2 THEN value + 1 ELSE 1 END,
         expires_at = CASE WHEN expires_at > ?2 THEN expires_at ELSE excluded.expires_at END
       RETURNING value`,
    )
    .bind(identifier, now.toISOString(), until)
    .first<{ value: number }>();
  return row?.value ?? 1;
}

/** Takes back one counted with `addToCount`, for an event that turned out not to count. */
export async function takeFromCount(accounts: D1Database, identifier: string): Promise<void> {
  await accounts
    .prepare("UPDATE counters SET value = value - 1 WHERE identifier = ?1 AND value > 0")
    .bind(identifier)
    .run();
}
