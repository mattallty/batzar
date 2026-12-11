import type { StoreBindings } from "../env.ts";
import { purgeWaitlist } from "./waitlist.ts";

/**
 * Deletes the sign-in codes and passkey challenges that have expired, the website sessions past
 * their expiry, and the counts whose window is over. Better Auth refuses them already; this bounds
 * how long they are kept. It also erases the Waitlist entries admitted 90 days ago that led to no
 * account (ADR-0033).
 */
export async function purgeExpiredSignIns(env: StoreBindings, now: number): Promise<void> {
  await env.STORES.accounts.purgeExpiredSignIns(now);
  await purgeWaitlist(env, now);
}
