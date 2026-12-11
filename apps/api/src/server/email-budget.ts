import type { Pool } from "pg";
import type { EmailBudgetStore } from "../stores.ts";
import { inTransaction } from "./sql.ts";

/** The window the sending quota is counted over: the last 24 hours, in hourly buckets. */
const windowHours = 24;

const hourMs = 3600 * 1000;

/** The start of the hour of an instant. */
function hourOf(time: number): Date {
  return new Date(Math.floor(time / hourMs) * hourMs);
}

/**
 * The email budget on the server: a row per kind and hour in `email_budget`, so that the window
 * of 24 hours slides by the hour. Every process of the server takes from it, one at a time per
 * kind.
 */
export function serverEmailBudget(pool: Pool): EmailBudgetStore {
  return {
    take(kind, limit) {
      const now = Date.now();
      const oldest = hourOf(now - (windowHours - 1) * hourMs);
      return inTransaction(pool, async (client) => {
        // Two takes of one kind wait for each other, so that the last email under the limit goes
        // out once.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`email_budget:${kind}`]);
        await client.query("DELETE FROM email_budget WHERE kind = $1 AND hour < $2", [
          kind,
          oldest,
        ]);
        const { rows } = await client.query<{ sent: number }>(
          "SELECT coalesce(sum(sent), 0)::integer AS sent FROM email_budget WHERE kind = $1",
          [kind],
        );
        if ((rows[0]?.sent ?? 0) >= limit) {
          return false;
        }
        await client.query(
          "INSERT INTO email_budget (kind, hour, sent) VALUES ($1, $2, 1) ON CONFLICT (kind, hour) DO UPDATE SET sent = email_budget.sent + 1",
          [kind, hourOf(now)],
        );
        return true;
      });
    },

    async spent(kind) {
      const { rows } = await pool.query<{ sent: number }>(
        "SELECT coalesce(sum(sent), 0)::integer AS sent FROM email_budget WHERE kind = $1 AND hour >= $2",
        [kind, hourOf(Date.now() - (windowHours - 1) * hourMs)],
      );
      return rows[0]?.sent ?? 0;
    },
  };
}
