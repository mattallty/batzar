import { regional, regions } from "../regions.ts";
import type { RegionalBindings } from "../regions.ts";

/**
 * Deletes, in every Region, the sign-in codes and passkey challenges that have expired, the
 * website sessions past their expiry, and the counts and sign-up claims whose window is over. Better Auth refuses them already; this bounds how
 * long they are kept. Better Auth writes its times as ISO 8601 text, which sorts as time.
 */
export async function purgeExpiredSignIns(env: RegionalBindings, now: number): Promise<void> {
  const cutoff = new Date(now).toISOString();
  await Promise.all(
    regions.map((region) => {
      const { accounts } = regional(env, region);
      return accounts.batch([
        accounts.prepare("DELETE FROM verifications WHERE expires_at < ?1").bind(cutoff),
        accounts.prepare("DELETE FROM owner_sessions WHERE expires_at < ?1").bind(cutoff),
        accounts.prepare("DELETE FROM counters WHERE expires_at < ?1").bind(cutoff),
        accounts.prepare("DELETE FROM sign_up_claims WHERE expires_at < ?1").bind(cutoff),
      ]);
    }),
  );
}
