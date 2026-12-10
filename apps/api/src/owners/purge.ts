import type { StoreBindings } from "../env.ts";

/**
 * Deletes the sign-in codes and passkey challenges that have expired, the website sessions past
 * their expiry, and the counts whose window is over. Better Auth refuses them already; this bounds
 * how long they are kept.
 */
export async function purgeExpiredSignIns(env: StoreBindings, now: number): Promise<void> {
  await env.STORES.accounts.purgeExpiredSignIns(now);
}
