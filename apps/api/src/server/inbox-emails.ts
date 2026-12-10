import type { Pool } from "pg";
import { defaultInboxEmailDelay, inboxEmailEveryMs } from "../inbox/email.ts";
import type { AwaitingCount, InboxEmailStore } from "../inbox/email.ts";
import type { ItemKind } from "../inbox/inbox.ts";
import { inTransaction } from "./sql.ts";

/**
 * The Inbox emails on the server (#103): a row of `inbox_emails` per Owner who changed their
 * settings or was emailed (migrations/postgres/0021_inbox_emails.sql), read beside the items that
 * await the Owners in `inbox_items`. An Owner without a row gets the default.
 */

/**
 * The items that count towards an Owner's email: those that still await them, not moved with a
 * Lease, and arrived since the last email. `$1` names the Owner, `$2` the last email or NULL.
 */
const counted = `recipient_id = $1 AND handled_at IS NULL AND moved_at IS NULL
  AND left(recipient_id, 4) = 'own_' AND ($2::timestamptz IS NULL OR created_at > $2)`;

export function serverInboxEmails(pool: Pool): InboxEmailStore {
  return {
    async settings(ownerId) {
      const { rows } = await pool.query<{ enabled: boolean; delay_minutes: number | null }>(
        "SELECT enabled, delay_minutes FROM inbox_emails WHERE owner_id = $1",
        [ownerId],
      );
      const [row] = rows;
      return {
        enabled: row?.enabled ?? true,
        delayMinutes: row?.delay_minutes ?? defaultInboxEmailDelay,
      };
    },

    async set(ownerId, settings) {
      await pool.query(
        `INSERT INTO inbox_emails (owner_id, enabled, delay_minutes) VALUES ($1, $2, $3)
         ON CONFLICT (owner_id) DO UPDATE SET enabled = excluded.enabled,
           delay_minutes = excluded.delay_minutes`,
        [ownerId, settings.enabled, settings.delayMinutes],
      );
    },

    async turnOff(ownerId) {
      await pool.query(
        `INSERT INTO inbox_emails (owner_id, enabled) SELECT id, false FROM owners WHERE id = $1
         ON CONFLICT (owner_id) DO UPDATE SET enabled = false`,
        [ownerId],
      );
    },

    async due(now, limit) {
      const { rows } = await pool.query<{ owner_id: string }>(
        `SELECT i.recipient_id AS owner_id
         FROM inbox_items AS i
         LEFT JOIN inbox_emails AS e ON e.owner_id = i.recipient_id
         WHERE left(i.recipient_id, 4) = 'own_' AND i.handled_at IS NULL AND i.moved_at IS NULL
           AND coalesce(e.enabled, true)
           AND (e.not_before IS NULL OR e.not_before <= $1)
           AND (e.sent_at IS NULL OR (e.sent_at <= $2 AND i.created_at > e.sent_at))
         GROUP BY i.recipient_id, e.delay_minutes
         HAVING min(i.created_at) <= $1 - make_interval(mins => coalesce(e.delay_minutes, $3))
         ORDER BY min(i.created_at), i.recipient_id
         LIMIT $4`,
        [new Date(now), new Date(now - inboxEmailEveryMs), defaultInboxEmailDelay, limit],
      );
      return rows.map((row) => row.owner_id);
    },

    take(ownerId, now) {
      return inTransaction(pool, async (client) => {
        // The row is locked, so that two processes that found the email due send it once.
        await client.query(
          `INSERT INTO inbox_emails (owner_id) SELECT id FROM owners WHERE id = $1
           ON CONFLICT (owner_id) DO NOTHING`,
          [ownerId],
        );
        const { rows: settings } = await client.query<{
          enabled: boolean;
          delay_minutes: number | null;
          sent_at: Date | null;
          not_before: Date | null;
          email: string;
        }>(
          `SELECT e.enabled, e.delay_minutes, e.sent_at, e.not_before, o.email
           FROM inbox_emails AS e JOIN owners AS o ON o.id = e.owner_id
           WHERE e.owner_id = $1 FOR UPDATE OF e`,
          [ownerId],
        );
        const [setting] = settings;
        if (
          setting === undefined ||
          !setting.enabled ||
          (setting.not_before !== null && setting.not_before.getTime() > now) ||
          (setting.sent_at !== null && setting.sent_at.getTime() > now - inboxEmailEveryMs)
        ) {
          return undefined;
        }
        const delayMinutes = setting.delay_minutes ?? defaultInboxEmailDelay;
        const { rows } = await client.query<{
          project_id: string;
          kind: ItemKind;
          count: number;
          first: Date;
        }>(
          `SELECT project_id, kind, count(*)::int AS count, min(created_at) AS first
           FROM inbox_items WHERE ${counted}
           GROUP BY project_id, kind ORDER BY project_id, kind`,
          [ownerId, setting.sent_at],
        );
        const first = Math.min(...rows.map((row) => row.first.getTime()));
        if (rows.length === 0 || first > now - delayMinutes * 60 * 1000) {
          return undefined;
        }
        // A Project's name is read in a transaction that names the Project (row-level security).
        const names = new Map<string, string>();
        for (const projectId of new Set(rows.map((row) => row.project_id))) {
          await client.query("SELECT set_config('batzar.project_id', $1, true)", [projectId]);
          const { rows: found } = await client.query<{ name: string }>(
            "SELECT name FROM project_records WHERE id = $1 AND deleted_at IS NULL",
            [projectId],
          );
          if (found[0] !== undefined) {
            names.set(projectId, found[0].name);
          }
        }
        await client.query("SELECT set_config('batzar.project_id', '', true)");
        await client.query("UPDATE inbox_emails SET sent_at = $2 WHERE owner_id = $1", [
          ownerId,
          new Date(now),
        ]);
        const counts: Array<AwaitingCount> = rows.map((row) => ({
          projectId: row.project_id,
          projectName: names.get(row.project_id),
          kind: row.kind,
          count: row.count,
        }));
        return {
          ownerId,
          email: setting.email,
          delayMinutes,
          counts,
          previousSentAt: setting.sent_at?.getTime() ?? undefined,
        };
      });
    },

    async giveBack(ownerId, previousSentAt, notBefore) {
      await pool.query(
        "UPDATE inbox_emails SET sent_at = $2, not_before = $3 WHERE owner_id = $1",
        [
          ownerId,
          previousSentAt === undefined ? null : new Date(previousSentAt),
          new Date(notBefore),
        ],
      );
    },
  };
}
