import type { PoolClient } from "pg";
import { z } from "zod";
import { idempotencyWindow } from "../idempotency.ts";
import type { Idempotency } from "../idempotency.ts";
import { limitsInForce, quotaWindowMs, workspaceDefaults } from "../limits.ts";
import { inboxRecipients } from "../project/holders.ts";
import type { ProjectRecord } from "../project/store.ts";
import { byOperationOnly, linkTypes, messageKey } from "../project/threads.ts";
import { questionEnded, questionPassed } from "./gates.ts";
import { addressHolders, holderless, holdsItemOf, settleHolders } from "./holders.ts";
import { deliver, settle } from "./inbox-items.ts";
import type {
  Author,
  MadeKind,
  MadeOf,
  MessageContent,
  MessagePage,
  MessageRecord,
  MessageType,
  QuotaExceeded,
  ThreadChange,
  ThreadChanges,
  ThreadPage,
  ThreadRecord,
  Verdict,
  Writer,
  Written,
  WriteRefusal,
} from "../project/threads.ts";

/**
 * Threads and Messages of a Project on the server (ADR-0022): the rows of
 * migrations/postgres/0003_projects.sql, in place of `Threads` in the Project object
 * (src/project/threads.ts), with the same rules. Every function runs inside a transaction that the
 * Project store opened for one Project (./projects.ts), under the lock of its row for a write, and
 * names the Project in every query, which row-level security backs up. Times are the API's,
 * milliseconds since the epoch, stored as `timestamptz`.
 */

/** A transaction open for one Project. */
export interface ProjectTransaction {
  readonly client: PoolClient;
  readonly project: ProjectRecord;
}

const storedLinks = z.array(
  z.object({ type: z.enum(linkTypes), url: z.string(), title: z.string().optional() }),
);
const storedRecipients = z.array(z.string());
const storedAcknowledgements = z.array(z.tuple([z.string(), z.number()]));

type MessageRow = {
  position: number;
  id: string;
  thread_id: string;
  type: MessageType;
  author_id: string;
  author_handle: string | null;
  body: string | null;
  links: string | null;
  verified: string | null;
  verdict: Verdict | null;
  recipients: string;
  ack_required: boolean;
  supersedes: string | null;
  superseded_by: string | null;
  created_at: Date;
  deleted_at: Date | null;
  deleted_by: string | null;
  acknowledged_by: string;
  replies_to: string | null;
  answered_by: string | null;
  dismissed_by: string | null;
  dismissed_at: Date | null;
};

type ThreadRow = {
  id: string;
  kind: "discussion" | "task";
  title: string;
  author_id: string;
  created_at: Date;
  message_count: number;
  last_message_at: Date;
};

/** The columns of a Message, read from `messages AS m`. */
export const messageColumns = `m.position, m.id, m.thread_id, m.type, m.author_id, m.author_handle,
  m.body, m.links::text AS links, m.verified, m.verdict, m.recipients::text AS recipients,
  m.ack_required, m.supersedes, m.created_at, m.deleted_at, m.deleted_by, m.replies_to,
  m.answered_by, m.dismissed_by, m.dismissed_at,
  (SELECT n.id FROM messages AS n WHERE n.project_id = m.project_id AND n.supersedes = m.id)
    AS superseded_by,
  coalesce((SELECT json_agg(json_build_array(a.author_id,
      (extract(epoch FROM a.acknowledged_at) * 1000)::bigint)
      ORDER BY a.acknowledged_at, a.author_id COLLATE "C")
    FROM acknowledgements AS a WHERE a.project_id = m.project_id AND a.message_id = m.id),
    '[]')::text AS acknowledged_by`;

const threadColumns =
  "t.id, t.kind, t.title, t.author_id, t.created_at, t.message_count, t.last_message_at";

function message(row: MessageRow): MessageRecord {
  return {
    position: row.position,
    id: row.id,
    threadId: row.thread_id,
    type: row.type,
    authorId: row.author_id,
    authorHandle: row.author_handle ?? undefined,
    body: row.body ?? undefined,
    links: row.links === null ? undefined : storedLinks.parse(JSON.parse(row.links)),
    verified: row.verified ?? undefined,
    verdict: row.verdict ?? undefined,
    to: storedRecipients.parse(JSON.parse(row.recipients)),
    ackRequired: row.ack_required,
    acknowledgedBy: storedAcknowledgements
      .parse(JSON.parse(row.acknowledged_by))
      .map(([id, at]) => ({ id, at })),
    supersedes: row.supersedes ?? undefined,
    supersededBy: row.superseded_by ?? undefined,
    repliesTo: row.replies_to ?? undefined,
    answeredBy: row.answered_by ?? undefined,
    dismissed:
      row.dismissed_by === null || row.dismissed_at === null
        ? undefined
        : { by: row.dismissed_by, at: row.dismissed_at.getTime() },
    createdAt: row.created_at.getTime(),
    deleted:
      row.deleted_at === null || row.deleted_by === null
        ? undefined
        : { by: row.deleted_by, at: row.deleted_at.getTime() },
  };
}

function thread(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    authorId: row.author_id,
    createdAt: row.created_at.getTime(),
    messageCount: row.message_count,
    lastMessageAt: row.last_message_at.getTime(),
  };
}

export async function readThread(
  client: PoolClient,
  projectId: string,
  id: string,
): Promise<ThreadRecord | undefined> {
  const { rows } = await client.query<ThreadRow>(
    `SELECT ${threadColumns} FROM threads AS t WHERE t.project_id = $1 AND t.id = $2`,
    [projectId, id],
  );
  const [row] = rows;
  return row === undefined ? undefined : thread(row);
}

export async function readMessage(
  client: PoolClient,
  projectId: string,
  id: string,
): Promise<MessageRecord | undefined> {
  const { rows } = await client.query<MessageRow>(
    `SELECT ${messageColumns} FROM messages AS m WHERE m.project_id = $1 AND m.id = $2`,
    [projectId, id],
  );
  const [row] = rows;
  return row === undefined ? undefined : message(row);
}

/** The Messages of `ids`, in the order of `ids`; one the Project lacks is left out. */
export async function readMessages(
  client: PoolClient,
  projectId: string,
  ids: ReadonlyArray<string>,
): Promise<Array<MessageRecord>> {
  if (ids.length === 0) {
    return [];
  }
  const { rows } = await client.query<MessageRow>(
    `SELECT ${messageColumns} FROM messages AS m WHERE m.project_id = $1 AND m.id = ANY($2::text[])`,
    [projectId, ids],
  );
  const byId = new Map(rows.map((row) => [row.id, message(row)]));
  return ids.flatMap((id) => {
    const found = byId.get(id);
    return found === undefined ? [] : [found];
  });
}

/** The Threads opened after the Thread `after`, oldest first. */
export async function readThreads(
  client: PoolClient,
  projectId: string,
  page: { after: string | undefined; limit: number },
): Promise<ThreadPage> {
  const { rows } = await client.query<ThreadRow>(
    `SELECT ${threadColumns} FROM threads AS t
     WHERE t.project_id = $1
       AND t.rank > coalesce((SELECT rank FROM threads WHERE project_id = $1 AND id = $2), 0)
     ORDER BY t.rank LIMIT $3`,
    [projectId, page.after ?? null, page.limit + 1],
  );
  return { items: rows.slice(0, page.limit).map(thread), more: rows.length > page.limit };
}

/**
 * The Messages written after the position `after`, in the order they were written, of one Thread
 * or of the whole Project.
 */
export async function readMessagesAfter(
  client: PoolClient,
  projectId: string,
  page: {
    after: number;
    limit: number;
    threadId?: string;
    type?: MessageType | undefined;
    latestFirst?: boolean | undefined;
  },
): Promise<MessagePage> {
  const { rows } = await client.query<MessageRow>(
    `SELECT ${messageColumns} FROM messages AS m
     WHERE m.project_id = $1 AND m.position > $2 AND ($3::text IS NULL OR m.thread_id = $3)
       AND ($4::text IS NULL OR m.type = $4)
     ORDER BY m.position ${page.latestFirst === true ? "DESC" : ""} LIMIT $5`,
    [projectId, page.after, page.threadId ?? null, page.type ?? null, page.limit + 1],
  );
  const items = rows.slice(0, page.limit).map(message);
  const more = rows.length > page.limit;
  if (page.latestFirst === true) {
    // Read from its end, the cursor is past the latest Message, from which a reader goes on.
    return { items, cursor: items[0]?.position ?? page.after, more };
  }
  return { items, cursor: items.at(-1)?.position ?? page.after, more };
}

/**
 * One page of the Messages of the Thread `threadId` by the time the API gave each, then by
 * identifier, an order that a deletion leaves as it was, unlike `position`: those after the
 * Message `after`, if given. Two Messages written at once may come in either order.
 */
export async function readThreadInOrder(
  client: PoolClient,
  projectId: string,
  threadId: string,
  page: { after: MessageRecord | undefined; limit: number },
): Promise<{ items: Array<MessageRecord>; more: boolean }> {
  const { rows } = await client.query<MessageRow>(
    `SELECT ${messageColumns} FROM messages AS m
     WHERE m.project_id = $1 AND m.thread_id = $2
       AND ($3::timestamptz IS NULL OR (m.created_at, m.id COLLATE "C") > ($3, $4))
     ORDER BY m.created_at, m.id COLLATE "C" LIMIT $5`,
    [
      projectId,
      threadId,
      page.after === undefined ? null : new Date(page.after.createdAt),
      page.after?.id ?? "",
      page.limit + 1,
    ],
  );
  return { items: rows.slice(0, page.limit).map(message), more: rows.length > page.limit };
}

/** The position of the latest change in the Project: a cursor past everything there is. */
export async function head(client: PoolClient, projectId: string): Promise<number> {
  const { rows } = await client.query<{ last_position: number }>(
    "SELECT last_position FROM project_records WHERE id = $1",
    [projectId],
  );
  return rows[0]?.last_position ?? 0;
}

/** The next position in the Project's order. Call it under the lock of the Project's row. */
export async function nextPosition(client: PoolClient, projectId: string): Promise<number> {
  const { rows } = await client.query<{ last_position: number }>(
    "UPDATE project_records SET last_position = last_position + 1 WHERE id = $1 RETURNING last_position",
    [projectId],
  );
  const [row] = rows;
  if (row === undefined) {
    throw new Error(`The Project ${projectId} is missing.`);
  }
  return row.last_position;
}

/**
 * The Threads written in after the position `after`, the latest written in first, up to `limit`
 * of them, with counts of all that was written.
 */
export async function threadChanges(
  client: PoolClient,
  projectId: string,
  after: number,
  limit: number,
): Promise<ThreadChanges> {
  const totals = await client.query<{ messages: number; threads: number }>(
    `SELECT count(*)::integer AS messages, count(DISTINCT thread_id)::integer AS threads
     FROM messages WHERE project_id = $1 AND position > $2`,
    [projectId, after],
  );
  const touched = await client.query<{
    thread_id: string;
    messages: number;
    last: number;
    by: string;
    opened: boolean;
    by_type: Record<string, number>;
  }>(
    `SELECT c.thread_id, c.messages, c.last,
       (SELECT coalesce(l.deleted_by, l.author_id) FROM messages AS l
        WHERE l.project_id = $1 AND l.position = c.last) AS by,
       NOT EXISTS (SELECT 1 FROM messages AS b
         WHERE b.project_id = $1 AND b.thread_id = c.thread_id AND b.position <= $2) AS opened,
       (SELECT json_object_agg(type, n) FROM
         (SELECT type, count(*)::integer AS n FROM messages AS y
          WHERE y.project_id = $1 AND y.thread_id = c.thread_id AND y.position > $2
          GROUP BY type ORDER BY type) AS types) AS by_type
     FROM (SELECT thread_id, count(*)::integer AS messages, max(position) AS last FROM messages
           WHERE project_id = $1 AND position > $2 GROUP BY thread_id
           ORDER BY last DESC LIMIT $3) AS c
     ORDER BY c.last DESC`,
    [projectId, after, limit],
  );
  const items: Array<ThreadChange> = [];
  for (const row of touched.rows) {
    const found = await readThread(client, projectId, row.thread_id);
    if (found !== undefined) {
      items.push({
        thread: found,
        opened: row.opened,
        messageCount: row.messages,
        byType: Object.fromEntries(
          Object.entries(row.by_type).sort(([a], [b]) => (a < b ? -1 : 1)),
        ),
        lastAuthorId: row.by,
      });
    }
  }
  const [total] = totals.rows;
  return { items, threadCount: total?.threads ?? 0, messageCount: total?.messages ?? 0 };
}

/** A key as the table `idempotency_keys` keeps it. */
type KeptRow = { thread_id: string; message_id: string | null; entry_id: string | null };

function required(value: string | null, column: string): string {
  if (value === null) {
    throw new Error(`An idempotency key is missing its ${column}.`);
  }
  return value;
}

/** How each kind of pointer is kept in the columns of `idempotency_keys`, and read back. */
type Pointers = {
  readonly [K in MadeKind]: {
    readonly columns: (made: MadeOf<K>) => KeptRow;
    readonly read: (row: KeptRow) => MadeOf<K>;
  };
};

const pointers: Pointers = {
  message: {
    columns: (made) => ({ thread_id: made.threadId, message_id: made.messageId, entry_id: null }),
    read: (row) => ({
      kind: "message",
      threadId: row.thread_id,
      messageId: required(row.message_id, "message_id"),
    }),
  },
  task: {
    columns: (made) => ({ thread_id: made.threadId, message_id: null, entry_id: null }),
    read: (row) => ({ kind: "task", threadId: row.thread_id }),
  },
  entry: {
    columns: (made) => ({ thread_id: made.threadId, message_id: null, entry_id: made.entryId }),
    read: (row) => ({
      kind: "entry",
      threadId: row.thread_id,
      entryId: required(row.entry_id, "entry_id"),
    }),
  },
  project: {
    columns: (made) => ({ thread_id: made.projectId, message_id: null, entry_id: null }),
    read: (row) => ({ kind: "project", projectId: row.thread_id }),
  },
};

/**
 * The write quota `writer` has reached at `now`, if any, for `weight` more writes: the writes of the
 * last hour by the Agent, and by all the Agents of its Owner, in a sliding window (ADR-0008).
 * Purges the older rows.
 */
async function overQuota(
  { client, project }: ProjectTransaction,
  writer: Writer,
  now: number,
  weight: number,
): Promise<QuotaExceeded | undefined> {
  const quotas = limitsInForce(project.limits, workspaceDefaults(project.workspaceLimits));
  const since = new Date(now - quotaWindowMs);
  await client.query("DELETE FROM writes WHERE project_id = $1 AND at <= $2", [project.id, since]);
  const byOwner = writer.id === writer.ownerId;
  const counted = [
    { scope: "agent", column: "author_id", id: writer.id, limit: quotas.writesPerAgent },
    { scope: "owner", column: "owner_id", id: writer.ownerId, limit: quotas.writesPerOwner },
  ] as const;
  for (const { scope, column, id, limit } of byOwner ? counted.slice(1) : counted) {
    const { rows } = await client.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM writes WHERE project_id = $1 AND ${column} = $2`,
      [project.id, id],
    );
    const count = rows[0]?.count ?? 0;
    if (count + weight > limit) {
      // Room for `weight` more writes comes when all but `limit - weight` of those counted have
      // left. A write of more than the limit, a plan larger than the Quota, never fits: it is
      // told to retry after the whole window, and its hint says to split it.
      const oldest = await client.query<{ at: Date }>(
        `SELECT at FROM writes WHERE project_id = $1 AND ${column} = $2
         ORDER BY at LIMIT 1 OFFSET $3`,
        [project.id, id, Math.max(0, count + weight - limit - 1)],
      );
      const at = oldest.rows[0]?.at.getTime() ?? now;
      return {
        code: "quota_exceeded",
        scope,
        limit,
        retryAt: at + quotaWindowMs,
        byOwner,
        writes: weight > 1 ? weight : undefined,
      };
    }
  }
  return undefined;
}

/** What a keyed write does: what it made, or why it is refused. */
export type KeyedWrite<T, K extends MadeKind> = (
  replay: MadeOf<K> | undefined,
) => Promise<{ ok: T; made: MadeOf<K> } | { error: WriteRefusal }>;

/**
 * Runs `write` with the idempotency key, if any, as `keyed()` does in the Project object
 * (src/project/threads.ts): a key already used for the same request hands `write` what the first
 * write made, one used for another request is refused, a refused write records no key, and a first
 * write counts as `weight` writes against the quotas of `writer` and is refused over them, but for
 * a change of the Project's settings. A refused write undoes what it wrote before it was refused.
 */
export async function keyed<T, K extends MadeKind>(
  transaction: ProjectTransaction,
  writer: Writer,
  now: number,
  idempotency: Idempotency | undefined,
  kind: K,
  write: KeyedWrite<T, K>,
  weight = 1,
): Promise<Written<T>> {
  const { client, project } = transaction;
  await client.query("SAVEPOINT keyed_write");
  const refused = async (error: WriteRefusal): Promise<Written<T>> => {
    await client.query("ROLLBACK TO SAVEPOINT keyed_write");
    return { error };
  };
  const first = async (): Promise<Written<T>> => {
    const exceeded =
      kind === "project" ? undefined : await overQuota(transaction, writer, now, weight);
    if (exceeded !== undefined) {
      return refused(exceeded);
    }
    const result = await write(undefined);
    if ("error" in result) {
      return refused(result.error);
    }
    if (result.made.kind !== kind) {
      throw new Error(`A write keyed as ${kind} made a pointer of kind ${result.made.kind}.`);
    }
    await client.query(
      `INSERT INTO writes (project_id, author_id, owner_id, at)
       SELECT $1, $2, $3, $4 FROM generate_series(1, $5)`,
      [project.id, writer.id, writer.ownerId, new Date(now), weight],
    );
    if (idempotency !== undefined) {
      const stored = pointers[kind].columns(result.made);
      await client.query(
        `INSERT INTO idempotency_keys (project_id, author_id, key, fingerprint, thread_id,
           message_id, entry_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          project.id,
          writer.id,
          idempotency.key,
          idempotency.fingerprint,
          stored.thread_id,
          stored.message_id,
          stored.entry_id,
          new Date(now),
        ],
      );
    }
    return { ok: result.ok, replayed: false };
  };
  if (idempotency === undefined) {
    return first();
  }
  await client.query("DELETE FROM idempotency_keys WHERE project_id = $1 AND created_at <= $2", [
    project.id,
    new Date(now - idempotencyWindow),
  ]);
  const { rows } = await client.query<KeptRow & { fingerprint: string }>(
    `SELECT fingerprint, thread_id, message_id, entry_id FROM idempotency_keys
     WHERE project_id = $1 AND author_id = $2 AND key = $3`,
    [project.id, writer.id, idempotency.key],
  );
  const [kept] = rows;
  if (kept === undefined) {
    return first();
  }
  if (kept.fingerprint !== idempotency.fingerprint) {
    return refused({ code: "idempotency_key_reused" });
  }
  const result = await write(pointers[kind].read(kept));
  return "error" in result ? refused(result.error) : { ok: result.ok, replayed: true };
}

/**
 * The Message that the write of `authorId` with the key `idempotency` made, if the key is kept for
 * that same request; `reused` if it is kept for another one.
 */
export async function replayed(
  client: PoolClient,
  projectId: string,
  authorId: string,
  idempotency: Idempotency,
  now: number,
): Promise<MessageRecord | "reused" | undefined> {
  const { rows } = await client.query<{ fingerprint: string; message_id: string | null }>(
    `SELECT fingerprint, message_id FROM idempotency_keys
     WHERE project_id = $1 AND author_id = $2 AND key = $3 AND created_at > $4`,
    [projectId, authorId, idempotency.key, new Date(now - idempotencyWindow)],
  );
  const [kept] = rows;
  if (kept === undefined) {
    return undefined;
  }
  if (kept.fingerprint !== idempotency.fingerprint) {
    return "reused";
  }
  return kept.message_id === null ? undefined : readMessage(client, projectId, kept.message_id);
}

/** What refuses a Message addressed to the holder of a Task that never had one, if anything. */
async function holderRefusal(
  transaction: ProjectTransaction,
  to: ReadonlyArray<string>,
): Promise<WriteRefusal | undefined> {
  const taskId = await holderless(transaction, to);
  return taskId === undefined ? undefined : { code: "holder_not_found", taskId };
}

/**
 * Writes a Message at the next position, and puts its items in the Inboxes it reaches. Call it
 * under the lock of the Project's row.
 */
export async function insertMessage(
  transaction: ProjectTransaction,
  made: {
    readonly threadId: string;
    readonly messageId: string;
    readonly content: MessageContent;
    readonly supersedes: string | undefined;
    readonly repliesTo?: string | undefined;
  },
  author: Author,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const replied =
    made.repliesTo === undefined
      ? undefined
      : await readMessage(client, project.id, made.repliesTo);
  const content =
    replied === undefined
      ? await calledForHelp(transaction, made, author)
      : { ...made.content, to: await replyAddressees(transaction, made.content, replied, author) };
  await client.query(
    `INSERT INTO messages (project_id, id, position, thread_id, type, author_id, author_handle,
       session_id, body, links, verified, verdict, recipients, ack_required, supersedes, created_at,
       replies_to)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      project.id,
      made.messageId,
      await nextPosition(client, project.id),
      made.threadId,
      content.type,
      author.id,
      author.handle ?? null,
      author.sessionId ?? null,
      content.body,
      JSON.stringify(content.links),
      content.verified ?? null,
      content.verdict ?? null,
      JSON.stringify(content.to),
      content.ackRequired,
      made.supersedes ?? null,
      new Date(now),
      replied?.id ?? null,
    ],
  );
  if (replied !== undefined) {
    await answer(transaction, replied, made.messageId, author, now);
  }
  await client.query(
    `UPDATE threads SET message_count = message_count + 1, last_message_at = $3
     WHERE project_id = $1 AND id = $2`,
    [project.id, made.threadId, new Date(now)],
  );
  // A correction stands in for the Message it supersedes: the items of that one are settled, and
  // those addressed by the correction receive it.
  if (made.supersedes !== undefined) {
    const old = await readMessage(client, project.id, made.supersedes);
    for (const recipient of inboxRecipients(old?.to ?? [])) {
      if (recipient !== author.id) {
        await settle(client, recipient, messageKey(made.supersedes), now);
      }
    }
    await settleHolders(transaction, made.supersedes, now);
    // A question corrected by another question addressed to someone passes on the gates it holds
    // shut; corrected into another type or to nobody, it opens them, since no reply answers it
    // (ADR-0023).
    if (old?.type === "question") {
      await (content.type === "question" && inboxRecipients(content.to ?? []).length > 0
        ? questionPassed(transaction, made.supersedes, made.messageId)
        : questionEnded(transaction, made.supersedes, now));
    }
  }
  for (const recipient of inboxRecipients(content.to)) {
    if (recipient !== author.id) {
      await deliver(
        transaction,
        {
          recipient,
          key: messageKey(made.messageId),
          kind: content.ackRequired ? "ack_required" : "addressed",
          threadId: made.threadId,
          messageId: made.messageId,
        },
        now,
      );
    }
  }
  await addressHolders(
    transaction,
    {
      messageId: made.messageId,
      threadId: made.threadId,
      kind: content.ackRequired ? "ack_required" : "addressed",
    },
    content.to,
    author,
    now,
  );
}

/**
 * The content of a new Message that replies to none, with its addressees: those it names, or, for a
 * call for help that names nobody, the holder's Owner, and the Task's Author unless that is the
 * holder itself (ADR-0023). Only the holder of a Task's Lease writes a `blocker` in it.
 */
async function calledForHelp(
  { client, project }: ProjectTransaction,
  made: { readonly threadId: string; readonly content: MessageContent },
  author: Author,
): Promise<MessageContent> {
  const { content } = made;
  if (content.type !== "blocker" || content.to.length > 0) {
    return content;
  }
  const { rows } = await client.query<{ author_id: string }>(
    "SELECT author_id FROM threads WHERE project_id = $1 AND id = $2",
    [project.id, made.threadId],
  );
  const taskAuthor = rows[0]?.author_id;
  const to = [author.ownerId, ...(taskAuthor === undefined ? [] : [taskAuthor])];
  return { ...content, to: [...new Set(to)].filter((id) => id !== author.id) };
}

/**
 * Those a reply is addressed to (ADR-0023): those it names, or else the Author of the Message it
 * answers, unless that is its own Author. When that Message was written by the Session that holds
 * the Lease of its Task, the reply goes to the holder of the Task instead.
 */
async function replyAddressees(
  { client, project }: ProjectTransaction,
  content: MessageContent,
  replied: MessageRecord,
  author: Author,
): Promise<ReadonlyArray<string>> {
  if (content.to.length > 0) {
    return content.to;
  }
  const { rows } = await client.query(
    `SELECT 1 FROM messages AS m JOIN leases AS l
       ON l.project_id = m.project_id AND l.task_id = m.thread_id AND l.session_id = m.session_id
     WHERE m.project_id = $1 AND m.id = $2`,
    [project.id, replied.id],
  );
  if (rows.length > 0) {
    return author.sessionId !== undefined &&
      (await holdsLease(client, project.id, replied.threadId, author.sessionId))
      ? []
      : [`holder:${replied.threadId}`];
  }
  return replied.authorId === author.id ? [] : [replied.authorId];
}

/** Whether the Session `sessionId` holds the Lease of the Task `taskId`. */
async function holdsLease(
  client: PoolClient,
  projectId: string,
  taskId: string,
  sessionId: string,
): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT 1 FROM leases WHERE project_id = $1 AND task_id = $2 AND session_id = $3",
    [projectId, taskId, sessionId],
  );
  return rows.length > 0;
}

/**
 * What a reply from `author` does to the Message `replied` it answers (ADR-0023): from one of its
 * addressees, it settles their item for it, acknowledges it when that was asked, and answers it
 * when it is a `question` nobody of them answered yet.
 */
async function answer(
  transaction: ProjectTransaction,
  replied: MessageRecord,
  replyId: string,
  author: Author,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  if (!replied.to.includes(author.id)) {
    return;
  }
  await settle(client, author.id, messageKey(replied.id), now);
  // A Message corrected or deleted takes no acknowledgement, and is not answered: its correction is.
  if (replied.supersededBy !== undefined || replied.deleted !== undefined) {
    return;
  }
  if (replied.ackRequired) {
    await client.query(
      `INSERT INTO acknowledgements (project_id, message_id, author_id, acknowledged_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [project.id, replied.id, author.id, new Date(now)],
    );
  }
  if (replied.type === "question") {
    const { rowCount } = await client.query(
      `UPDATE messages SET answered_by = $3
       WHERE project_id = $1 AND id = $2 AND answered_by IS NULL`,
      [project.id, replied.id, replyId],
    );
    // Its answer opens the gates it held shut (ADR-0023).
    if (rowCount !== 0) {
      await questionEnded(transaction, replied.id, now);
    }
  }
}

/**
 * What the protocol of ADR-0023 refuses a new Message of `content` for, in a Thread of `kind`: a
 * type that only an operation writes, a type about a Task in a Discussion, or a Link of type
 * `thread` to what the Project does not have.
 */
async function protocolRefusal(
  client: PoolClient,
  projectId: string,
  kind: ThreadRecord["kind"],
  content: MessageContent,
  byOperation = false,
): Promise<WriteRefusal | undefined> {
  const { type } = content;
  if (!byOperation && byOperationOnly(type)) {
    return { code: "type_by_operation", type };
  }
  if (kind === "discussion" && (type === "progress" || type === "blocker")) {
    return { code: "type_not_in_discussion", type };
  }
  for (const link of content.links) {
    if (link.type === "thread" && !(await inProject(client, projectId, link.url))) {
      return { code: "link_not_in_project", id: link.url };
    }
  }
  return undefined;
}

/** Whether `id` names a Thread or a Message of the Project. */
async function inProject(client: PoolClient, projectId: string, id: string): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM threads WHERE project_id = $1 AND id = $2)
       OR EXISTS (SELECT 1 FROM messages WHERE project_id = $1 AND id = $2) AS found`,
    [projectId, id],
  );
  return rows[0]?.found === true;
}

/** Makes the Thread `made.threadId` of `kind` with its first Message. */
export async function openThread(
  transaction: ProjectTransaction,
  kind: ThreadRecord["kind"],
  made: { threadId: string; messageId: string; title: string; content: MessageContent },
  author: Author,
  now: number,
): Promise<WriteRefusal | undefined> {
  const { client, project } = transaction;
  const refused =
    (await holderRefusal(transaction, made.content.to)) ??
    (await protocolRefusal(client, project.id, kind, made.content));
  if (refused !== undefined) {
    return refused;
  }
  await client.query(
    `INSERT INTO threads (project_id, id, rank, kind, title, author_id, created_at, last_message_at)
     VALUES ($1, $2,
       (SELECT coalesce(max(rank), 0) + 1 FROM threads WHERE project_id = $1),
       $3, $4, $5, $6, $6)`,
    [project.id, made.threadId, kind, made.title, author.id, new Date(now)],
  );
  await insertMessage(
    transaction,
    {
      threadId: made.threadId,
      messageId: made.messageId,
      content: made.content,
      supersedes: undefined,
    },
    author,
    now,
  );
  return undefined;
}

/**
 * What would refuse the Message `made` of `author`, if anything: a missing Thread, a Message to
 * supersede that is not the Author's own and current, or an addressee the server cannot reach.
 */
export async function check(
  transaction: ProjectTransaction,
  made: {
    threadId: string;
    content: MessageContent;
    supersedes: string | undefined;
    repliesTo?: string | undefined;
    byOperation?: boolean | undefined;
  },
  author: Author,
): Promise<WriteRefusal | undefined> {
  const { client, project } = transaction;
  const found = await readThread(client, project.id, made.threadId);
  if (found === undefined) {
    return { code: "thread_not_found" };
  }
  const refused = await protocolRefusal(
    client,
    project.id,
    found.kind,
    made.content,
    made.byOperation,
  );
  if (refused !== undefined) {
    return refused;
  }
  if (made.repliesTo !== undefined) {
    const replied = await readMessage(client, project.id, made.repliesTo);
    if (replied === undefined || replied.threadId !== made.threadId) {
      return { code: "reply_not_in_thread" };
    }
    if (
      made.content.ackRequired &&
      (await replyAddressees(transaction, made.content, replied, author)).length === 0
    ) {
      return { code: "ack_without_addressees" };
    }
  }
  if (made.supersedes !== undefined) {
    const old = await readMessage(client, project.id, made.supersedes);
    if (old === undefined || old.threadId !== made.threadId) {
      return { code: "message_not_found" };
    }
    if (old.authorId !== author.id) {
      return { code: "not_author" };
    }
    if (old.supersededBy !== undefined) {
      return { code: "message_superseded", by: old.supersededBy };
    }
    if (old.deleted !== undefined) {
      return { code: "message_deleted" };
    }
  }
  return holderRefusal(transaction, made.content.to);
}

/** The Message `id`, which a write that made it found. */
export async function mustMessage(
  client: PoolClient,
  projectId: string,
  id: string,
): Promise<MessageRecord> {
  const found = await readMessage(client, projectId, id);
  if (found === undefined) {
    throw new Error(`The Message ${id} is missing.`);
  }
  return found;
}

/** The Thread `id`, which a write that made it found. */
export async function mustThread(
  client: PoolClient,
  projectId: string,
  id: string,
): Promise<ThreadRecord> {
  const found = await readThread(client, projectId, id);
  if (found === undefined) {
    throw new Error(`The Thread ${id} was not made.`);
  }
  return found;
}

/** Clears the content of the Message `id`, which only its Author may do, leaving a trace. */
export async function deleteMessage(
  transaction: ProjectTransaction,
  id: string,
  author: Author,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<MessageRecord>> {
  const { client, project } = transaction;
  return keyed<MessageRecord, "message">(
    transaction,
    author,
    now,
    idempotency,
    "message",
    async (replay) => {
      if (replay !== undefined) {
        return { ok: await mustMessage(client, project.id, replay.messageId), made: replay };
      }
      const found = await readMessage(client, project.id, id);
      if (found === undefined) {
        return { error: { code: "message_not_found" } };
      }
      if (found.authorId !== author.id) {
        return { error: { code: "not_author" } };
      }
      if (found.deleted === undefined) {
        await client.query(
          `UPDATE messages SET body = NULL, links = NULL, verified = NULL, deleted_at = $3,
           deleted_by = $4, position = $5
         WHERE project_id = $1 AND id = $2`,
          [project.id, id, new Date(now), author.id, await nextPosition(client, project.id)],
        );
        for (const recipient of inboxRecipients(found.to)) {
          await settle(client, recipient, messageKey(id), now);
        }
        await settleHolders(transaction, id, now);
        // A question deleted opens the gates it held shut (ADR-0023).
        if (found.type === "question") {
          await questionEnded(transaction, id, now);
        }
      }
      return {
        ok: await mustMessage(client, project.id, id),
        made: { kind: "message", threadId: found.threadId, messageId: id },
      };
    },
  );
}

/**
 * Records that `author`, to whom the Message `id` is addressed, acknowledged it, and settles the
 * item it put in their Inbox. Acknowledging it again changes nothing.
 */
export async function acknowledge(
  transaction: ProjectTransaction,
  id: string,
  author: Author,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<MessageRecord>> {
  const { client, project } = transaction;
  return keyed<MessageRecord, "message">(
    transaction,
    author,
    now,
    idempotency,
    "message",
    async (replay) => {
      if (replay !== undefined) {
        return { ok: await mustMessage(client, project.id, replay.messageId), made: replay };
      }
      const found = await readMessage(client, project.id, id);
      if (found === undefined) {
        return { error: { code: "message_not_found" } };
      }
      if (!found.to.includes(author.id) && !(await holdsItemOf(transaction, id, author.id))) {
        return { error: { code: "not_addressed" } };
      }
      if (found.deleted !== undefined) {
        return { error: { code: "message_deleted" } };
      }
      if (found.supersededBy !== undefined) {
        return { error: { code: "message_superseded", by: found.supersededBy } };
      }
      await client.query(
        `INSERT INTO acknowledgements (project_id, message_id, author_id, acknowledged_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [project.id, id, author.id, new Date(now)],
      );
      if (found.to.includes(author.id)) {
        await settle(client, author.id, messageKey(id), now);
      }
      // Acknowledged by the holder's Agent: its item follows no Lease any more.
      await settleHolders(transaction, id, now, author.id);
      return {
        ok: await mustMessage(client, project.id, id),
        made: { kind: "message", threadId: found.threadId, messageId: id },
      };
    },
  );
}
