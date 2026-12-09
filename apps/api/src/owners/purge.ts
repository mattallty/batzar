import { regional, regions } from "../regions.ts";
import type { RegionalBindings } from "../regions.ts";

/**
 * Deletes, in every Region, the sign-in codes and passkey challenges that have expired, the
 * website sessions past their expiry, and the counts and sign-up claims whose window is over.
 * Better Auth refuses them already; this bounds how long they are kept.
 */
export async function purgeExpiredSignIns(env: RegionalBindings, now: number): Promise<void> {
  await Promise.all(
    regions.map((region) => regional(env, region).accounts.purgeExpiredSignIns(now)),
  );
}
