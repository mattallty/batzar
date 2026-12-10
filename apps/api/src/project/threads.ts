/**
 * Threads and Messages inside a Project object (ADR-0007): the storage behind its methods. A
 * Message is never edited; a correction is a new Message that supersedes it, and a deletion
 * clears its content and leaves a trace. Every Message takes the next position in the Project,
 * which a read cursor points at, so that a reader that goes on from its cursor never skips or
 * repeats one (ADR-0009). A deletion moves the Message to the next position too, so that a reader
 * already past it learns of the deletion: read cursors never miss a change (ADR-0007). Times are
 * milliseconds since the epoch.
 */

import type { Independence, PolicyRefusal, ReviewerSet } from "./review-policy.ts";
import type { MaintainerRefusal } from "./maintainers.ts";
import { z } from "zod";
import { idempotencyWindow } from "../idempotency.ts";
import type { Idempotency } from "../idempotency.ts";
import { quotaWindowMs } from "../limits.ts";
import { projectLimits } from "./limits.ts";
import { addressHolders, inboxRecipients, noHolderTask, settleHolders } from "./holders.ts";
import { send } from "./outbox.ts";
import { indexBody, indexTitle, unindex } from "./search.ts";

/** The closed list of Message types (docs/spec.md, "Domain rules"). */
export const messageTypes = [
  "note",
  "question",
  "finding",
  "decision",
  "blocker",
  "progress",
  "handoff",
  "result",
  "review",
] as const;

export type MessageType = (typeof messageTypes)[number];

/** The kinds of Link a Message may carry. */
export const linkTypes = ["url", "commit", "file", "issue", "pull_request", "thread"] as const;

export type LinkType = (typeof linkTypes)[number];

/**
 * A typed reference from a Message to something kept outside the service, or, of type `thread`,
 * to a Thread or a Message of the same Project, whose identifier `url` then holds (ADR-0023).
 */
export interface Link {
  readonly type: LinkType;
  readonly url: string;
  readonly title?: string;
}

const storedLinks = z.array(
  z.object({ type: z.enum(linkTypes), url: z.string(), title: z.string().optional() }),
);
const storedRecipients = z.array(z.string());
const storedAcknowledgements = z.array(z.tuple([z.string(), z.number()]));

/** The key of the item a Message puts in the Inbox of each one it is addressed to. */
export function messageKey(messageId: string): string {
  return `message:${messageId}`;
}

/** Who makes a write: an Agent, and the Owner whose quota it shares (ADR-0008). */
export interface Writer {
  readonly id: string;
  readonly ownerId: string;
}

/** The Author of a write, and the Session it comes from. */
export interface Author extends Writer {
  readonly handle: string | undefined;
  readonly sessionId: string | undefined;
}

/** What a new Message says. */
export interface MessageContent {
  readonly type: MessageType;
  readonly body: string;
  readonly links: ReadonlyArray<Link>;
  readonly to: ReadonlyArray<string>;
  readonly ackRequired: boolean;
  /** What a `result` says was verified: its evidence besides its Links. */
  readonly verified?: string | undefined;
  /** What a `review` of a Task decides. */
  readonly verdict?: Verdict | undefined;
}

/** What a `review` of a Task decides: the Task is done, or goes back to work. */
export const verdicts = ["approve", "request_changes"] as const;
export type Verdict = (typeof verdicts)[number];

export interface MessageRecord {
  /**
   * The position of the Message in the Project, which a read cursor points at: where it was
   * written, or where it was deleted, so that a reader past it learns of the deletion.
   */
  readonly position: number;
  readonly id: string;
  readonly threadId: string;
  readonly type: MessageType;
  readonly authorId: string;
  readonly authorHandle: string | undefined;
  /** `undefined` once deleted. */
  readonly body: string | undefined;
  /** `undefined` once deleted. */
  readonly links: ReadonlyArray<Link> | undefined;
  /** What a `result` says was verified; `undefined` once deleted, or if it says nothing. */
  readonly verified: string | undefined;
  /** What a `review` of a Task decided. It stays once the Message is deleted. */
  readonly verdict: Verdict | undefined;
  readonly to: ReadonlyArray<string>;
  readonly ackRequired: boolean;
  /** Who of those it is addressed to acknowledged it, and when. */
  readonly acknowledgedBy: ReadonlyArray<{ readonly id: string; readonly at: number }>;
  readonly supersedes: string | undefined;
  readonly supersededBy: string | undefined;
  readonly createdAt: number;
  readonly deleted: { readonly by: string; readonly at: number } | undefined;
  /** The Message of the same Thread this one replies to, if any (ADR-0023; the server only). */
  readonly repliesTo?: string | undefined;
  /** For a `question` addressed to someone, the first reply from one of them (ADR-0023). */
  readonly answeredBy?: string | undefined;
  /** Who dismissed it as a proposal for the Brief, and when (ADR-0023). */
  readonly dismissed?: { readonly by: string; readonly at: number } | undefined;
}

export interface ThreadRecord {
  readonly id: string;
  readonly kind: "discussion" | "task";
  readonly title: string;
  readonly authorId: string;
  readonly createdAt: number;
  readonly messageCount: number;
  readonly lastMessageAt: number;
}

/**
 * What was written in one Thread after a cursor: how many Messages, of which types, and who wrote
 * the latest. Counts only, never content, so that a catch-up stays short.
 */
export interface ThreadChange {
  readonly thread: ThreadRecord;
  /** Whether the Thread was opened after the cursor. */
  readonly opened: boolean;
  readonly messageCount: number;
  readonly byType: Readonly<Record<string, number>>;
  /** Who wrote the latest of them, or deleted it. */
  readonly lastAuthorId: string;
}

/** The Threads written in after a cursor, latest first, and how much was written in all. */
export interface ThreadChanges {
  readonly items: ReadonlyArray<ThreadChange>;
  readonly threadCount: number;
  readonly messageCount: number;
}

/** One page of Messages from a cursor: the position to go on from, and whether more follow. */
export interface MessagePage {
  readonly items: ReadonlyArray<MessageRecord>;
  readonly cursor: number;
  readonly more: boolean;
}

export interface ThreadPage {
  readonly items: ReadonlyArray<ThreadRecord>;
  readonly more: boolean;
}

/** What a write answers: what it made or changed, and whether it is the replay of a first write. */
export type Written<T> =
  | { readonly ok: T; readonly replayed: boolean }
  | { readonly error: WriteRefusal };

export type WriteRefusal =
  | { readonly code: "thread_not_found" }
  | { readonly code: "message_not_found" }
  | { readonly code: "not_author" }
  | { readonly code: "message_superseded"; readonly by: string }
  | { readonly code: "message_deleted" }
  | { readonly code: "not_addressed" }
  | { readonly code: "holder_not_found"; readonly taskId: string }
  | { readonly code: "idempotency_key_reused" }
  | ProtocolRefusal
  | QuotaExceeded
  | TaskRefusal
  | BriefRefusal
  | PolicyRefusal
  | MaintainerRefusal;

/**
 * A write over the hourly quota of its Agent, or of the Agents of its Owner together (ADR-0008).
 * `retryAt` is when the oldest write counted leaves the window, in milliseconds since the epoch.
 */
export interface QuotaExceeded {
  readonly code: "quota_exceeded";
  readonly scope: "agent" | "owner";
  readonly limit: number;
  readonly retryAt: number;
  /** Whether the Owner wrote it themself: their writes count with their Agents' only. */
  readonly byOwner: boolean;
  /** How many writes it counted as, when more than one: a plan of Tasks (ADR-0023). */
  readonly writes?: number | undefined;
}

/** What the protocol of ADR-0023 refuses a new Message for, on the server. */
/** The types of Message that only an operation writes (ADR-0023): never an Author by hand. */
export const operationTypes = ["handoff", "result", "review"] as const;
export type OperationType = (typeof operationTypes)[number];

/** Whether only an operation writes a Message of `type`. */
export function byOperationOnly(type: MessageType): type is OperationType {
  return operationTypes.some((each) => each === type);
}

export type ProtocolRefusal =
  /** A `handoff`, a `result` or a `review`, which only their operations write. */
  | { readonly code: "type_by_operation"; readonly type: OperationType }
  /** A `progress` or a `blocker`, which are about a Task, in a Discussion. */
  | { readonly code: "type_not_in_discussion"; readonly type: MessageType }
  /** A reply to a Message that is not in the same Thread. */
  | { readonly code: "reply_not_in_thread" }
  /** A reply that requires an acknowledgement and reaches nobody: it answers its own Author. */
  | { readonly code: "ack_without_addressees" }
  /** A Link of type `thread` to a Thread or a Message the Project does not have. */
  | { readonly code: "link_not_in_project"; readonly id: string };

/** What a write on the Brief is refused for (ADR-0007). */
export type BriefRefusal =
  | { readonly code: "not_maintainer" }
  | { readonly code: "brief_entry_not_found" }
  | { readonly code: "not_pinnable"; readonly type: MessageType }
  | { readonly code: "message_pinned"; readonly entry: string }
  | { readonly code: "brief_full"; readonly max: number }
  | { readonly code: "not_proposal" };

/** What a write on a Task is refused for (ADR-0007). */
export type TaskRefusal =
  | { readonly code: "task_not_found" }
  | { readonly code: "session_ended" }
  | { readonly code: "lease_not_held" }
  | {
      readonly code: "lease_held";
      readonly holder: {
        readonly sessionId: string;
        readonly agentId: string;
        readonly until: number;
      };
    }
  | { readonly code: "task_waiting"; readonly on: ReadonlyArray<string> }
  | { readonly code: "no_ready_task" }
  | { readonly code: "task_closed"; readonly state: "done" | "cancelled" }
  | { readonly code: "evidence_required" }
  | { readonly code: "task_not_in_review"; readonly state: string }
  | { readonly code: "message_type_reserved"; readonly type: MessageType }
  | { readonly code: "call_for_help_standing"; readonly id: string }
  | { readonly code: "not_allowed"; readonly reason: string }
  | { readonly code: "dependency_cycle"; readonly path: ReadonlyArray<string> }
  | { readonly code: "too_many_dependencies"; readonly max: number }
  | { readonly code: "gate_refused"; readonly id: string; readonly reason: string }
  | { readonly code: "not_reviewer"; readonly reviewers: ReviewerSet }
  | { readonly code: "not_independent"; readonly independence: Independence }
  | { readonly code: "addressee_not_reviewer"; readonly addressees: ReadonlyArray<string> };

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
  ack_required: number;
  supersedes: string | null;
  superseded_by: string | null;
  created_at: number;
  deleted_at: number | null;
  deleted_by: string | null;
  acknowledged_by: string;
};

type ThreadRow = {
  id: string;
  kind: "discussion" | "task";
  title: string;
  author_id: string;
  created_at: number;
  message_count: number;
  last_message_at: number;
};

const messageColumns = `position, id, thread_id, type, author_id, author_handle, body, links, verified, verdict, recipients,
  ack_required, supersedes, created_at, deleted_at, deleted_by,
  (SELECT next.id FROM messages AS next WHERE next.supersedes = messages.id) AS superseded_by,
  (SELECT json_group_array(json_array(a.author_id, a.acknowledged_at)) FROM
    (SELECT author_id, acknowledged_at FROM acknowledgements WHERE message_id = messages.id
     ORDER BY acknowledged_at, author_id) AS a) AS acknowledged_by`;

const threadColumns = "id, kind, title, author_id, created_at, message_count, last_message_at";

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
    ackRequired: row.ack_required === 1,
    acknowledgedBy: storedAcknowledgements
      .parse(JSON.parse(row.acknowledged_by))
      .map(([id, at]) => ({ id, at })),
    supersedes: row.supersedes ?? undefined,
    supersededBy: row.superseded_by ?? undefined,
    createdAt: row.created_at,
    deleted:
      row.deleted_at === null || row.deleted_by === null
        ? undefined
        : { by: row.deleted_by, at: row.deleted_at },
  };
}

function thread(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    authorId: row.author_id,
    createdAt: row.created_at,
    messageCount: row.message_count,
    lastMessageAt: row.last_message_at,
  };
}

/**
 * The next position in the Project's order, which Messages and Tasks share, so that one read
 * cursor follows both. Call it inside the transaction of the write that takes it.
 */
export function nextPosition(sql: SqlStorage): number {
  return sql.exec<{ last: number }>("UPDATE positions SET last = last + 1 RETURNING last").one()
    .last;
}

/**
 * What an idempotent write made, by kind (ADR-0014): the pointer that its key keeps, never a copy
 * of the content. Each writer of `keyed()` records its own kind and reads back only that kind.
 */
interface Pointers {
  /** A Message it wrote, in its Thread: a new Discussion or Task, or a Message in one. */
  readonly message: { readonly threadId: string; readonly messageId: string };
  /** A Task it changed without writing a Message: its Lease or its Dependencies. */
  readonly task: { readonly threadId: string };
  /** A Brief entry it made or ended, with the Thread of the entry's Message. */
  readonly entry: { readonly threadId: string; readonly entryId: string };
  /** The settings of the Project it changed. */
  readonly project: { readonly projectId: string };
}

/** The kinds of pointer a key keeps. */
export type MadeKind = keyof Pointers;

/** The pointer of the kind `K`. */
export type MadeOf<K extends MadeKind> = { readonly kind: K } & Pointers[K];

/** A key as the table `idempotency_keys` keeps it. */
type KeptRow = {
  thread_id: string;
  message_id: string | null;
  entry_id: string | null;
};

/** A column a pointer of its kind always sets, read back from a kept key. */
function required(value: string | null, column: string): string {
  if (value === null) {
    throw new Error(`An idempotency key is missing its ${column}.`);
  }
  return value;
}

/** For each kind of pointer, how a key keeps it and reads it back. */
type Keeping = {
  readonly [K in MadeKind]: {
    readonly columns: (made: MadeOf<K>) => KeptRow;
    readonly read: (row: KeptRow) => MadeOf<K>;
  };
};

/**
 * How each kind of pointer is kept in the columns of `idempotency_keys`, and read back. A kept key
 * is read as the kind of the write that replays it: a key replays only for the same request, so for
 * the write that recorded it. Keys kept before the pointer had a kind read back the same, from the
 * columns that their kind sets.
 */
const pointers: Keeping = {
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
  // The column `thread_id` holds the Project's identifier for this kind, which has no Thread.
  project: {
    columns: (made) => ({ thread_id: made.projectId, message_id: null, entry_id: null }),
    read: (row) => ({ kind: "project", projectId: row.thread_id }),
  },
};

/**
 * The write quota `writer` has reached at `now`, if any: the writes of the last hour by the Agent,
 * and by all the Agents of its Owner, in a sliding window (ADR-0008). An Owner who writes
 * themself counts in the second only, with their Agents (user story 81). Purges the older rows.
 */
function overQuota(sql: SqlStorage, writer: Writer, now: number): QuotaExceeded | undefined {
  const quotas = projectLimits(sql);
  const since = now - quotaWindowMs;
  sql.exec("DELETE FROM writes WHERE at <= ?", since);
  const byOwner = writer.id === writer.ownerId;
  const counted = [
    { scope: "agent", column: "author_id", id: writer.id, limit: quotas.writesPerAgent },
    { scope: "owner", column: "owner_id", id: writer.ownerId, limit: quotas.writesPerOwner },
  ] as const;
  for (const { scope, column, id, limit } of byOwner ? counted.slice(1) : counted) {
    const { count } = sql
      .exec<{ count: number }>(`SELECT count(*) AS count FROM writes WHERE ${column} = ?`, id)
      .one();
    if (count >= limit) {
      // Room for one more write comes when all but `limit - 1` of the writes counted have left.
      const { at } = sql
        .exec<{ at: number }>(
          `SELECT at FROM writes WHERE ${column} = ? ORDER BY at LIMIT 1 OFFSET ?`,
          id,
          count - limit,
        )
        .one();
      return { code: "quota_exceeded", scope, limit, retryAt: at + quotaWindowMs, byOwner };
    }
  }
  return undefined;
}

/**
 * Runs `write` in one transaction with the idempotency key, if any: a key already used for the
 * same request hands `write` what the first write made, as a pointer of its `kind`, and one used
 * for another request is refused. A write that is refused records no key, so that it can be
 * corrected and sent again. A write that is not a replay counts against the quotas of `writer`
 * and is refused over them, but for a change of the Project's settings, which is never refused;
 * a replay neither counts nor is refused.
 */
export function keyed<T, K extends MadeKind>(
  storage: DurableObjectStorage,
  writer: Writer,
  now: number,
  idempotency: Idempotency | undefined,
  kind: K,
  write: (replay: MadeOf<K> | undefined) => { ok: T; made: MadeOf<K> } | { error: WriteRefusal },
): Written<T> {
  const { sql } = storage;
  // A first write: refused over quota, and counted once it succeeds.
  const first = (): { ok: T; made: MadeOf<K> } | { error: WriteRefusal } => {
    // A change of the Project's settings counts, but is never refused: a Maintainer whose quota
    // is spent may still raise it.
    const exceeded = kind === "project" ? undefined : overQuota(sql, writer, now);
    if (exceeded !== undefined) {
      return { error: exceeded };
    }
    const result = write(undefined);
    if (!("error" in result)) {
      sql.exec(
        "INSERT INTO writes (author_id, owner_id, at) VALUES (?, ?, ?)",
        writer.id,
        writer.ownerId,
        now,
      );
    }
    return result;
  };
  try {
    return keyedWrite(storage, writer, now, idempotency, kind, first, write);
  } catch (error) {
    // A Message addressed to the holder of a Task that has none: the transaction rolled back.
    const taskId = noHolderTask(error);
    if (taskId !== undefined) {
      return { error: { code: "holder_not_found", taskId } };
    }
    throw error;
  }
}

function keyedWrite<T, K extends MadeKind>(
  storage: DurableObjectStorage,
  writer: Writer,
  now: number,
  idempotency: Idempotency | undefined,
  kind: K,
  first: () => { ok: T; made: MadeOf<K> } | { error: WriteRefusal },
  write: (replay: MadeOf<K> | undefined) => { ok: T; made: MadeOf<K> } | { error: WriteRefusal },
): Written<T> {
  const { sql } = storage;
  return storage.transactionSync((): Written<T> => {
    if (idempotency === undefined) {
      const result = first();
      return "error" in result ? result : { ok: result.ok, replayed: false };
    }
    sql.exec("DELETE FROM idempotency_keys WHERE created_at <= ?", now - idempotencyWindow);
    const [kept] = sql
      .exec<KeptRow & { fingerprint: string }>(
        "SELECT fingerprint, thread_id, message_id, entry_id FROM idempotency_keys WHERE author_id = ? AND key = ?",
        writer.id,
        idempotency.key,
      )
      .toArray();
    if (kept !== undefined) {
      if (kept.fingerprint !== idempotency.fingerprint) {
        return { error: { code: "idempotency_key_reused" } };
      }
      const result = write(pointers[kind].read(kept));
      return "error" in result ? result : { ok: result.ok, replayed: true };
    }
    const result = first();
    if ("error" in result) {
      return result;
    }
    if (result.made.kind !== kind) {
      throw new Error(`A write keyed as ${kind} made a pointer of kind ${result.made.kind}.`);
    }
    const stored = pointers[kind].columns(result.made);
    sql.exec(
      "INSERT INTO idempotency_keys (author_id, key, fingerprint, thread_id, message_id, entry_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      writer.id,
      idempotency.key,
      idempotency.fingerprint,
      stored.thread_id,
      stored.message_id,
      stored.entry_id,
      now,
    );
    return { ok: result.ok, replayed: false };
  });
}

/**
 * Checks a write in a Thread inside its transaction, and refuses it if the Thread forbids it: a
 * Task decides who may write which type of Message in it.
 */
export type Guard = (
  thread: ThreadRecord,
  content: MessageContent,
  supersedes: MessageRecord | undefined,
) => WriteRefusal | undefined;

/**
 * Runs after a Message is written or deleted, inside the same transaction: what the Thread does of
 * it. `written` is the Message as it now stands, `replaced` the one it superseded, if any.
 */
export type AfterWrite = (written: MessageRecord, replaced: MessageRecord | undefined) => void;

/** The Threads and Messages of one Project object. */
export class Threads {
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  get #sql(): SqlStorage {
    return this.#storage.sql;
  }

  thread(id: string): ThreadRecord | undefined {
    const [row] = this.#sql
      .exec<ThreadRow>(`SELECT ${threadColumns} FROM threads WHERE id = ?`, id)
      .toArray();
    return row === undefined ? undefined : thread(row);
  }

  message(id: string): MessageRecord | undefined {
    const [row] = this.#sql
      .exec<MessageRow>(`SELECT ${messageColumns} FROM messages WHERE id = ?`, id)
      .toArray();
    return row === undefined ? undefined : message(row);
  }

  /** The Threads after `after`, by identifier, so oldest first. */
  threads(page: { after: string | undefined; limit: number }): ThreadPage {
    const rows = this.#sql
      .exec<ThreadRow>(
        `SELECT ${threadColumns} FROM threads
         WHERE rowid > coalesce((SELECT rowid FROM threads WHERE id = ?), 0)
         ORDER BY rowid LIMIT ?`,
        page.after ?? null,
        page.limit + 1,
      )
      .toArray();
    return { items: rows.slice(0, page.limit).map(thread), more: rows.length > page.limit };
  }

  /**
   * The Messages written after the position `after`, in the order they were written, of one
   * Thread or of the whole Project. The cursor of the answer is the position of the last one
   * returned, or `after` when none is.
   */
  messages(page: { after: number; limit: number; threadId?: string }): MessagePage {
    // Two statements rather than one optional filter, so that a Thread read uses its index.
    const rows = (
      page.threadId === undefined
        ? this.#sql.exec<MessageRow>(
            `SELECT ${messageColumns} FROM messages WHERE position > ? ORDER BY position LIMIT ?`,
            page.after,
            page.limit + 1,
          )
        : this.#sql.exec<MessageRow>(
            `SELECT ${messageColumns} FROM messages
             WHERE thread_id = ? AND position > ? ORDER BY position LIMIT ?`,
            page.threadId,
            page.after,
            page.limit + 1,
          )
    ).toArray();
    const items = rows.slice(0, page.limit).map(message);
    return { items, cursor: items.at(-1)?.position ?? page.after, more: rows.length > page.limit };
  }

  /** The position of the latest change in the Project: a cursor past everything there is. */
  head(): number {
    return this.#sql.exec<{ last: number }>("SELECT last FROM positions").one().last;
  }

  /**
   * The Threads written in after the position `after`, the latest written in first, up to
   * `limit` of them, with counts of all that was written.
   */
  changes(after: number, limit: number): ThreadChanges {
    const totals = this.#sql
      .exec<{ messages: number; threads: number }>(
        `SELECT count(*) AS messages, count(DISTINCT thread_id) AS threads FROM messages
         WHERE position > ?`,
        after,
      )
      .one();
    const touched = this.#sql
      .exec<{ thread_id: string; messages: number; last: number }>(
        `SELECT thread_id, count(*) AS messages, max(position) AS last FROM messages
         WHERE position > ? GROUP BY thread_id ORDER BY last DESC LIMIT ?`,
        after,
        limit,
      )
      .toArray();
    const items = touched.flatMap((row): Array<ThreadChange> => {
      const found = this.thread(row.thread_id);
      if (found === undefined) {
        return [];
      }
      const byType = Object.fromEntries(
        this.#sql
          .exec<{ type: string; messages: number }>(
            `SELECT type, count(*) AS messages FROM messages WHERE thread_id = ? AND position > ?
             GROUP BY type ORDER BY type`,
            row.thread_id,
            after,
          )
          .toArray()
          .map(({ type, messages }) => [type, messages]),
      );
      const latest = this.#sql
        .exec<{ by: string }>(
          "SELECT coalesce(deleted_by, author_id) AS by FROM messages WHERE position = ?",
          row.last,
        )
        .one();
      const before = this.#sql
        .exec(
          "SELECT 1 FROM messages WHERE thread_id = ? AND position <= ? LIMIT 1",
          row.thread_id,
          after,
        )
        .toArray();
      return [
        {
          thread: found,
          opened: before.length === 0,
          messageCount: row.messages,
          byType,
          lastAuthorId: latest.by,
        },
      ];
    });
    return { items, threadCount: totals.threads, messageCount: totals.messages };
  }

  /** Opens a Discussion with its first Message. */
  openDiscussion(
    made: { threadId: string; messageId: string; title: string; content: MessageContent },
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ thread: ThreadRecord; message: MessageRecord }> {
    return keyed(this.#storage, author, now, idempotency, "message", (replay) => {
      if (replay === undefined) {
        this.open("discussion", made, author, now);
      }
      return this.#made(
        replay ?? { kind: "message", threadId: made.threadId, messageId: made.messageId },
      );
    });
  }

  /**
   * Makes the Thread `made.threadId` of `kind` with its first Message. Call it inside the
   * transaction of the write.
   */
  open(
    kind: ThreadRecord["kind"],
    made: { threadId: string; messageId: string; title: string; content: MessageContent },
    author: Author,
    now: number,
  ): void {
    this.#sql.exec(
      "INSERT INTO threads (id, kind, title, author_id, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)",
      made.threadId,
      kind,
      made.title,
      author.id,
      now,
      now,
    );
    indexTitle(this.#sql, made.threadId, made.title);
    this.insert(made.threadId, made.messageId, made.content, undefined, author, now);
  }

  /**
   * Writes a Message in a Thread, superseding the Message `supersedes` if given. `guard` may
   * refuse it for what the Thread is.
   */
  writeMessage(
    made: {
      threadId: string;
      messageId: string;
      content: MessageContent;
      supersedes: string | undefined;
    },
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
    guard?: Guard,
    after?: AfterWrite,
  ): Written<MessageRecord> {
    return keyed(this.#storage, author, now, idempotency, "message", (replay) => {
      if (replay !== undefined) {
        return this.#found(replay);
      }
      const refused = this.check(made, author, guard);
      if (refused !== undefined) {
        return { error: refused };
      }
      this.insert(made.threadId, made.messageId, made.content, made.supersedes, author, now);
      const found = this.#found({
        kind: "message",
        threadId: made.threadId,
        messageId: made.messageId,
      });
      after?.(found.ok, made.supersedes === undefined ? undefined : this.message(made.supersedes));
      return found;
    });
  }

  /**
   * What would refuse the Message `made` of `author`, if anything: a missing Thread, a Message to
   * supersede that is not the Author's own and current, or the Thread's `guard`.
   */
  check(
    made: { threadId: string; content: MessageContent; supersedes: string | undefined },
    author: Author,
    guard?: Guard,
  ): WriteRefusal | undefined {
    const found = this.thread(made.threadId);
    if (found === undefined) {
      return { code: "thread_not_found" };
    }
    let old: MessageRecord | undefined;
    if (made.supersedes !== undefined) {
      old = this.message(made.supersedes);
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
    return guard?.(found, made.content, old);
  }

  /**
   * Clears the content of the Message `id`, which only its Author may do, and records who did
   * it and when. Deleting it again changes nothing.
   */
  deleteMessage(
    id: string,
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
    after?: AfterWrite,
  ): Written<MessageRecord> {
    return keyed(this.#storage, author, now, idempotency, "message", (replay) => {
      if (replay !== undefined) {
        return this.#found(replay);
      }
      const found = this.message(id);
      if (found === undefined) {
        return { error: { code: "message_not_found" } };
      }
      if (found.authorId !== author.id) {
        return { error: { code: "not_author" } };
      }
      if (found.deleted === undefined) {
        this.#sql.exec(
          `UPDATE messages SET body = NULL, links = NULL, verified = NULL, deleted_at = ?,
             deleted_by = ?, position = ?
           WHERE id = ?`,
          now,
          author.id,
          nextPosition(this.#sql),
          id,
        );
        unindex(this.#sql, id);
        send(
          this.#sql,
          inboxRecipients(found.to).map((recipient) => ({
            recipient,
            action: "settle" as const,
            key: messageKey(id),
          })),
          now,
        );
        settleHolders(this.#sql, id, now);
        after?.(found, undefined);
      }
      return this.#found({ kind: "message", threadId: found.threadId, messageId: id });
    });
  }

  /**
   * Records that `author`, to whom the Message `id` is addressed, acknowledged it, and settles
   * the item it put in their Inbox. Acknowledging it again changes nothing.
   */
  acknowledge(
    id: string,
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<MessageRecord> {
    return keyed(this.#storage, author, now, idempotency, "message", (replay) => {
      if (replay !== undefined) {
        return this.#found(replay);
      }
      const found = this.message(id);
      if (found === undefined) {
        return { error: { code: "message_not_found" } };
      }
      if (!found.to.includes(author.id) && !this.#holdsItemOf(id, author.id)) {
        return { error: { code: "not_addressed" } };
      }
      if (found.deleted !== undefined) {
        return { error: { code: "message_deleted" } };
      }
      if (found.supersededBy !== undefined) {
        return { error: { code: "message_superseded", by: found.supersededBy } };
      }
      this.#sql.exec(
        `INSERT INTO acknowledgements (message_id, author_id, acknowledged_at) VALUES (?, ?, ?)
         ON CONFLICT DO NOTHING`,
        id,
        author.id,
        now,
      );
      if (found.to.includes(author.id)) {
        send(this.#sql, [{ recipient: author.id, action: "settle", key: messageKey(id) }], now);
      }
      // Acknowledged by the holder's Agent: its item follows no Lease any more.
      settleHolders(this.#sql, id, now, author.id);
      return this.#found({ kind: "message", threadId: found.threadId, messageId: id });
    });
  }

  /**
   * Whether an item of the Message `id` for the holder of a Task is in the Inbox of `agentId`, or
   * was until that Agent acknowledged it.
   */
  #holdsItemOf(id: string, agentId: string): boolean {
    return (
      this.#sql
        .exec(
          `SELECT 1 FROM holder_items WHERE message_id = ?1 AND agent_id = ?2
           UNION ALL SELECT 1 FROM acknowledgements WHERE message_id = ?1 AND author_id = ?2
           LIMIT 1`,
          id,
          agentId,
        )
        .toArray().length > 0
    );
  }

  /**
   * The Message that the write of `author` with the key `idempotency` made, if the key is kept
   * for that same request; `reused` if it is kept for another one.
   */
  replayed(
    authorId: string,
    idempotency: Idempotency,
    now: number,
  ): MessageRecord | "reused" | undefined {
    const [kept] = this.#sql
      .exec<{ fingerprint: string; message_id: string | null }>(
        "SELECT fingerprint, message_id FROM idempotency_keys WHERE author_id = ? AND key = ? AND created_at > ?",
        authorId,
        idempotency.key,
        now - idempotencyWindow,
      )
      .toArray();
    if (kept === undefined) {
      return undefined;
    }
    if (kept.fingerprint !== idempotency.fingerprint) {
      return "reused";
    }
    return kept.message_id === null ? undefined : this.message(kept.message_id);
  }

  /** Writes a Message at the next position. Call it inside the transaction of the write. */
  insert(
    threadId: string,
    messageId: string,
    content: MessageContent,
    supersedes: string | undefined,
    author: Author,
    now: number,
  ): void {
    this.#sql.exec(
      `INSERT INTO messages (position, id, thread_id, type, author_id, author_handle, session_id,
         body, links, verified, verdict, recipients, ack_required, supersedes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      nextPosition(this.#sql),
      messageId,
      threadId,
      content.type,
      author.id,
      author.handle ?? null,
      author.sessionId ?? null,
      content.body,
      JSON.stringify(content.links),
      content.verified ?? null,
      content.verdict ?? null,
      JSON.stringify(content.to),
      content.ackRequired ? 1 : 0,
      supersedes ?? null,
      now,
    );
    indexBody(this.#sql, threadId, messageId, content.body);
    this.#sql.exec(
      "UPDATE threads SET message_count = message_count + 1, last_message_at = ? WHERE id = ?",
      now,
      threadId,
    );
    // A correction stands in for the Message it supersedes: the items of that one are settled,
    // and those addressed by the correction receive it.
    const settled =
      supersedes === undefined
        ? []
        : inboxRecipients(this.message(supersedes)?.to ?? [])
            .filter((recipient) => recipient !== author.id)
            .map((recipient) => ({
              recipient,
              action: "settle" as const,
              key: messageKey(supersedes),
            }));
    if (supersedes !== undefined) {
      settleHolders(this.#sql, supersedes, now);
    }
    send(
      this.#sql,
      [
        ...settled,
        ...inboxRecipients(content.to)
          .filter((recipient) => recipient !== author.id)
          .map((recipient) => ({
            recipient,
            action: "deliver" as const,
            key: messageKey(messageId),
            kind: content.ackRequired ? ("ack_required" as const) : ("addressed" as const),
            threadId,
            messageId,
          })),
      ],
      now,
    );
    addressHolders(
      this.#sql,
      { messageId, threadId, kind: content.ackRequired ? "ack_required" : "addressed" },
      content.to,
      author,
      now,
    );
  }

  #made(made: MadeOf<"message">) {
    const madeThread = this.thread(made.threadId);
    const madeMessage = this.message(made.messageId);
    if (madeThread === undefined || madeMessage === undefined) {
      throw new Error(`The Thread ${made.threadId} was not made.`);
    }
    return { ok: { thread: madeThread, message: madeMessage }, made };
  }

  #found(made: MadeOf<"message">) {
    const found = this.message(made.messageId);
    if (found === undefined) {
      throw new Error(`The Message ${made.messageId} is missing.`);
    }
    return { ok: found, made };
  }
}
