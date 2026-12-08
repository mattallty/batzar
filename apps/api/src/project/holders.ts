/**
 * Messages addressed to the holder of a Task (ADR-0019): their Inbox items belong to the Session
 * that holds the Task's Lease, follow the Lease to its next holder, and fall back to the Agent of
 * the last holder when nobody holds the Task. The Project records where each such item is, in
 * `holder_items`, so that it can move it when the Lease moves or ends; the move itself goes
 * through the outbox, as every change of an Inbox does (ADR-0015). Times are milliseconds since
 * the epoch.
 */

import type { ItemKind } from "../inbox/inbox.ts";
import { send } from "./outbox.ts";
import type { Notice } from "./outbox.ts";

/** The prefix of an addressee that names the holder of a Task, as in `holder:thr_…`. */
export const holderPrefix = "holder:";

/** The Task whose holder `addressee` names, if it names one. */
export function holderTask(addressee: string): string | undefined {
  return addressee.startsWith(holderPrefix) ? addressee.slice(holderPrefix.length) : undefined;
}

/** The Agents and Owners among `to`, whose own Inboxes a Message reaches. */
export function inboxRecipients(to: ReadonlyArray<string>): Array<string> {
  return to.filter((addressee) => holderTask(addressee) === undefined);
}

/** The key of the item a Message addressed to the holder of the Task `taskId` puts in an Inbox. */
export function holderKey(messageId: string, taskId: string): string {
  return `holder:${messageId}:${taskId}`;
}

/** Who holds a Task: a Session of an Agent, or, when nobody does, the Agent that held it last. */
export interface Holder {
  readonly agentId: string;
  readonly sessionId: string | undefined;
}

/** A refusal of a Message addressed to the holder of a Task that has none, thrown in its write. */
export class NoHolder extends Error {
  readonly noHolder = true;
  readonly taskId: string;

  constructor(taskId: string) {
    super(`The Task ${taskId} has no holder to address.`);
    this.taskId = taskId;
  }
}

/** The Task of `error`, if it is a `NoHolder`. */
export function noHolderTask(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "noHolder" in error &&
    "taskId" in error &&
    typeof error.taskId === "string"
    ? error.taskId
    : undefined;
}

/** Who holds the Task `taskId`, or held it last; `undefined` if it was never leased. */
export function holderOf(sql: SqlStorage, taskId: string): Holder | undefined {
  const [lease] = sql
    .exec<{ agent_id: string; session_id: string }>(
      "SELECT agent_id, session_id FROM leases WHERE task_id = ?",
      taskId,
    )
    .toArray();
  if (lease !== undefined) {
    return { agentId: lease.agent_id, sessionId: lease.session_id };
  }
  const [last] = sql
    .exec<{ holder_agent_id: string | null }>(
      "SELECT holder_agent_id FROM tasks WHERE thread_id = ?",
      taskId,
    )
    .toArray();
  return last?.holder_agent_id === undefined || last.holder_agent_id === null
    ? undefined
    : { agentId: last.holder_agent_id, sessionId: undefined };
}

/**
 * Puts the items of the Message `messageId`, in the Thread `threadId`, in the Inboxes of the
 * holders it is addressed to, each for the Session that holds the Task, and records where they
 * are. Throws `NoHolder` for a Task never leased, which refuses the write. An item its Author holds
 * the Task for, as its Session or, when nobody holds it, as its Agent, waits for the next holder,
 * such as a handoff for whoever takes the Task next. Call it inside the transaction of the write.
 */
export function addressHolders(
  sql: SqlStorage,
  made: { readonly messageId: string; readonly threadId: string; readonly kind: ItemKind },
  to: ReadonlyArray<string>,
  author: { readonly id: string; readonly sessionId: string | undefined },
  now: number,
): void {
  for (const addressee of to) {
    const taskId = holderTask(addressee);
    if (taskId === undefined) {
      continue;
    }
    const holder = holderOf(sql, taskId);
    if (holder === undefined) {
      throw new NoHolder(taskId);
    }
    const toSelf =
      holder.sessionId === undefined
        ? holder.agentId === author.id
        : holder.sessionId === author.sessionId;
    sql.exec(
      `INSERT INTO holder_items (message_id, task_id, thread_id, kind, agent_id, session_id, delivered)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      made.messageId,
      taskId,
      made.threadId,
      made.kind,
      holder.agentId,
      holder.sessionId ?? null,
      toSelf ? 0 : 1,
    );
    if (!toSelf) {
      send(sql, [delivery({ ...made, taskId }, holder)], now);
    }
  }
}

/** The delivery of the item of `item` to `holder`. */
function delivery(
  item: {
    readonly messageId: string;
    readonly taskId: string;
    readonly threadId: string;
    readonly kind: ItemKind;
  },
  holder: Holder,
): Notice {
  return {
    recipient: holder.agentId,
    action: "deliver",
    key: holderKey(item.messageId, item.taskId),
    kind: item.kind,
    threadId: item.threadId,
    messageId: item.messageId,
    sessionId: holder.sessionId,
  };
}

type HolderItemRow = {
  message_id: string;
  task_id: string;
  thread_id: string;
  kind: ItemKind;
  agent_id: string;
  session_id: string | null;
  delivered: number;
};

/**
 * Moves the items for the holder of the Task `taskId` to whoever holds it now, after its Lease was
 * taken or ended: to the Session that took it, or to the Agent of the last holder. Within one
 * Agent the item changes Session; to another Agent, it leaves the first Inbox and reaches the
 * other, both queued here, so that every later change of the item follows them in each Inbox.
 * Call it inside the transaction of that change.
 */
export function followLease(sql: SqlStorage, taskId: string, now: number): void {
  const holder = holderOf(sql, taskId);
  if (holder === undefined) {
    return;
  }
  const items = sql
    .exec<HolderItemRow>(
      `SELECT message_id, task_id, thread_id, kind, agent_id, session_id, delivered
       FROM holder_items WHERE task_id = ? ORDER BY message_id`,
      taskId,
    )
    .toArray();
  for (const row of items) {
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
    const notices: Array<Notice> =
      row.delivered === 0
        ? [delivery(item, holder)]
        : row.agent_id === holder.agentId
          ? [{ recipient: row.agent_id, action: "reassign", key, sessionId: holder.sessionId }]
          : [{ recipient: row.agent_id, action: "withdraw", key }, delivery(item, holder)];
    send(sql, notices, now);
    sql.exec(
      `UPDATE holder_items SET agent_id = ?, session_id = ?, delivered = 1
       WHERE message_id = ? AND task_id = ?`,
      holder.agentId,
      holder.sessionId ?? null,
      row.message_id,
      row.task_id,
    );
  }
}

/**
 * Stops the item of `key` from following the Lease, once the Agent `agentId`, whose Inbox holds
 * it, handled it: it goes to no next holder. Another key, or an item that moved on, changes
 * nothing.
 */
export function holderHandled(sql: SqlStorage, key: string, agentId: string): void {
  const [, messageId, taskId] = key.split(":");
  if (key.startsWith(holderPrefix) && messageId !== undefined && taskId !== undefined) {
    sql.exec(
      "DELETE FROM holder_items WHERE message_id = ? AND task_id = ? AND agent_id = ?",
      messageId,
      taskId,
      agentId,
    );
  }
}

/**
 * Settles the items of the Message `messageId` for holders, which no longer await anything: those
 * of the Agent `agentId` once it acknowledged the Message, or all of them once it was deleted or
 * corrected. They follow no Lease any more. Returns whether there was one to settle.
 */
export function settleHolders(
  sql: SqlStorage,
  messageId: string,
  now: number,
  agentId?: string,
): boolean {
  const items = sql
    .exec<{ task_id: string; agent_id: string }>(
      `SELECT task_id, agent_id FROM holder_items WHERE message_id = ?1
       AND (?2 IS NULL OR agent_id = ?2) ORDER BY task_id`,
      messageId,
      agentId ?? null,
    )
    .toArray();
  send(
    sql,
    items.map((row) => ({
      recipient: row.agent_id,
      action: "settle" as const,
      key: holderKey(messageId, row.task_id),
    })),
    now,
  );
  sql.exec(
    "DELETE FROM holder_items WHERE message_id = ?1 AND (?2 IS NULL OR agent_id = ?2)",
    messageId,
    agentId ?? null,
  );
  return items.length > 0;
}
