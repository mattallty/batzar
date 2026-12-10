import type { PoolClient } from "pg";
import { newId } from "../ids.ts";
import type { ItemKind } from "../inbox/inbox.ts";
import type { ProjectTransaction } from "./threads.ts";
import { notifyWaits } from "./waits.ts";

/**
 * The Inbox items a Project writes on the server (ADR-0022), in the transaction of the change that
 * makes them, in place of the outbox of ADR-0015: pointers only, never content (ADR-0001). The
 * Inbox store reads them (./inboxes.ts).
 */

/**
 * The key of the item that a Maintainer gets in place of the item of `key` meant for `recipient`,
 * who no longer reaches the Project (#241): one per recipient and key, settled with it.
 */
export function meantForKey(recipient: string, key: string): string {
  return `for:${recipient}:${key}`;
}

/**
 * Puts an item in the Inbox of `recipient`, in the transaction of the change that makes it
 * (ADR-0022), which wakes the waits of `recipient` on its commit (./waits.ts). An Inbox takes a
 * key once: delivering it again adds nothing, unless the item followed a Lease away and comes
 * back. An identifier the Directory does not know has no Inbox. An item about a Message names its
 * Author as its sender (#102), read here, where the transaction may read the Project's Messages.
 *
 * A recipient who no longer reaches the Project, removed from its Workspace, revoked, or whose
 * scope no longer names it, gets nothing: each Maintainer who reaches it gets the item instead,
 * for no Session, saying whom it was meant for (#241), but the Author of its Message, who wrote
 * it. One statement, which reads the access of the recipient and of the Maintainers in the
 * transaction of the change.
 */
export async function deliver(
  { client, project }: ProjectTransaction,
  item: {
    readonly recipient: string;
    readonly key: string;
    readonly kind: ItemKind;
    readonly threadId: string;
    readonly messageId: string | undefined;
    readonly sessionId?: string | undefined;
  },
  now: number,
): Promise<void> {
  // The recipient first, then the Maintainers who would get the item in its place.
  const candidates = [
    item.recipient,
    ...project.maintainers.filter((maintainer) => maintainer !== item.recipient),
  ];
  await client.query(
    `WITH reach AS (SELECT reaches_project($1, $12, $5) AS recipient),
       sent AS (SELECT (SELECT author_id FROM messages WHERE project_id = $5 AND id = $8) AS by)
     INSERT INTO inbox_items (recipient_id, key, id, kind, project_id, project_region, thread_id,
       message_id, session_id, created_at, sender_id, meant_for_id)
     SELECT c.id,
       CASE WHEN c.ord = 1 THEN $2 ELSE $13 END,
       c.item_id, $4, $5, $6, $7, $8,
       CASE WHEN c.ord = 1 THEN $9 END,
       $10, sent.by,
       CASE WHEN c.ord > 1 THEN $1 END
     FROM unnest($3::text[], $11::text[]) WITH ORDINALITY AS c(id, item_id, ord), reach, sent
     WHERE EXISTS (SELECT 1 FROM identifiers WHERE identifiers.id = c.id)
       AND CASE WHEN c.ord = 1 THEN reach.recipient
         ELSE NOT reach.recipient AND c.id IS DISTINCT FROM sent.by
           AND reaches_project(c.id, $12, $5) END
     ON CONFLICT (recipient_id, key) DO UPDATE SET id = excluded.id,
       session_id = excluded.session_id, created_at = excluded.created_at, handled_at = NULL,
       moved_at = NULL
     WHERE inbox_items.moved_at IS NOT NULL`,
    [
      item.recipient,
      item.key,
      candidates,
      item.kind,
      project.id,
      project.region,
      item.threadId,
      item.messageId ?? null,
      item.sessionId ?? null,
      new Date(now),
      candidates.map(() => newId("itm", now)),
      project.workspaceId,
      meantForKey(item.recipient, item.key),
    ],
  );
}

/**
 * Sends to the Project's Maintainers the unsettled items of the Project that were delivered before
 * their recipient stopped reaching it (#241), such as an Agent whose scope narrowed since: each
 * leaves its recipient's Inbox, and `deliver` gives the Maintainers theirs in its place. Run when
 * the Project re-checks what a loss of access changed. A departure settles the items of whoever
 * left first, so only those of a revoked Agent or a narrowed scope remain to move.
 */
export async function rehome(transaction: ProjectTransaction, now: number): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{
    recipient_id: string;
    key: string;
    kind: ItemKind;
    thread_id: string;
    message_id: string | null;
    session_id: string | null;
  }>(
    `UPDATE inbox_items SET moved_at = $3
     WHERE project_id = $1 AND handled_at IS NULL AND moved_at IS NULL
       AND meant_for_id IS NULL AND NOT reaches_project(recipient_id, $2, $1)
     RETURNING recipient_id, key, kind, thread_id, message_id, session_id`,
    [project.id, project.workspaceId, new Date(now)],
  );
  rows.sort((a, b) => (a.recipient_id + a.key < b.recipient_id + b.key ? -1 : 1));
  for (const row of rows) {
    await deliver(
      transaction,
      {
        recipient: row.recipient_id,
        key: row.key,
        kind: row.kind,
        threadId: row.thread_id,
        messageId: row.message_id ?? undefined,
        sessionId: row.session_id ?? undefined,
      },
      now,
    );
  }
}

/**
 * Whether one of `recipients` has an unsettled item of `key`: neither settled by the Project nor
 * marked handled by its owner.
 */
export async function awaited(
  client: PoolClient,
  recipients: ReadonlyArray<string>,
  key: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM inbox_items
     WHERE recipient_id = ANY($1::text[]) AND key = $2 AND handled_at IS NULL LIMIT 1`,
    [recipients, key],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Marks handled the item of `key` in the Inbox of `recipient`, which no longer awaits anything,
 * and the items the Maintainers got in its place (#241).
 */
export async function settle(
  client: PoolClient,
  recipient: string,
  key: string,
  now: number,
): Promise<void> {
  await client.query(
    `UPDATE inbox_items SET handled_at = $3
     WHERE (recipient_id = $1 AND key = $2 OR meant_for_id = $1 AND key = $4)
       AND handled_at IS NULL`,
    [recipient, key, new Date(now), meantForKey(recipient, key)],
  );
}

/**
 * Marks handled every item about the Project `projectId`, which was deleted: none awaits anything
 * there any more (ADR-0017).
 */
export async function settleProject(
  client: PoolClient,
  projectId: string,
  now: number,
): Promise<void> {
  await client.query(
    "UPDATE inbox_items SET handled_at = $2 WHERE project_id = $1 AND handled_at IS NULL",
    [projectId, new Date(now)],
  );
  // The waits on the Project close, in whichever process holds them.
  await notifyWaits(client, { project: projectId });
}
