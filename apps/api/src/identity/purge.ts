import { openRegions, regional } from "../regions.ts";
import type { RegionalBindings, regions } from "../regions.ts";
import { purgeExpired } from "./registrations.ts";

/**
 * Deletes, in every Region, the registrations that have expired and the revoked tokens past
 * their expiry. Each process of the server runs it every 15 minutes (src/server/server.ts); an
 * expired registration is refused before it is purged, so the schedule only bounds how long it is
 * kept.
 */
export async function purgeExpiredRegistrations(
  env: RegionalBindings,
  now: number,
): Promise<Record<(typeof regions)[number], number>> {
  const purged = { eu: 0, us: 0 };
  await Promise.all(
    openRegions(env).map(async (region) => {
      purged[region] = await purgeExpired(regional(env, region), now);
    }),
  );
  return purged;
}
