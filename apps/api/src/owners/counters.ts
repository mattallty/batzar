import type { AccountStore } from "../accounts/store.ts";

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
  accounts: AccountStore,
  identifier: string,
  seconds: number,
): Promise<number> {
  const now = Date.now();
  return accounts.counters.add(identifier, now, now + seconds * 1000);
}

/** Takes back one counted with `addToCount`, for an event that turned out not to count. */
export async function takeFromCount(accounts: AccountStore, identifier: string): Promise<void> {
  await accounts.counters.takeBack(identifier);
}
