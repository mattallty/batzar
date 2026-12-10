import type { Pool, PoolClient } from "pg";
import { idempotencyWindow } from "../idempotency.ts";
import type { Idempotency } from "../idempotency.ts";
import type { InboxItem, ItemKind } from "../inbox/inbox.ts";
import type { InboxStore, Reader } from "../inbox/store.ts";
import { isRegion } from "../regions.ts";
import type { Keyed } from "../sessions/store.ts";
import { inTransaction } from "./sql.ts";
import type { Waits } from "./waits.ts";

/**
 * The Inboxes on the server (ADR-0022): the rows of `inbox_items`, which Projects write in the
 * transaction of each change (src/server/inbox-items.ts), read by recipient, and the idempotency
 * keys of marking one handled in `inbox_keys` (migrations/postgres/0008_inboxes.sql). The waits on
 * them are held by each process (./waits.ts).
 */

type Queryable = Pick<Pool | PoolClient, "query">;

export type ItemRow = {
  id: string;
  key: string;
  kind: ItemKind;
  project_id: string;
  project_region: string;
  thread_id: string;
  message_id: string | null;
  session_id: string | null;
  created_at: Date;
  handled_at: Date | null;
  sender_id: string | null;
  meant_for_id: string | null;
};

export const itemColumns =
  "id, key, kind, project_id, project_region, thread_id, message_id, session_id, created_at, handled_at, sender_id, meant_for_id";

/**
 * The items of the recipient `$1` that the Session `$2` (or NULL, for an Owner) sees: its own and
 * those of every Session, not moved to another Agent with a Lease (ADR-0019).
 */
export const visible =
  "recipient_id = $1 AND moved_at IS NULL AND (session_id IS NULL OR session_id = $2)";

export function itemOf(row: ItemRow): InboxItem {
  const region = row.project_region;
  if (!isRegion(region)) {
    throw new RangeError(`An Inbox item names an unknown Region: ${region}.`);
  }
  return {
    id: row.id,
    key: row.key,
    kind: row.kind,
    projectId: row.project_id,
    projectRegion: region,
    threadId: row.thread_id,
    messageId: row.message_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    createdAt: row.created_at.getTime(),
    handledAt: row.handled_at?.getTime() ?? undefined,
    senderId: row.sender_id ?? undefined,
    meantForId: row.meant_for_id ?? undefined,
  };
}

/** Whose Inbox `reader` reads, and as which Session: `null` for an Owner, who has none. */
function readerOf(reader: Reader): [string, string | null] {
  return "owner" in reader ? [reader.owner, null] : [reader.agent, reader.sessionId];
}

/** The Inboxes of the server's Region. */
export function serverInboxes(pool: Pool, waits: Waits): InboxStore {
  return {
    async list(reader, page) {
      const { rows } = await pool.query<ItemRow>(
        `SELECT ${itemColumns} FROM inbox_items
         WHERE ${visible} AND (handled_at IS NOT NULL) = $3 AND id COLLATE "C" > $4
           AND ($5::text IS NULL OR project_id = $5)
         ORDER BY id COLLATE "C" LIMIT $6`,
        [
          ...readerOf(reader),
          page.handled,
          page.after ?? "",
          page.projectId ?? null,
          page.limit + 1,
        ],
      );
      return { items: rows.slice(0, page.limit).map(itemOf), more: rows.length > page.limit };
    },

    async awaiting(reader, projectId) {
      const { rows } = await pool.query<{ awaiting: number }>(
        `SELECT count(*)::int AS awaiting FROM inbox_items
         WHERE ${visible} AND handled_at IS NULL AND ($3::text IS NULL OR project_id = $3)`,
        [...readerOf(reader), projectId ?? null],
      );
      return rows[0]?.awaiting ?? 0;
    },

    handle(reader, id, now, idempotency) {
      if (idempotency === undefined) {
        return handled(pool, reader, id, now);
      }
      return inTransaction(pool, async (client): Promise<Keyed<InboxItem | undefined>> => {
        const [recipient] = readerOf(reader);
        const kept = await keptKey(client, recipient, idempotency, now);
        if (kept === "idempotency_key_reused") {
          return kept;
        }
        const done = await handled(client, reader, id, now);
        if (kept === undefined && done !== undefined) {
          await client.query(
            "INSERT INTO inbox_keys (recipient_id, key, fingerprint, created_at) VALUES ($1, $2, $3, $4)",
            [recipient, idempotency.key, idempotency.fingerprint, new Date(now)],
          );
        }
        return done;
      });
    },

    wait: (reader, projectId) => waits.open(reader, projectId),
  };
}

/**
 * Marks the item `id` of `reader` handled, and returns it; handling it again changes nothing.
 * An item `reader` does not see is not found.
 */
async function handled(
  db: Queryable,
  reader: Reader,
  id: string,
  now: number,
): Promise<InboxItem | undefined> {
  // Two statements, not one: a handle that waited on a concurrent one finds the item handled,
  // and the second reads it as that one left it, handled.
  const params = [...readerOf(reader), id];
  const marked = await db.query<ItemRow>(
    `UPDATE inbox_items SET handled_at = $4
     WHERE ${visible} AND id = $3 AND handled_at IS NULL
     RETURNING ${itemColumns}`,
    [...params, new Date(now)],
  );
  const { rows } =
    marked.rows.length > 0
      ? marked
      : await db.query<ItemRow>(
          `SELECT ${itemColumns} FROM inbox_items WHERE ${visible} AND id = $3`,
          params,
        );
  const [row] = rows;
  return row === undefined ? undefined : itemOf(row);
}

/**
 * The key `idempotency` of `recipient` as it is kept, after forgetting the recipient's keys older
 * than the window: `kept` when it came with this request, `idempotency_key_reused` with another.
 * Two writes with one key wait for each other until the first commits.
 */
async function keptKey(
  client: PoolClient,
  recipient: string,
  idempotency: Idempotency,
  now: number,
): Promise<"kept" | "idempotency_key_reused" | undefined> {
  // No row may exist yet to lock: the key itself is locked.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `inbox_key:${recipient}:${idempotency.key}`,
  ]);
  await client.query("DELETE FROM inbox_keys WHERE recipient_id = $1 AND created_at <= $2", [
    recipient,
    new Date(now - idempotencyWindow),
  ]);
  const { rows } = await client.query<{ fingerprint: string }>(
    "SELECT fingerprint FROM inbox_keys WHERE recipient_id = $1 AND key = $2",
    [recipient, idempotency.key],
  );
  const [kept] = rows;
  if (kept === undefined) {
    return undefined;
  }
  return kept.fingerprint === idempotency.fingerprint ? "kept" : "idempotency_key_reused";
}
