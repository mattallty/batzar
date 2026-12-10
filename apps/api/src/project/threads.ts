/**
 * Threads and Messages of a Project (ADR-0007), which the server keeps (src/server/threads.ts). A
 * Message is never edited; a correction is a new Message that supersedes it, and a deletion
 * clears its content and leaves a trace. Every Message takes the next position in the Project,
 * which a read cursor points at, so that a reader that goes on from its cursor never skips or
 * repeats one (ADR-0009). A deletion moves the Message to the next position too, so that a reader
 * already past it learns of the deletion: read cursors never miss a change (ADR-0007). Times are
 * milliseconds since the epoch.
 */

import type { Independence, PolicyRefusal, ReviewerSet } from "./review-policy.ts";
import type { MaintainerRefusal } from "./maintainers.ts";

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
