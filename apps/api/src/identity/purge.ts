import { regional, regions } from "../regions.ts";
import type { RegionalBindings } from "../regions.ts";
import { purgeExpired } from "./registrations.ts";

/**
 * Deletes, in every Region, the registrations that have expired and the revoked tokens past
 * their expiry. The cron trigger of `wrangler.jsonc` runs it; an expired registration is
 * refused before it is purged, so the schedule only bounds how long it is kept.
 */
export async function purgeExpiredRegistrations(
  env: RegionalBindings,
  now: number,
): Promise<Record<(typeof regions)[number], number>> {
  const [eu, us] = await Promise.all(
    regions.map((region) => purgeExpired(regional(env, region), now)),
  );
  return { eu: eu ?? 0, us: us ?? 0 };
}
