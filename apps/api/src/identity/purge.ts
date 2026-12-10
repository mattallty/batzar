import type { StoreBindings } from "../env.ts";
import { purgeExpired } from "./registrations.ts";

/**
 * Deletes the registrations that have expired and the revoked tokens past their expiry, and says
 * how many registrations it deleted. Each process of the server runs it every 15 minutes
 * (src/server/server.ts); an expired registration is refused before it is purged, so the schedule
 * only bounds how long it is kept.
 */
export async function purgeExpiredRegistrations(env: StoreBindings, now: number): Promise<number> {
  return purgeExpired(env.STORES, now);
}
