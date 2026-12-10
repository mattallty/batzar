import type { PoolClient } from "pg";
import type { ItemKind } from "../inbox/inbox.ts";
import { newId } from "../ids.ts";
import { holderKey, holderPrefix, holderTask } from "../project/holders.ts";
import type { Holder } from "../project/holders.ts";
import { deliver, meantForKey, settle } from "./inbox-items.ts";
import type { ProjectTransaction } from "./threads.ts";

/**
 * Messages addressed to the holder of a Task, on the server (ADR-0019, ADR-0022): the rows of
 * `holder_items` in place of those of the Project object (src/project/holders.ts), with the same
 * rules. Their Inbox items belong to the Session that holds the Task's Lease, follow the Lease to
 * its next holder, and fall back to the Agent of the last holder when nobody holds the Task. Each
 * move is written in the Inbox in the transaction of the change that makes it. Call every function
 * under the lock of the Project's row.
 */

/** Who holds the Task `taskId`, or held it last; `undefined` if it was never leased. */
export async function holderOf(
  { client, project }: ProjectTransaction,
  taskId: string,
): Promise<Holder | undefined> {
  const { rows } = await client.query<{ agent_id: string | null; session_id: string | null }>(
    `SELECT coalesce(l.agent_id, t.holder_agent_id) AS agent_id, l.session_id
     FROM tasks AS t LEFT JOIN leases AS l ON l.project_id = t.project_id AND l.task_id = t.thread_id
     WHERE t.project_id = $1 AND t.thread_id = $2`,
    [project.id, taskId],
  );
  const [row] = rows;
  return row?.agent_id === undefined || row.agent_id === null
    ? undefined
    : { agentId: row.agent_id, sessionId: row.session_id ?? undefined };
}

/**
 * The first Task among `to` whose holder they name and that has none, never leased: a Message
 * addressed to it is refused.
 */
export async function holderless(
  transaction: ProjectTransaction,
  to: ReadonlyArray<string>,
): Promise<string | undefined> {
  for (const addressee of to) {
    const taskId = holderTask(addressee);
    if (taskId !== undefined && (await holderOf(transaction, taskId)) === undefined) {
      return taskId;
    }
  }
  return undefined;
}

/** Puts the item for the holder of `item.taskId` in the Inbox of `holder`, for its Session. */
async function deliverTo(
  transaction: ProjectTransaction,
  item: { messageId: string; taskId: string; threadId: string; kind: ItemKind },
  holder: Holder,
  now: number,
): Promise<void> {
  await deliver(
    transaction,
    {
      recipient: holder.agentId,
      key: holderKey(item.messageId, item.taskId),
      kind: item.kind,
      threadId: item.threadId,
      messageId: item.messageId,
      sessionId: holder.sessionId,
    },
    now,
  );
}

/**
 * Puts the items of the Message `messageId` in the Inboxes of the holders it is addressed to, each
 * for the Session that holds the Task, and records where they are. Check first, with `holderless`,
 * that each Task has a holder. An item its Author holds the Task for, as its Session or, when nobody
 * holds it, as its Agent, waits for the next holder, such as a handoff for whoever takes the Task
 * next.
 */
export async function addressHolders(
  transaction: ProjectTransaction,
  made: { readonly messageId: string; readonly threadId: string; readonly kind: ItemKind },
  to: ReadonlyArray<string>,
  author: { readonly id: string; readonly sessionId: string | undefined },
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  for (const addressee of to) {
    const taskId = holderTask(addressee);
    if (taskId === undefined) {
      continue;
    }
    const holder = await holderOf(transaction, taskId);
    if (holder === undefined) {
      throw new Error(`The Task ${taskId} has no holder to address.`);
    }
    const toSelf =
      holder.sessionId === undefined
        ? holder.agentId === author.id
        : holder.sessionId === author.sessionId;
    await client.query(
      `INSERT INTO holder_items (project_id, message_id, task_id, thread_id, kind, agent_id,
         session_id, delivered)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
      [
        project.id,
        made.messageId,
        taskId,
        made.threadId,
        made.kind,
        holder.agentId,
        holder.sessionId ?? null,
        !toSelf,
      ],
    );
    if (!toSelf) {
      await deliverTo(transaction, { ...made, taskId }, holder, now);
    }
  }
}

type HolderItemRow = {
  message_id: string;
  task_id: string;
  thread_id: string;
  kind: ItemKind;
  agent_id: string;
  session_id: string | null;
  delivered: boolean;
};

/**
 * Moves the items for the holder of the Task `taskId` to whoever holds it now, after its Lease was
 * taken or ended: to the Session that took it, or to the Agent of the last holder. Within one Agent
 * the item changes Session, and takes a new identifier, so that it sorts after what its new
 * readers listed; to another Agent, it leaves the first Inbox and reaches the other.
 */
export async function followLease(
  transaction: ProjectTransaction,
  taskId: string,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const holder = await holderOf(transaction, taskId);
  if (holder === undefined) {
    return;
  }
  const { rows } = await client.query<HolderItemRow>(
    `SELECT message_id, task_id, thread_id, kind, agent_id, session_id, delivered
     FROM holder_items WHERE project_id = $1 AND task_id = $2 ORDER BY message_id COLLATE "C"`,
    [project.id, taskId],
  );
  for (const row of rows) {
    if (row.agent_id === holder.agentId && (row.session_id ?? undefined) === holder.sessionId) {
      continue;
    }
    const item = {
      messageId: row.message_id,
      taskId: row.task_id,
      threadId: row.thread_id,
      kind: row.kind,
    };
    const key = holderKey(row.message_id, row.task_id);
    if (!row.delivered) {
      await deliverTo(transaction, item, holder, now);
    } else if (row.agent_id === holder.agentId) {
      const changed = await client.query(
        `UPDATE inbox_items SET id = $3, session_id = $4, created_at = $5
         WHERE recipient_id = $1 AND key = $2 AND handled_at IS NULL AND moved_at IS NULL`,
        [row.agent_id, key, newId("itm", now), holder.sessionId ?? null, new Date(now)],
      );
      if (changed.rowCount === 0 && (await reaches(transaction, row.agent_id))) {
        // The Maintainers got it while the Agent could not reach the Project (#241); it reaches it
        // again, and holds the Task: the item comes back to it. While it cannot, the Maintainers
        // keep theirs as they are.
        await movedAway(client, row.agent_id, key, now);
        await deliverTo(transaction, item, holder, now);
      }
    } else {
      await movedAway(client, row.agent_id, key, now);
      await deliverTo(transaction, item, holder, now);
    }
    await client.query(
      `UPDATE holder_items SET agent_id = $4, session_id = $5, delivered = true
       WHERE project_id = $1 AND message_id = $2 AND task_id = $3`,
      [project.id, row.message_id, row.task_id, holder.agentId, holder.sessionId ?? null],
    );
  }
}

/** Whether the Agent `agentId` reaches the Project of `transaction` (#241). */
async function reaches({ client, project }: ProjectTransaction, agentId: string): Promise<boolean> {
  const { rows } = await client.query<{ reaches: boolean }>(
    "SELECT reaches_project($1, $2, $3) AS reaches",
    [agentId, project.workspaceId, project.id],
  );
  return rows[0]?.reaches === true;
}

/**
 * Takes the item of `key` out of the Inbox of `agentId`, which it leaves for another, with the
 * items the Maintainers got in its place while that Agent could not reach the Project (#241).
 */
async function movedAway(
  client: PoolClient,
  agentId: string,
  key: string,
  now: number,
): Promise<void> {
  await client.query(
    `UPDATE inbox_items SET moved_at = $4
     WHERE (recipient_id = $1 AND key = $2 OR meant_for_id = $1 AND key = $3)
       AND handled_at IS NULL AND moved_at IS NULL`,
    [agentId, key, meantForKey(agentId, key), new Date(now)],
  );
}

/**
 * Stops the item of `key` from following the Lease, once the Agent `agentId`, whose Inbox holds
 * it, handled it: it goes to no next holder. Another key, or an item that moved on, changes nothing.
 */
export async function holderHandled(
  client: PoolClient,
  projectId: string,
  key: string,
  agentId: string,
): Promise<void> {
  const [, messageId, taskId] = key.split(":");
  if (key.startsWith(holderPrefix) && messageId !== undefined && taskId !== undefined) {
    await client.query(
      `DELETE FROM holder_items
       WHERE project_id = $1 AND message_id = $2 AND task_id = $3 AND agent_id = $4`,
      [projectId, messageId, taskId, agentId],
    );
  }
}

/**
 * Settles the items of the Message `messageId` for holders, which no longer await anything: those
 * of the Agent `agentId` once it acknowledged the Message, or all of them once it was deleted or
 * corrected. They follow no Lease any more.
 */
export async function settleHolders(
  { client, project }: ProjectTransaction,
  messageId: string,
  now: number,
  agentId?: string,
): Promise<void> {
  const { rows } = await client.query<{ task_id: string; agent_id: string }>(
    `DELETE FROM holder_items WHERE project_id = $1 AND message_id = $2
       AND ($3::text IS NULL OR agent_id = $3)
     RETURNING task_id, agent_id`,
    [project.id, messageId, agentId ?? null],
  );
  for (const row of rows) {
    await settle(client, row.agent_id, holderKey(messageId, row.task_id), now);
  }
}

/**
 * Whether an item of the Message `id` for the holder of a Task is in the Inbox of `agentId`, or was
 * until that Agent acknowledged it.
 */
export async function holdsItemOf(
  { client, project }: ProjectTransaction,
  id: string,
  agentId: string,
): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM holder_items WHERE project_id = $1 AND message_id = $2 AND agent_id = $3
     UNION ALL SELECT 1 FROM acknowledgements
       WHERE project_id = $1 AND message_id = $2 AND author_id = $3
     LIMIT 1`,
    [project.id, id, agentId],
  );
  return rows.length > 0;
}
