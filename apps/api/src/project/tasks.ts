/**
 * Tasks and Leases inside a Project object (ADR-0007). A Task is a Thread that tracks a piece of
 * work: it waits on its Dependencies, one Session at a time holds it by Lease, and it closes on a
 * `result` Message that carries evidence. A Lease is renewed by its Session's calls in the
 * Project and lapses after the Project's Lease timeout without one, or when its Session ends. A call for help is
 * the `blocker` Message the holder writes, and it stands until the holder supersedes it or the
 * Lease ends. When the Project's review policy is on, a `result` sends the Task to `in_review`,
 * where it keeps its Lease until a `review` by one of the reviewers the policy names approves it
 * or asks for changes (ADR-0019). Every
 * change of a Task moves it to the next position of the Project's order, so that a reader that
 * goes on from its cursor learns of it. Times are milliseconds since the epoch.
 */

import { z } from "zod";
import type { Idempotency } from "../idempotency.ts";
import { isMaintainer } from "./maintainers.ts";
import { projectLimits } from "./limits.ts";
import { keyed, nextPosition, Threads } from "./threads.ts";
import { followLease } from "./holders.ts";
import { send } from "./outbox.ts";
import type { Notice } from "./outbox.ts";
import { independent, readPolicy, reviewersOf, unmet } from "./review-policy.ts";
import type { Reviewer, ReviewPolicy } from "./review-policy.ts";
import type {
  Author,
  Guard,
  MadeOf,
  Verdict,
  MessageContent,
  MessageRecord,
  ThreadRecord,
  TaskRefusal,
  Written,
} from "./threads.ts";

/**
 * How long before it lapses a Lease's holder is warned, in its Inbox, that it is about to: the
 * same whatever the Project's Lease timeout, whose floor leaves at least as long before it.
 */
export const leaseWarning = 5 * 60 * 1000;

/**
 * How long a Lease taken or renewed now lasts without a call of its Session in the Project: the
 * Project's Lease timeout (docs/spec.md, "Defaults"), in milliseconds. A Lease keeps the timeout of
 * its latest renewal, so that a new one applies from the next.
 */
function leaseTimeout(sql: SqlStorage): number {
  return projectLimits(sql).leaseTimeoutMinutes * 60 * 1000;
}

/** The most Dependencies a Task has; on the server, the most Tasks and questions it waits on. */
export const maxDependencies = 20;

/**
 * The gates a write sets on a Task (ADR-0023): a date before which it may not be leased, and
 * `question` Messages of the Project, addressed to someone, that must be answered first.
 */
export interface Gates {
  readonly notBefore?: number | undefined;
  readonly questions?: ReadonlyArray<string> | undefined;
}

/** A change of a Task's priority and gates (ADR-0023). */
export type TaskChange = {
  readonly priority?: Priority | undefined;
  /** A date to wait for, or `null` to lift the date it waits for. */
  readonly notBefore?: number | null | undefined;
  readonly questions?: ReadonlyArray<string> | undefined;
  readonly liftQuestions?: ReadonlyArray<string> | undefined;
};

/** One thing a Task still waits on (ADR-0023). */
export type Waiting =
  | { readonly kind: "task"; readonly id: string; readonly state: TaskState }
  | { readonly kind: "question"; readonly id: string }
  | { readonly kind: "date"; readonly at: number };

export const taskStates = ["open", "in_progress", "in_review", "done", "cancelled"] as const;
export type TaskState = (typeof taskStates)[number];

/**
 * How soon a ready Task should be taken (ADR-0023), most urgent first: ready Tasks are taken by
 * priority, then oldest first.
 */
export const priorities = ["urgent", "high", "normal", "low"] as const;
export type Priority = (typeof priorities)[number];

/** How many Tasks a plan creates at most, in one write (ADR-0023). */
export const maxPlan = 50;

/** How much of the body of its latest `progress` and `handoff` a Task shows. */
export const excerptLength = 280;

/** The latest Message of a type in a Task, with the start of its body. */
export interface Excerpt {
  readonly messageId: string;
  readonly authorId: string;
  readonly createdAt: number;
  readonly body: string;
  readonly truncated: boolean;
}

/**
 * Why a Lease lapsed, as its Task records it: `access_lost` when its Agent's Owner left the
 * Workspace or was removed from it (#95, the server only).
 */
export const lapseReasons = ["expired", "session_ended", "access_lost"] as const;
export type LapseReason = (typeof lapseReasons)[number];

/**
 * The Agent that takes, releases or closes a Task, in the Session that holds its Lease. The other
 * writes on a Task take an `Author`, an Owner in no Session included.
 */
export interface Actor extends Author {
  readonly sessionId: string;
  readonly ownerId: string;
}

export interface LeaseRecord {
  readonly sessionId: string;
  readonly agentId: string;
  readonly agentHandle: string;
  readonly takenAt: number;
  readonly expiresAt: number;
}

export interface TaskRecord {
  readonly id: string;
  readonly title: string;
  readonly state: TaskState;
  readonly authorId: string;
  readonly createdAt: number;
  readonly messageCount: number;
  readonly lastMessageAt: number;
  /** The position of its latest change in the Project's order. */
  readonly position: number;
  readonly changedAt: number;
  readonly dependsOn: ReadonlyArray<{ readonly id: string; readonly state: TaskState }>;
  /** Open, with no Dependency still open and no Lease. */
  readonly ready: boolean;
  readonly lease: LeaseRecord | undefined;
  /** The call for help standing on it: the holder's `blocker` Message. */
  readonly callForHelp:
    | { readonly messageId: string; readonly authorId: string; readonly since: number }
    | undefined;
  /** How its latest Lease lapsed, if one did since it was last taken. */
  readonly lapse: { readonly reason: LapseReason; readonly at: number } | undefined;
  /** How soon it should be taken; `normal` where the store keeps no priority (ADR-0023). */
  readonly priority?: Priority | undefined;
  /** The Task that replaces it, if it was cancelled with one (ADR-0023). */
  readonly replacedBy?: string | undefined;
  /**
   * What it still waits on, where the store runs ADR-0023: its Dependencies neither done nor
   * cancelled, its questions not answered yet, and its date if it has not come.
   */
  readonly waitingOn?: ReadonlyArray<Waiting> | undefined;
  /** Its latest `progress` and `handoff`, where the store runs ADR-0023. */
  readonly latestProgress?: Excerpt | undefined;
  readonly latestHandoff?: Excerpt | undefined;
  /**
   * The approval it passed with, under a review policy that returns a Task to its holder
   * (ADR-0019): it stays, open or in progress, until its holder lands the work and closes it.
   */
  readonly approval?: Approval | undefined;
}

/** The `review` Message that approved a Task returned to its holder, its Author, and when. */
export interface Approval {
  readonly messageId: string;
  readonly authorId: string;
  readonly at: number;
}

export interface TaskPage {
  readonly items: ReadonlyArray<TaskRecord>;
  readonly more: boolean;
}

/** The Tasks changed after a position, and the position to go on from. */
export interface TaskChanges {
  readonly items: ReadonlyArray<TaskRecord>;
  readonly cursor: number;
  readonly more: boolean;
}

/** Which Tasks a list keeps. */
export interface TaskFilter {
  readonly state?: TaskState | undefined;
  readonly ready?: boolean | undefined;
  readonly callForHelp?: boolean | undefined;
}

type TaskRow = {
  thread_id: string;
  title: string;
  state: TaskState;
  author_id: string;
  author_owner_id: string;
  created_at: number;
  message_count: number;
  last_message_at: number;
  position: number;
  changed_at: number;
  lapsed_at: number | null;
  lapse_reason: LapseReason | null;
};

type LeaseRow = {
  session_id: string;
  agent_id: string;
  agent_handle: string;
  taken_at: number;
  taken_position: number;
  renewed_at: number;
  timeout: number;
};

const taskColumns = `t.thread_id, th.title, t.state, th.author_id, t.author_owner_id, th.created_at,
  th.message_count, th.last_message_at, t.position, t.changed_at, t.lapsed_at, t.lapse_reason`;

const fromTasks = "FROM tasks AS t JOIN threads AS th ON th.id = t.thread_id";

/** A Task with a Dependency neither done nor cancelled, as an SQL condition on `t`. */
const waiting = `EXISTS (SELECT 1 FROM dependencies AS d JOIN tasks AS dt ON dt.thread_id = d.depends_on
  WHERE d.task_id = t.thread_id AND dt.state NOT IN ('done', 'cancelled'))`;

/**
 * The calls for help standing on the Task `task`, an SQL expression: the `blocker` Messages its
 * Lease holder wrote since taking it, neither superseded nor deleted.
 */
const standingOn = (task: string) => `FROM leases AS l
  JOIN messages AS m ON m.thread_id = l.task_id AND m.session_id = l.session_id
  WHERE l.task_id = ${task} AND m.type = 'blocker' AND m.position > l.taken_position
    AND m.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM messages AS n WHERE n.supersedes = m.id)`;

/** The call for help standing on the Task `?`, the latest one. */
const standing = `SELECT m.id, m.author_id, m.created_at ${standingOn("?")} ORDER BY m.position DESC LIMIT 1`;

/** A Task with a call for help standing, as an SQL condition on `t`. */
const callingForHelp = `EXISTS (SELECT 1 ${standingOn("t.thread_id")})`;

/** The Tasks of one Project object, with their Leases and Dependencies. */
export class Tasks {
  readonly #storage: DurableObjectStorage;
  readonly #threads: Threads;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
    this.#threads = new Threads(storage);
  }

  get #sql(): SqlStorage {
    return this.#storage.sql;
  }

  /** Lapses the Leases left without a call for longer than the timeout, at the time they lapsed. */
  lapse(now: number): void {
    this.#storage.transactionSync(() => {
      const expired = this.#sql
        .exec<{ task_id: string; expires_at: number }>(
          `SELECT task_id, renewed_at + timeout AS expires_at FROM leases
           WHERE renewed_at + timeout <= ? ORDER BY expires_at, task_id`,
          now,
        )
        .toArray();
      for (const lease of expired) {
        this.#reopen(lease.task_id, "expired", lease.expires_at);
      }
    });
  }

  /** Lapses the Leases of the Session `sessionId`, which ended at `now`. */
  endSession(sessionId: string, now: number): void {
    const held = this.#sql
      .exec<{ task_id: string }>(
        "SELECT task_id FROM leases WHERE session_id = ? ORDER BY task_id",
        sessionId,
      )
      .toArray();
    for (const lease of held) {
      this.#reopen(lease.task_id, "session_ended", now);
    }
  }

  /**
   * Ends every Lease of the Project, which is being deleted (ADR-0017). Their Tasks open again as
   * when a Session ends, and nobody is told: the deletion settles every Inbox instead.
   */
  endAll(now: number): void {
    const held = this.#sql
      .exec<{ task_id: string }>("SELECT task_id FROM leases ORDER BY task_id")
      .toArray();
    for (const lease of held) {
      this.#reopen(lease.task_id, "session_ended", now);
    }
  }

  /** Renews the Leases of the Session `sessionId`, which made a call in the Project at `now`. */
  renew(sessionId: string, now: number): void {
    const warned = this.#sql
      .exec<{ task_id: string; agent_id: string; warned_at: number }>(
        `SELECT task_id, agent_id, warned_at FROM leases
         WHERE session_id = ? AND renewed_at + timeout > ? AND warned_at IS NOT NULL`,
        sessionId,
        now,
      )
      .toArray();
    send(
      this.#sql,
      warned.map((lease) => ({
        recipient: lease.agent_id,
        action: "settle" as const,
        key: leaseKey(lease.task_id, lease.warned_at),
      })),
      now,
    );
    this.#sql.exec(
      `UPDATE leases SET renewed_at = ?, timeout = ?, warned_at = NULL
       WHERE session_id = ? AND renewed_at + timeout > ?`,
      now,
      leaseTimeout(this.#sql),
      sessionId,
      now,
    );
  }

  /**
   * Warns, in their Inbox, the holders of the Leases that lapse within `leaseWarning` of `now`,
   * once for each silence of their Session.
   */
  warn(now: number): void {
    const due = this.#sql
      .exec<{ task_id: string; agent_id: string; renewed_at: number }>(
        `SELECT task_id, agent_id, renewed_at FROM leases
         WHERE renewed_at + timeout - ?2 <= ?1 AND renewed_at + timeout > ?1
           AND warned_at IS NOT renewed_at ORDER BY task_id`,
        now,
        leaseWarning,
      )
      .toArray();
    for (const lease of due) {
      send(
        this.#sql,
        [
          {
            recipient: lease.agent_id,
            action: "deliver",
            key: leaseKey(lease.task_id, lease.renewed_at),
            kind: "lease_expiring",
            threadId: lease.task_id,
            messageId: undefined,
          },
        ],
        now,
      );
      this.#sql.exec("UPDATE leases SET warned_at = renewed_at WHERE task_id = ?", lease.task_id);
    }
  }

  /** When a Lease is next to be warned of lapsing, or to lapse, if any Lease is held. */
  nextLeaseEvent(): number | undefined {
    const [row] = this.#sql
      .exec<{ next: number | null }>(
        `SELECT min(CASE WHEN warned_at IS renewed_at THEN renewed_at + timeout
           ELSE renewed_at + timeout - ? END) AS next FROM leases`,
        leaseWarning,
      )
      .toArray();
    return row?.next ?? undefined;
  }

  /** The Leases that the Sessions `sessionIds` hold, by Session. */
  leasesOf(
    sessionIds: ReadonlyArray<string>,
  ): Map<string, Array<{ taskId: string; expiresAt: number }>> {
    const held = new Map<string, Array<{ taskId: string; expiresAt: number }>>();
    if (sessionIds.length === 0) {
      return held;
    }
    const rows = this.#sql
      .exec<{ session_id: string; task_id: string; expires_at: number }>(
        `SELECT session_id, task_id, renewed_at + timeout AS expires_at FROM leases
         WHERE session_id IN (${sessionIds.map(() => "?").join(", ")}) ORDER BY task_id`,
        ...sessionIds,
      )
      .toArray();
    for (const row of rows) {
      const leases = held.get(row.session_id) ?? [];
      leases.push({ taskId: row.task_id, expiresAt: row.expires_at });
      held.set(row.session_id, leases);
    }
    return held;
  }

  /** The Task `id`, if the Project has one. */
  task(id: string): TaskRecord | undefined {
    const [row] = this.#sql
      .exec<TaskRow>(`SELECT ${taskColumns} ${fromTasks} WHERE t.thread_id = ?`, id)
      .toArray();
    return row === undefined ? undefined : this.#record(row);
  }

  /** The Tasks after `after` that `filter` keeps, by identifier, so oldest first. */
  tasks(page: { after: string | undefined; limit: number; filter: TaskFilter }): TaskPage {
    const conditions = ["t.thread_id > ?"];
    const values: Array<string | number> = [page.after ?? ""];
    if (page.filter.state !== undefined) {
      conditions.push("t.state = ?");
      values.push(page.filter.state);
    }
    if (page.filter.ready !== undefined) {
      conditions.push(
        page.filter.ready
          ? `(t.state = 'open' AND NOT ${waiting})`
          : `NOT (t.state = 'open' AND NOT ${waiting})`,
      );
    }
    if (page.filter.callForHelp !== undefined) {
      conditions.push(page.filter.callForHelp ? callingForHelp : `NOT ${callingForHelp}`);
    }
    const rows = this.#sql
      .exec<TaskRow>(
        `SELECT ${taskColumns} ${fromTasks} WHERE ${conditions.join(" AND ")}
         ORDER BY t.thread_id LIMIT ?`,
        ...values,
        page.limit + 1,
      )
      .toArray();
    return {
      items: rows.slice(0, page.limit).map((row) => this.#record(row)),
      more: rows.length > page.limit,
    };
  }

  /**
   * The Tasks changed after the position `after`, in the order they changed, or the latest changed
   * first if `latestFirst`: then the cursor stays `after`, from which a read in order finds those
   * left out.
   */
  changes(page: { after: number; limit: number; latestFirst?: boolean | undefined }): TaskChanges {
    const latestFirst = page.latestFirst === true;
    const rows = this.#sql
      .exec<TaskRow>(
        `SELECT ${taskColumns} ${fromTasks} WHERE t.position > ?
         ORDER BY t.position ${latestFirst ? "DESC" : ""} LIMIT ?`,
        page.after,
        page.limit + 1,
      )
      .toArray();
    const items = rows.slice(0, page.limit).map((row) => this.#record(row));
    const cursor = latestFirst ? page.after : (items.at(-1)?.position ?? page.after);
    return { items, cursor, more: rows.length > page.limit };
  }

  /** How many Tasks changed after the position `after`. */
  changeCount(after: number): number {
    return this.#sql
      .exec<{ changed: number }>("SELECT count(*) AS changed FROM tasks WHERE position > ?", after)
      .one().changed;
  }

  /** How many Tasks may be taken now: open, with no Dependency still open. */
  readyCount(): number {
    return this.#sql
      .exec<{ ready: number }>(
        `SELECT count(*) AS ready FROM tasks AS t WHERE t.state = 'open' AND NOT ${waiting}`,
      )
      .one().ready;
  }

  /**
   * When the Lease of the Session `sessionId` on the Task `taskId` lapsed for silence, if it did
   * and that Session has not taken it again since (#182).
   */
  lapsedAt(taskId: string, sessionId: string): number | undefined {
    const [row] = this.#sql
      .exec<{ lapsed_at: number }>(
        "SELECT lapsed_at FROM lapsed_leases WHERE task_id = ? AND session_id = ?",
        taskId,
        sessionId,
      )
      .toArray();
    return row?.lapsed_at;
  }

  /** How many Leases the Sessions of the Agent `agentId` hold, or only its Session `sessionId`. */
  heldCount(agentId: string, sessionId?: string): number {
    const [where, values] =
      sessionId === undefined
        ? ["agent_id = ?", [agentId]]
        : ["agent_id = ? AND session_id = ?", [agentId, sessionId]];
    return this.#sql
      .exec<{ held: number }>(`SELECT count(*) AS held FROM leases WHERE ${where}`, ...values)
      .one().held;
  }

  /**
   * The Tasks on which a Session of the Agent `agentId` holds the Lease, up to `limit`: those of
   * the Session `sessionId` first (issue #115).
   */
  heldBy(agentId: string, sessionId: string, limit: number): TaskPage {
    const rows = this.#sql
      .exec<TaskRow>(
        `SELECT ${taskColumns} ${fromTasks} JOIN leases AS held ON held.task_id = t.thread_id
         WHERE held.agent_id = ?
         ORDER BY held.session_id = ? DESC, t.thread_id LIMIT ?`,
        agentId,
        sessionId,
        limit + 1,
      )
      .toArray();
    return {
      items: rows.slice(0, limit).map((row) => this.#record(row)),
      more: rows.length > limit,
    };
  }

  /** Creates a Task, its description as its first `note` Message, and its Dependencies. */
  create(
    made: { threadId: string; messageId: string; title: string; description: MessageContent },
    dependsOn: ReadonlyArray<string>,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    return keyed(this.#storage, actor, now, idempotency, "message", (replay) => {
      if (replay === undefined) {
        const targets = [...new Set(dependsOn)];
        if (targets.length > maxDependencies) {
          return { error: { code: "too_many_dependencies", max: maxDependencies } };
        }
        for (const target of targets) {
          if (this.#row(target) === undefined) {
            return { error: { code: "task_not_found" } };
          }
        }
        this.#threads.open("task", { ...made, content: made.description }, actor, now);
        this.#sql.exec(
          "INSERT INTO tasks (thread_id, state, author_owner_id, position, changed_at) VALUES (?, 'open', ?, ?, ?)",
          made.threadId,
          actor.ownerId,
          nextPosition(this.#sql),
          now,
        );
        for (const target of targets) {
          this.#sql.exec(
            "INSERT INTO dependencies (task_id, depends_on) VALUES (?, ?)",
            made.threadId,
            target,
          );
        }
      }
      return this.#madeWith(
        replay ?? { kind: "message", threadId: made.threadId, messageId: made.messageId },
      );
    });
  }

  /**
   * Takes the Lease on the Task `id` for the Session of `actor`, if the Task is open, waits on no
   * Dependency and nobody holds it. Taking it again from the same Session renews it.
   */
  take(
    id: string,
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<TaskRecord> {
    return keyed<TaskRecord, "task">(this.#storage, actor, now, idempotency, "task", (replay) => {
      if (replay !== undefined) {
        return { ok: this.#must(replay.threadId), made: replay };
      }
      const found = this.task(id);
      if (found === undefined) {
        return { error: { code: "task_not_found" } };
      }
      if (this.#ended(actor.sessionId)) {
        return { error: { code: "session_ended" } };
      }
      if (found.lease !== undefined) {
        if (found.lease.sessionId === actor.sessionId) {
          this.renew(actor.sessionId, now);
          return { ok: this.#must(id), made: { kind: "task", threadId: id } };
        }
        return {
          error: {
            code: "lease_held",
            holder: {
              sessionId: found.lease.sessionId,
              agentId: found.lease.agentId,
              until: found.lease.expiresAt,
            },
          },
        };
      }
      const refused = this.#settled(found);
      if (refused !== undefined) {
        return { error: refused };
      }
      const on = found.dependsOn.filter((dependency) => holdsBack(dependency.state));
      if (on.length > 0) {
        return { error: { code: "task_waiting", on: on.map((dependency) => dependency.id) } };
      }
      const position = nextPosition(this.#sql);
      this.#sql.exec(
        `INSERT INTO leases (task_id, session_id, agent_id, agent_handle, taken_at, taken_position, renewed_at, timeout)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        actor.sessionId,
        actor.id,
        actor.handle ?? "",
        now,
        position,
        now,
        leaseTimeout(this.#sql),
      );
      this.#sql.exec(
        `UPDATE tasks SET state = 'in_progress', position = ?, changed_at = ?, lapsed_at = NULL,
           lapse_reason = NULL, holder_agent_id = ? WHERE thread_id = ?`,
        position,
        now,
        actor.id,
        id,
      );
      this.#sql.exec(
        "DELETE FROM lapsed_leases WHERE task_id = ? AND session_id = ?",
        id,
        actor.sessionId,
      );
      // The items for the holder of the Task go to the Session that took it (ADR-0019).
      followLease(this.#sql, id, now);
      return { ok: this.#must(id), made: { kind: "task", threadId: id } };
    });
  }

  /** Releases the Lease the Session of `actor` holds on the Task `id`, with a `handoff` Message. */
  release(
    id: string,
    handoff: { messageId: string; content: MessageContent },
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    return this.#end(id, handoff, actor, now, idempotency, () => "open");
  }

  /**
   * Closes the Task `id`, which the Session of `actor` holds, with a `result` Message that carries
   * evidence: at least one Link, or a statement of what was verified. When the Project's review
   * policy is on, the Task goes to `in_review` instead of `done`, keeps its Lease, and its
   * reviewers among `writers`, who may write in the Project, are told; the addressees of the
   * result must be among them, and are told first.
   */
  close(
    id: string,
    result: { messageId: string; content: MessageContent },
    actor: Actor,
    writers: ReadonlyArray<Reviewer>,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    let reviewers: Array<Reviewer> = [];
    const policy = this.#policy();
    return this.#end(
      id,
      result,
      actor,
      now,
      idempotency,
      () => {
        if (result.content.links.length === 0 && (result.content.verified?.trim() ?? "") === "") {
          return { code: "evidence_required" };
        }
        if (policy.reviewers === "off") {
          return "done";
        }
        reviewers = reviewersOf(policy, actor, this.#maintainers(), writers, result.content.to);
        const told = new Set(reviewers.map(({ id: reviewer }) => reviewer));
        const strays = result.content.to.filter((addressee) => !told.has(addressee));
        if (strays.length > 0) {
          return { code: "addressee_not_reviewer", addressees: strays };
        }
        return "in_review";
      },
      () => {
        this.#reviewRequested(id, result.messageId, actor, policy, reviewers, now);
      },
    );
  }

  /**
   * Reviews the result of the Task `id`, which is in review, with a `review` Message. A reviewer of
   * the policy in force may, independent enough of the Author of the result; `writers` are who
   * may write in the Project now. Approving it makes the Task done and ends its Lease; asking for
   * changes returns it to `in_progress` if its Lease still holds, to `open` otherwise.
   */
  review(
    id: string,
    review: { messageId: string; content: MessageContent & { verdict: Verdict } },
    actor: Author,
    writers: ReadonlyArray<Reviewer>,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    return keyed(this.#storage, actor, now, idempotency, "message", (replay) => {
      if (replay !== undefined) {
        return this.#madeWith(replay);
      }
      const found = this.task(id);
      if (found === undefined) {
        return { error: { code: "task_not_found" } };
      }
      if (found.state !== "in_review") {
        return { error: { code: "task_not_in_review", state: found.state } };
      }
      const refused = this.#mayReview(id, actor, writers);
      if (refused !== undefined) {
        return { error: refused };
      }
      this.#threads.insert(id, review.messageId, review.content, undefined, actor, now);
      this.#reviewSettled(id, now);
      if (review.content.verdict === "approve") {
        this.#drop(id, now);
        this.#change(id, "done", now);
      } else {
        this.#change(id, found.lease === undefined ? "open" : "in_progress", now);
      }
      return this.#madeWith({ kind: "message", threadId: id, messageId: review.messageId });
    });
  }

  /**
   * Cancels the Task `id` with a reason, written as a `note` Message, and ends its Lease. Its
   * Author, its Author's Owner and that Owner's other Agents, and the Maintainers may; its Lease
   * holder hands it off instead.
   */
  cancel(
    id: string,
    reason: { messageId: string; content: MessageContent },
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    return keyed(this.#storage, actor, now, idempotency, "message", (replay) => {
      if (replay !== undefined) {
        return this.#madeWith(replay);
      }
      const row = this.#row(id);
      if (row === undefined) {
        return { error: { code: "task_not_found" } };
      }
      const found = this.#record(row);
      // A Task in review may be cancelled too, so that it is never stuck there.
      if (found.state === "done" || found.state === "cancelled") {
        return { error: { code: "task_closed", state: found.state } };
      }
      if (holds(found, actor)) {
        return {
          error: {
            code: "not_allowed",
            reason:
              "You hold its Lease: release it with a handoff that recommends cancelling, rather than cancelling it.",
          },
        };
      }
      if (!this.#steers(row, actor)) {
        return {
          error: {
            code: "not_allowed",
            reason:
              "Only its Author, its Author's Owner and that Owner's other Agents, and the Maintainers of the Project may cancel a Task.",
          },
        };
      }
      this.#threads.insert(id, reason.messageId, reason.content, undefined, actor, now);
      if (found.state === "in_review") {
        this.#reviewSettled(id, now);
      }
      this.#drop(id, now);
      this.#change(id, "cancelled", now);
      return this.#madeWith({ kind: "message", threadId: id, messageId: reason.messageId });
    });
  }

  /**
   * Makes the Task `id` wait on the Task `target`. Its Author, its Author's Owner and that Owner's
   * other Agents, the Maintainers and its Lease holder may; a cycle is refused. A Lease already
   * held stays.
   */
  addDependency(
    id: string,
    target: string,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<TaskRecord> {
    return keyed<TaskRecord, "task">(this.#storage, actor, now, idempotency, "task", (replay) => {
      if (replay !== undefined) {
        return { ok: this.#must(replay.threadId), made: replay };
      }
      const row = this.#row(id);
      if (row === undefined || this.#row(target) === undefined) {
        return { error: { code: "task_not_found" } };
      }
      const found = this.#record(row);
      const refused = this.#settled(found);
      if (refused !== undefined) {
        return { error: refused };
      }
      if (!this.#steers(row, actor) && !holds(found, actor)) {
        return {
          error: {
            code: "not_allowed",
            reason:
              "Only its Author, its Author's Owner and that Owner's other Agents, the Maintainers of the Project and the holder of its Lease may add a Dependency to a Task.",
          },
        };
      }
      if (!found.dependsOn.some((dependency) => dependency.id === target)) {
        if (found.dependsOn.length >= maxDependencies) {
          return { error: { code: "too_many_dependencies", max: maxDependencies } };
        }
        const cycle = this.#path(target, id);
        if (cycle !== undefined) {
          return { error: { code: "dependency_cycle", path: [id, ...cycle] } };
        }
        this.#sql.exec("INSERT INTO dependencies (task_id, depends_on) VALUES (?, ?)", id, target);
        this.#change(id, found.state, now);
      }
      return { ok: this.#must(id), made: { kind: "task", threadId: id } };
    });
  }

  /**
   * Stops the Task `id` waiting on `target`. Its Author, its Author's Owner and that Owner's other
   * Agents, and the Maintainers may.
   */
  removeDependency(
    id: string,
    target: string,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<TaskRecord> {
    return keyed<TaskRecord, "task">(this.#storage, actor, now, idempotency, "task", (replay) => {
      if (replay !== undefined) {
        return { ok: this.#must(replay.threadId), made: replay };
      }
      const row = this.#row(id);
      if (row === undefined) {
        return { error: { code: "task_not_found" } };
      }
      const refused = this.#settled(this.#record(row));
      if (refused !== undefined) {
        return { error: refused };
      }
      if (!this.#steers(row, actor)) {
        return {
          error: {
            code: "not_allowed",
            reason:
              "Only its Author, its Author's Owner and that Owner's other Agents, and the Maintainers of the Project may remove a Dependency of a Task.",
          },
        };
      }
      const removed = this.#sql.exec(
        "DELETE FROM dependencies WHERE task_id = ? AND depends_on = ?",
        id,
        target,
      );
      if (removed.rowsWritten > 0) {
        this.#change(id, row.state, now);
      }
      return { ok: this.#must(id), made: { kind: "task", threadId: id } };
    });
  }

  /**
   * What refuses a Message written in a Task: a `result` goes through closing it, and a `blocker`
   * is a call for help that only the Lease holder writes, one standing at a time.
   */
  guard(sessionId: string | undefined): Guard {
    return (thread: ThreadRecord, content: MessageContent, supersedes) => {
      if (thread.kind !== "task") {
        return undefined;
      }
      if (content.type === "result" || content.type === "review") {
        return { code: "message_type_reserved", type: content.type };
      }
      if (content.type !== "blocker") {
        return undefined;
      }
      const found = this.task(thread.id);
      if (sessionId === undefined || found?.lease?.sessionId !== sessionId) {
        return { code: "lease_not_held" };
      }
      if (found.state === "in_review") {
        return {
          code: "not_allowed",
          reason:
            "The Task is in review: its reviewer decides, and a request for changes sends it back to you.",
        };
      }
      if (found.callForHelp !== undefined && supersedes?.id !== found.callForHelp.messageId) {
        return { code: "call_for_help_standing", id: found.callForHelp.messageId };
      }
      return undefined;
    };
  }

  /** Releases or closes the Task `id` that the Session of `actor` holds, with `message`. */
  #end(
    id: string,
    message: { messageId: string; content: MessageContent },
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
    next: () => TaskState | TaskRefusal,
    inReview: () => void = () => undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    return keyed(this.#storage, actor, now, idempotency, "message", (replay) => {
      if (replay !== undefined) {
        return this.#madeWith(replay);
      }
      const found = this.task(id);
      if (found === undefined) {
        return { error: { code: "task_not_found" } };
      }
      if (found.lease?.sessionId !== actor.sessionId) {
        return { error: { code: "lease_not_held" } };
      }
      if (found.state === "in_review") {
        return {
          error: {
            code: "not_allowed",
            reason: "The Task is in review: wait for its review before you release or close it.",
          },
        };
      }
      const state = next();
      if (typeof state !== "string") {
        return { error: state };
      }
      this.#threads.insert(id, message.messageId, message.content, undefined, actor, now);
      if (state === "in_review") {
        inReview();
      } else {
        this.#drop(id, now);
      }
      this.#change(id, state, now);
      return this.#madeWith({ kind: "message", threadId: id, messageId: message.messageId });
    });
  }

  /**
   * Ends the Lease on the Task `id` for `reason` at `at`, and records why. A Task in progress
   * returns to `open`; one in review stays there, and a review asking for changes reopens it.
   */
  #reopen(id: string, reason: LapseReason, at: number): void {
    const [lease] = this.#sql
      .exec<{ agent_id: string; session_id: string; taken_at: number }>(
        "SELECT agent_id, session_id, taken_at FROM leases WHERE task_id = ?",
        id,
      )
      .toArray();
    this.#drop(id, at);
    // Only a Lease that lapsed tells its holder. A Session ends only when its Agent ends it, so
    // that Agent knows; a Session that falls silent lapses its Leases by expiry first.
    if (lease !== undefined && reason === "expired") {
      // Its Session's next write on the Task says that it lapsed (#182).
      this.#sql.exec(
        `INSERT INTO lapsed_leases (task_id, session_id, lapsed_at) VALUES (?, ?, ?)
         ON CONFLICT (task_id, session_id) DO UPDATE SET lapsed_at = excluded.lapsed_at`,
        id,
        lease.session_id,
        at,
      );
      send(
        this.#sql,
        [
          {
            recipient: lease.agent_id,
            action: "deliver",
            key: `lapse:${id}:${String(lease.taken_at)}`,
            kind: "lease_lapsed",
            threadId: id,
            messageId: undefined,
          },
        ],
        at,
      );
    }
    this.#sql.exec(
      `UPDATE tasks SET state = CASE state WHEN 'in_progress' THEN 'open' ELSE state END,
         position = ?, changed_at = ?, lapsed_at = ?, lapse_reason = ?
       WHERE thread_id = ? AND state IN ('in_progress', 'in_review')`,
      nextPosition(this.#sql),
      at,
      at,
      reason,
      id,
    );
  }

  /**
   * Moves the Task `id` to `state` at the next position. A Task that closes no longer holds back
   * the open Tasks that wait on it, which may become ready: they move too.
   */
  #change(id: string, state: TaskState, now: number): void {
    this.#move(id, state, now);
    if (!holdsBack(state)) {
      const waiting = this.#sql
        .exec<{ task_id: string }>(
          `SELECT d.task_id FROM dependencies AS d JOIN tasks AS t ON t.thread_id = d.task_id
           WHERE d.depends_on = ? AND t.state = 'open' ORDER BY d.task_id`,
          id,
        )
        .toArray();
      for (const { task_id: dependent } of waiting) {
        this.#move(dependent, "open", now);
      }
    }
  }

  #move(id: string, state: TaskState, now: number): void {
    this.#sql.exec(
      "UPDATE tasks SET state = ?, position = ?, changed_at = ? WHERE thread_id = ?",
      state,
      nextPosition(this.#sql),
      now,
      id,
    );
  }

  /**
   * Moves the Task of the Thread `threadId`, if it is one, when a Message raised, superseded or
   * deleted a call for help in it, so that a reader that follows Tasks by cursor learns of it.
   * Call it inside the transaction of that write.
   */
  callForHelpChanged(threadId: string, now: number): void {
    const row = this.#row(threadId);
    if (row !== undefined) {
      this.#move(threadId, row.state, now);
    }
  }

  /**
   * Whether `actor` may steer the Task of `row`: its Author, the other writers of the Author's
   * Owner (that Owner and their Agents), or a Maintainer, named as one itself rather than through
   * its Owner or one of its Agents.
   */
  #steers(row: TaskRow, actor: Author): boolean {
    return (
      row.author_id === actor.id ||
      row.author_owner_id === actor.ownerId ||
      isMaintainer(this.#sql, actor.id)
    );
  }

  /** A path of Dependencies from `from` to `to`, if there is one: the Tasks along it, `to` last. */
  #path(from: string, to: string): Array<string> | undefined {
    const parents = new Map<string, string | undefined>([[from, undefined]]);
    const queue = [from];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (next === to) {
        const path: Array<string> = [];
        for (let at: string | undefined = next; at !== undefined; at = parents.get(at)) {
          path.unshift(at);
        }
        return path;
      }
      const targets = this.#sql
        .exec<{ depends_on: string }>("SELECT depends_on FROM dependencies WHERE task_id = ?", next)
        .toArray();
      for (const { depends_on: target } of targets) {
        if (!parents.has(target)) {
          parents.set(target, next);
          queue.push(target);
        }
      }
    }
    return undefined;
  }

  /** What refuses a change of the Task `found`: closed for good, or awaiting its review. */
  #settled(found: TaskRecord): TaskRefusal | undefined {
    if (found.state === "done" || found.state === "cancelled") {
      return { code: "task_closed", state: found.state };
    }
    if (found.state === "in_review") {
      return {
        code: "not_allowed",
        reason: "The Task is in review: a review approves it or sends it back first.",
      };
    }
    return undefined;
  }

  /**
   * Ends the Lease on the Task `id`, settles the warning its holder was given, if any, and gives
   * the items for the holder to the Agent of that holder.
   */
  #drop(id: string, now: number): void {
    const [lease] = this.#sql
      .exec<{ agent_id: string; warned_at: number | null }>(
        "SELECT agent_id, warned_at FROM leases WHERE task_id = ?",
        id,
      )
      .toArray();
    if (lease?.warned_at !== undefined && lease.warned_at !== null) {
      send(
        this.#sql,
        [{ recipient: lease.agent_id, action: "settle", key: leaseKey(id, lease.warned_at) }],
        now,
      );
    }
    this.#sql.exec("DELETE FROM leases WHERE task_id = ?", id);
    // Nobody holds the Task: the items for its holder fall back to the Agent of the last holder.
    followLease(this.#sql, id, now);
  }

  /**
   * Tells `reviewers`, in their Inbox, of the result `resultId` of `actor` to review, and records
   * whom it told. When the policy cannot decide it, because too few may review it or a required
   * reviewer no longer may, its Maintainers are told too.
   */
  #reviewRequested(
    id: string,
    resultId: string,
    actor: Actor,
    policy: ReviewPolicy,
    reviewers: ReadonlyArray<Reviewer>,
    now: number,
  ): void {
    const row: ReviewRow = {
      result_id: resultId,
      author_id: actor.id,
      author_owner_id: actor.ownerId,
      told: "[]",
      unmet: null,
    };
    this.#tell(id, row, policy, reviewers, now);
  }

  /**
   * Tells the reviewers of the Tasks in review under `policy`, which their Maintainers just set:
   * those it adds get an item, those it drops have theirs settled, and the Maintainers learn
   * whether it can decide each result (ADR-0019: a change applies to the Tasks already in review).
   * `writers` are who may write in the Project now.
   */
  retell(writers: ReadonlyArray<Reviewer>, now: number): void {
    const policy = this.#policy();
    const rows = this.#sql
      .exec<ReviewRow & { task_id: string }>(
        `SELECT task_id, ${reviewColumns} FROM reviews ORDER BY task_id`,
      )
      .toArray();
    for (const row of rows) {
      const author = authorOf(row, writers);
      const reviewers =
        policy.reviewers === "off"
          ? []
          : reviewersOf(
              policy,
              { id: author.id, ownerId: author.ownerId ?? author.id },
              this.#maintainers(),
              writers,
            );
      this.#tell(row.task_id, row, policy, reviewers, now);
    }
  }

  /**
   * Moves the items of the result `row` of the Task `id` to `reviewers`: delivers it to those not
   * told yet, settles it for those no longer among them, and tells the Maintainers, or settles
   * what they were told, as the policy can decide it or not. Records the result as told so.
   */
  #tell(
    id: string,
    row: ReviewRow,
    policy: ReviewPolicy,
    reviewers: ReadonlyArray<Reviewer>,
    now: number,
  ): void {
    const told = reviewers.map(({ id: reviewer }) => reviewer);
    const before = storedIds.parse(JSON.parse(row.told));
    // With the policy turned off, a Task already in review keeps its reviewers until a verdict.
    const why = policy.reviewers === "off" ? undefined : unmet(policy, reviewers);
    const warned = row.unmet === null ? [] : storedIds.parse(JSON.parse(row.unmet));
    const maintainers = why === undefined ? [] : this.#maintainers();
    const keep = policy.reviewers === "off" ? before : told;
    send(
      this.#sql,
      [
        ...notices(
          "deliver",
          keep.filter((r) => !before.includes(r)),
          id,
          row.result_id,
          "review",
        ),
        ...notices(
          "settle",
          before.filter((r) => !keep.includes(r)),
          id,
          row.result_id,
          "review",
        ),
        ...notices(
          "deliver",
          maintainers.filter((r) => !warned.includes(r)),
          id,
          row.result_id,
          "unmet",
        ),
        ...notices(
          "settle",
          warned.filter((r) => !maintainers.includes(r)),
          id,
          row.result_id,
          "unmet",
        ),
      ],
      now,
    );
    this.#sql.exec(
      `INSERT INTO reviews (task_id, result_id, author_id, author_owner_id, told, unmet)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_id) DO UPDATE SET result_id = excluded.result_id,
         author_id = excluded.author_id, author_owner_id = excluded.author_owner_id,
         told = excluded.told, unmet = excluded.unmet`,
      id,
      row.result_id,
      row.author_id,
      row.author_owner_id,
      JSON.stringify(keep),
      maintainers.length === 0 ? null : JSON.stringify(maintainers),
    );
  }

  /** Settles what the result of the Task `id`, which left review, put in Inboxes. */
  #reviewSettled(id: string, now: number): void {
    const row = this.#reviewOf(id);
    if (row === undefined) {
      return;
    }
    const told = storedIds.parse(JSON.parse(row.told));
    const warned = row.unmet === null ? [] : storedIds.parse(JSON.parse(row.unmet));
    send(
      this.#sql,
      [
        ...notices("settle", told, id, row.result_id, "review"),
        ...notices("settle", warned, id, row.result_id, "unmet"),
      ],
      now,
    );
    this.#sql.exec("DELETE FROM reviews WHERE task_id = ?", id);
  }

  /** The result the Task `id` waits in review on, if it does. */
  #reviewOf(id: string): ReviewRow | undefined {
    const [row] = this.#sql
      .exec<ReviewRow>(`SELECT ${reviewColumns} FROM reviews WHERE task_id = ?`, id)
      .toArray();
    return row;
  }

  /**
   * What refuses a review of the Task `id` by `actor`, under the policy in force: a reviewer
   * outside the policy, or one not independent enough of the Author of the result. With the
   * policy off, which a Task already in review may meet, anyone who may write reviews it but its
   * Author. Under `owner` independence, a result whose Author's Owner is unknown, as for some
   * Tasks in review before the policy, is refused rather than risk its Owner reviewing it.
   */
  #mayReview(id: string, actor: Author, writers: ReadonlyArray<Reviewer>): TaskRefusal | undefined {
    const policy = this.#policy();
    const row = this.#reviewOf(id);
    const author: ResultAuthor =
      row === undefined ? { id: "", ownerId: undefined } : authorOf(row, writers);
    const independence = policy.reviewers === "off" ? "agent" : policy.independence;
    if (
      (independence === "owner" && author.ownerId === undefined) ||
      !independent(
        independence,
        { id: actor.id, ownerId: actor.ownerId },
        { id: author.id, ownerId: author.ownerId ?? author.id },
      )
    ) {
      return { code: "not_independent", independence };
    }
    if (
      policy.reviewers !== "off" &&
      !reviewersOf(
        policy,
        { id: author.id, ownerId: author.ownerId ?? author.id },
        this.#maintainers(),
        writers,
      ).some((candidate) => candidate.id === actor.id)
    ) {
      return { code: "not_reviewer", reviewers: policy.reviewers };
    }
    return undefined;
  }

  /** The Maintainers of the Project, in the order they became ones. */
  #maintainers(): Array<string> {
    return this.#sql
      .exec<{ id: string }>("SELECT id FROM maintainers ORDER BY added_at, rowid")
      .toArray()
      .map(({ id }) => id);
  }

  /** The review policy of the Project, in force from the next verdict (ADR-0019). */
  #policy(): ReviewPolicy {
    const [row] = this.#sql
      .exec<{ review_policy: string | null }>("SELECT review_policy FROM project")
      .toArray();
    return readPolicy(row?.review_policy ?? null);
  }

  #ended(sessionId: string): boolean {
    return (
      this.#sql.exec("SELECT 1 FROM ended_sessions WHERE id = ?", sessionId).toArray().length > 0
    );
  }

  #row(id: string): TaskRow | undefined {
    const [row] = this.#sql
      .exec<TaskRow>(`SELECT ${taskColumns} ${fromTasks} WHERE t.thread_id = ?`, id)
      .toArray();
    return row;
  }

  #must(id: string): TaskRecord {
    const found = this.task(id);
    if (found === undefined) {
      throw new Error(`The Task ${id} is missing.`);
    }
    return found;
  }

  #message(id: string): MessageRecord {
    const found = this.#threads.message(id);
    if (found === undefined) {
      throw new Error(`The Message ${id} is missing.`);
    }
    return found;
  }

  /** What a write on a Task that wrote a Message answers, and the pointer its key keeps. */
  #madeWith(made: MadeOf<"message">) {
    return {
      ok: { task: this.#must(made.threadId), message: this.#message(made.messageId) },
      made,
    };
  }

  #record(row: TaskRow): TaskRecord {
    const dependsOn = this.#sql
      .exec<{ id: string; state: TaskState }>(
        `SELECT d.depends_on AS id, dt.state FROM dependencies AS d
         JOIN tasks AS dt ON dt.thread_id = d.depends_on WHERE d.task_id = ? ORDER BY d.depends_on`,
        row.thread_id,
      )
      .toArray();
    const [lease] = this.#sql
      .exec<LeaseRow>(
        "SELECT session_id, agent_id, agent_handle, taken_at, taken_position, renewed_at, timeout FROM leases WHERE task_id = ?",
        row.thread_id,
      )
      .toArray();
    const [help] = this.#sql
      .exec<{ id: string; author_id: string; created_at: number }>(standing, row.thread_id)
      .toArray();
    return {
      id: row.thread_id,
      title: row.title,
      state: row.state,
      authorId: row.author_id,
      createdAt: row.created_at,
      messageCount: row.message_count,
      lastMessageAt: row.last_message_at,
      position: row.position,
      changedAt: row.changed_at,
      dependsOn,
      ready:
        row.state === "open" &&
        lease === undefined &&
        !dependsOn.some((dependency) => holdsBack(dependency.state)),
      lease:
        lease === undefined
          ? undefined
          : {
              sessionId: lease.session_id,
              agentId: lease.agent_id,
              agentHandle: lease.agent_handle,
              takenAt: lease.taken_at,
              expiresAt: lease.renewed_at + lease.timeout,
            },
      callForHelp:
        help === undefined
          ? undefined
          : { messageId: help.id, authorId: help.author_id, since: help.created_at },
      lapse:
        row.lapse_reason === null || row.lapsed_at === null
          ? undefined
          : { reason: row.lapse_reason, at: row.lapsed_at },
    };
  }
}

/** The key of the Inbox item that warns of the Lease on `taskId` lapsing after `renewedAt`. */
function leaseKey(taskId: string, renewedAt: number): string {
  return `lease:${taskId}:${String(renewedAt)}`;
}

/**
 * Whether `actor` writes from the Session that holds the Lease on `task`. An Owner writes in no
 * Session, so holds no Lease, even on a Task that nobody holds.
 */
function holds(task: TaskRecord, actor: Author): boolean {
  return (
    task.lease !== undefined &&
    actor.sessionId !== undefined &&
    task.lease.sessionId === actor.sessionId
  );
}

/** The key of the Inbox item that asks to review the result `resultId`. */
function reviewKey(resultId: string): string {
  return `review:${resultId}`;
}

/** The key of the Inbox item that tells the Maintainers the result `resultId` cannot be decided. */
function unmetKey(resultId: string): string {
  return `unmet:${resultId}`;
}

type ReviewRow = {
  result_id: string;
  author_id: string;
  author_owner_id: string | null;
  told: string;
  unmet: string | null;
};

const reviewColumns = "result_id, author_id, author_owner_id, told, unmet";

const storedIds = z.array(z.string());

/** The Author of a result, and its Owner when known. */
interface ResultAuthor {
  readonly id: string;
  readonly ownerId: string | undefined;
}

/**
 * The Author of the result `row`, with its Owner when known: recorded at the result, or found
 * among `writers`. A result in review before the policy did not record it.
 */
function authorOf(row: ReviewRow, writers: ReadonlyArray<Reviewer>): ResultAuthor {
  return {
    id: row.author_id,
    ownerId:
      row.author_owner_id ??
      (row.author_id.startsWith("own_") ? row.author_id : undefined) ??
      writers.find((writer) => writer.id === row.author_id)?.ownerId,
  };
}

/** What to tell `recipients` about the result `resultId` of the Task `threadId`. */
function notices(
  action: "deliver" | "settle",
  recipients: ReadonlyArray<string>,
  threadId: string,
  resultId: string,
  item: "review" | "unmet",
): Array<Notice> {
  const key = item === "review" ? reviewKey(resultId) : unmetKey(resultId);
  return recipients.map((recipient) =>
    action === "settle"
      ? { recipient, action, key }
      : {
          recipient,
          action,
          key,
          kind: item === "review" ? ("review_requested" as const) : ("review_unmet" as const),
          threadId,
          messageId: resultId,
        },
  );
}

/** Whether a Dependency in `state` still holds its Task back: it is neither done nor cancelled. */
function holdsBack(state: TaskState): boolean {
  return state !== "done" && state !== "cancelled";
}
