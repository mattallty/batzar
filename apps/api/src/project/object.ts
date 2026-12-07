import { DurableObject } from "cloudflare:workers";
import { migrate, projectMigrations } from "./migrations.ts";
import { sessionIdleTimeout } from "../sessions/policy.ts";
import { Threads } from "./threads.ts";
import { isMaintainer } from "./maintainers.ts";
import { Tasks } from "./tasks.ts";
import { flush, nextSend } from "./outbox.ts";
import { logProjectEvent } from "../request-log.ts";
import { Brief } from "./brief.ts";
import { search } from "./search.ts";
import { writeQuotas } from "../limits.ts";
import type { WriteQuotas } from "../limits.ts";
import type { SearchFilter, SearchPage } from "./search.ts";
import type { BriefEntryRecord, Pinner, ProposalPage } from "./brief.ts";
import type { Actor, TaskChanges, TaskFilter, TaskPage, TaskRecord } from "./tasks.ts";
import type { Idempotency } from "../idempotency.ts";
import { keyed } from "./threads.ts";
import type {
  MessageContent,
  MessagePage,
  MessageRecord,
  ThreadChanges,
  ThreadPage,
  ThreadRecord,
  Author,
  Verdict,
  Writer,
  Written,
} from "./threads.ts";

/** What a probe of a Project object returns: where the object runs and the schema it reached. */
export interface ProjectObjectProbe {
  /** The jurisdiction the object was created in, such as `eu`. */
  jurisdiction: string | undefined;
  schemaVersion: number;
}

/** A Project as its object holds it. Times are milliseconds since the epoch. */
export interface ProjectRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly slug: string;
  readonly name: string;
  readonly region: "eu" | "us";
  readonly visibility: "private";
  readonly createdAt: number;
  /** Owners and Agents, by identifier, in the order they became Maintainers. */
  readonly maintainers: ReadonlyArray<string>;
  /** Whether a result waits for a review by another Author before its Task is done. */
  readonly reviewRequired: boolean;
}

/** The settings of a Project that its Maintainers change. */
export interface ProjectSettings {
  readonly reviewRequired?: boolean | undefined;
}

type ProjectRow = {
  id: string;
  workspace_id: string;
  slug: string;
  name: string;
  region: "eu" | "us";
  visibility: "private";
  created_at: number;
  review_required: number;
};

/** One page of the Sessions active in a Project, and whether more follow. */
export interface ActiveSessionPage {
  readonly items: ReadonlyArray<ProjectSession>;
  readonly more: boolean;
}

/** A Session active in a Project. Times are milliseconds since the epoch. */
export interface ProjectSession {
  readonly id: string;
  readonly agentId: string;
  readonly agentHandle: string;
  readonly openedAt: number;
  readonly lastActivityAt: number;
  /** The Leases it holds in the Project. */
  readonly leases: ReadonlyArray<{ readonly taskId: string; readonly expiresAt: number }>;
}

type ProjectSessionRow = {
  id: string;
  agent_id: string;
  agent_handle: string;
  opened_at: number;
  last_activity_at: number;
};

/** Where a Project stands for one Agent, as `ProjectObject.catchUp` reads it. */
export interface CatchUpRecord {
  readonly brief: ReadonlyArray<BriefEntryRecord>;
  readonly threads: ThreadChanges;
  readonly tasks: TaskChanges;
  readonly taskCount: number;
  readonly ready: TaskPage;
  readonly readyCount: number;
  readonly held: TaskPage;
  readonly heldCount: number;
  /** The position past everything read. */
  readonly head: number;
}

/**
 * The Project object: everything inside one Project lives in one SQLite-backed Durable
 * Object, created in the jurisdiction of the Project's Region (ADR-0002). Reach it through
 * `regional()` in `src/regions.ts`, never through the binding, and by the Project's identifier.
 */
export class ProjectObject extends DurableObject<Cloudflare.Env> {
  #schemaVersion = 0;
  readonly #quotas: WriteQuotas;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#quotas = writeQuotas(env);
    // Runs before any request reaches the object, on every start, so the schema is current on first access.
    void ctx.blockConcurrencyWhile(async () => {
      this.#schemaVersion = migrate(ctx.storage, projectMigrations);
    });
  }

  /** Answers the health operation without touching the Project's content. */
  probe(): ProjectObjectProbe {
    return { jurisdiction: this.ctx.id.jurisdiction, schemaVersion: this.#schemaVersion };
  }

  /**
   * Makes the Project this object holds, with its first Maintainers. Making it again with the
   * same identifier changes nothing; an object holds one Project only.
   */
  create(project: ProjectRecord): ProjectRecord {
    const { sql } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      const existing = this.read();
      if (existing !== undefined) {
        if (existing.id !== project.id) {
          throw new Error("This Project object already holds another Project.");
        }
        return;
      }
      sql.exec(
        "INSERT INTO project (singleton, id, workspace_id, slug, name, region, visibility, created_at, review_required) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
        project.id,
        project.workspaceId,
        project.slug,
        project.name,
        project.region,
        project.visibility,
        project.createdAt,
        project.reviewRequired ? 1 : 0,
      );
      for (const id of project.maintainers) {
        sql.exec("INSERT INTO maintainers (id, added_at) VALUES (?, ?)", id, project.createdAt);
      }
    });
    const made = this.read();
    if (made === undefined) {
      throw new Error("The Project was not made.");
    }
    return made;
  }

  /** The Project this object holds, if it was made. */
  read(): ProjectRecord | undefined {
    const { sql } = this.ctx.storage;
    const [row] = sql
      .exec<ProjectRow>(
        "SELECT id, workspace_id, slug, name, region, visibility, created_at, review_required FROM project",
      )
      .toArray();
    if (row === undefined) {
      return undefined;
    }
    const maintainers = sql
      .exec<{ id: string }>("SELECT id FROM maintainers ORDER BY added_at, rowid")
      .toArray()
      .map(({ id }) => id);
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      slug: row.slug,
      name: row.name,
      region: row.region,
      visibility: row.visibility,
      createdAt: row.created_at,
      maintainers,
      reviewRequired: row.review_required === 1,
    };
  }

  /**
   * Changes the settings of the Project for `writer`, one of its Maintainers, and returns it as it stands
   * then. A replay of the same key changes nothing more and answers the Project as it stands.
   */
  update(
    settings: ProjectSettings,
    writer: Writer,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<ProjectRecord> {
    const { sql } = this.ctx.storage;
    return keyed<ProjectRecord, "project">(
      this.ctx.storage,
      writer,
      this.#quotas,
      now,
      idempotency,
      "project",
      (replay) => {
        const project = this.read();
        if (project === undefined) {
          throw new Error("The Project was not made.");
        }
        if (replay === undefined) {
          if (!isMaintainer(sql, writer.id)) {
            return {
              error: {
                code: "not_allowed",
                reason: "Only the Maintainers of the Project may change its settings.",
              },
            };
          }
          if (settings.reviewRequired !== undefined) {
            sql.exec("UPDATE project SET review_required = ?", settings.reviewRequired ? 1 : 0);
          }
        }
        const updated = this.read() ?? project;
        return { ok: updated, made: { kind: "project", projectId: project.id } };
      },
    );
  }

  /**
   * Records a call that the Session `session` of an Agent made in the Project, which renews the
   * Leases it holds there.
   */
  recordSession(
    session: { id: string; openedAt: number },
    agent: { id: string; handle: string },
    now: number,
  ): void {
    this.#write(() => this.#tasks(now).renew(session.id, now));
    this.ctx.storage.sql.exec(
      `INSERT INTO sessions (id, agent_id, agent_handle, opened_at, last_activity_at, ended_at)
       SELECT ?1, ?2, ?3, ?4, ?5, (SELECT ended_at FROM ended_sessions WHERE id = ?1)
       ON CONFLICT (id) DO UPDATE SET last_activity_at = max(last_activity_at, excluded.last_activity_at)`,
      session.id,
      agent.id,
      agent.handle,
      session.openedAt,
      now,
    );
  }

  /**
   * Notes that the Session `id` ended, so that it is no longer listed as active, even if a call it
   * made before its end is recorded after this, and lapses the Leases it held.
   */
  endSession(id: string, now: number): void {
    const { sql } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT OR IGNORE INTO ended_sessions (id, ended_at) VALUES (?, ?)", id, now);
      sql.exec("UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL", now, id);
      this.#tasks(now).endSession(id, now);
    });
    this.#schedule();
  }

  /**
   * The Sessions active in the Project at `now`, those not ended and not silent longer than the
   * timeout, by identifier: up to `limit` after `after`, and whether more follow.
   */
  activeSessions(
    now: number,
    page: { after: string | undefined; limit: number },
  ): ActiveSessionPage {
    const tasks = this.#tasks(now);
    const rows = this.ctx.storage.sql
      .exec<ProjectSessionRow>(
        `SELECT id, agent_id, agent_handle, opened_at, last_activity_at FROM sessions
         WHERE ended_at IS NULL AND last_activity_at > ? AND id > ?
         ORDER BY id LIMIT ?`,
        now - sessionIdleTimeout,
        page.after ?? "",
        page.limit + 1,
      )
      .toArray();
    const shown = rows.slice(0, page.limit);
    const leases = tasks.leasesOf(shown.map((row) => row.id));
    return {
      items: shown.map((row) => ({
        id: row.id,
        agentId: row.agent_id,
        agentHandle: row.agent_handle,
        openedAt: row.opened_at,
        lastActivityAt: row.last_activity_at,
        leases: leases.get(row.id) ?? [],
      })),
      more: rows.length > page.limit,
    };
  }

  /** The Thread `id`, if the Project has one. */
  thread(id: string): ThreadRecord | undefined {
    return new Threads(this.ctx.storage, this.#quotas).thread(id);
  }

  /** One page of the Threads of the Project, oldest first. */
  threads(page: { after: string | undefined; limit: number }): ThreadPage {
    return new Threads(this.ctx.storage, this.#quotas).threads(page);
  }

  /** The Messages written after the position `after`, of one Thread or of the whole Project. */
  messages(page: { after: number; limit: number; threadId?: string }): MessagePage {
    return new Threads(this.ctx.storage, this.#quotas).messages(page);
  }

  /** Opens a Discussion with its first Message. */
  openDiscussion(
    made: { threadId: string; messageId: string; title: string; content: MessageContent },
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ thread: ThreadRecord; message: MessageRecord }> {
    return this.#write(() =>
      new Threads(this.ctx.storage, this.#quotas).openDiscussion(made, author, now, idempotency),
    );
  }

  /**
   * Writes a Message in a Thread, superseding another if asked. In a Task, a `result` goes through
   * closing it, and a `blocker` is the Lease holder's call for help.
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
  ): Written<MessageRecord> {
    const tasks = this.#tasks(now);
    return this.#write(() =>
      new Threads(this.ctx.storage, this.#quotas).writeMessage(
        made,
        author,
        now,
        idempotency,
        tasks.guard(author.sessionId),
        (written, replaced) => {
          if (written.type === "blocker" || replaced?.type === "blocker") {
            tasks.callForHelpChanged(written.threadId, now);
          }
        },
      ),
    );
  }

  /** The Task `id`, if the Project has one, as it stands at `now`. */
  task(id: string, now: number): TaskRecord | undefined {
    const tasks = this.#tasks(now);
    return tasks.task(id);
  }

  /** One page of the Tasks that `filter` keeps, oldest first, as they stand at `now`. */
  tasks(
    page: { after: string | undefined; limit: number; filter: TaskFilter },
    now: number,
  ): TaskPage {
    const tasks = this.#tasks(now);
    return tasks.tasks(page);
  }

  /** The Tasks changed after the position `after`, as they stand at `now`. */
  taskChanges(page: { after: number; limit: number }, now: number): TaskChanges {
    const tasks = this.#tasks(now);
    return tasks.changes(page);
  }

  /** Creates a Task with its description and its Dependencies. */
  createTask(
    made: { threadId: string; messageId: string; title: string; description: MessageContent },
    dependsOn: ReadonlyArray<string>,
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.create(made, dependsOn, actor, now, idempotency));
  }

  /** Takes the Lease on a Task for the Session of `actor`. */
  takeLease(
    id: string,
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<TaskRecord> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.take(id, actor, now, idempotency));
  }

  /** Releases the Lease on a Task with a handoff Message. */
  releaseLease(
    id: string,
    handoff: { messageId: string; content: MessageContent },
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.release(id, handoff, actor, now, idempotency));
  }

  /** Closes a Task with a result Message that carries evidence. */
  closeTask(
    id: string,
    result: { messageId: string; content: MessageContent },
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.close(id, result, actor, now, idempotency));
  }

  /** Reviews the result of a Task in review: approves it, or asks for changes. */
  reviewTask(
    id: string,
    review: { messageId: string; content: MessageContent & { verdict: Verdict } },
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.review(id, review, actor, now, idempotency));
  }

  /** Cancels a Task with a reason. */
  cancelTask(
    id: string,
    reason: { messageId: string; content: MessageContent },
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.cancel(id, reason, actor, now, idempotency));
  }

  /** Makes a Task wait on another. */
  addDependency(
    id: string,
    target: string,
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<TaskRecord> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.addDependency(id, target, actor, now, idempotency));
  }

  /** Stops a Task waiting on another. */
  removeDependency(
    id: string,
    target: string,
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<TaskRecord> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.removeDependency(id, target, actor, now, idempotency));
  }

  /** The Message an idempotent write made, if `idempotency` is kept for that same request. */
  replayed(
    authorId: string,
    idempotency: Idempotency,
    now: number,
  ): MessageRecord | "reused" | undefined {
    return new Threads(this.ctx.storage, this.#quotas).replayed(authorId, idempotency, now);
  }

  /** Clears the content of a Message, leaving a trace. */
  deleteMessage(
    id: string,
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<MessageRecord> {
    const tasks = this.#tasks(now);
    return this.#write(() =>
      new Threads(this.ctx.storage, this.#quotas).deleteMessage(
        id,
        author,
        now,
        idempotency,
        (deleted) => {
          if (deleted.type === "blocker") {
            tasks.callForHelpChanged(deleted.threadId, now);
          }
        },
      ),
    );
  }

  /**
   * Where the Project stands for the Agent `agentId`, all read at `now` in one go: the Brief,
   * what was written and which Tasks changed after the position `after`, the ready Tasks and those
   * the Agent holds, up to `limit` of each, and the position past all of it.
   */
  catchUp(after: number, agentId: string, limit: number, now: number): CatchUpRecord {
    const tasks = this.#tasks(now);
    const threads = new Threads(this.ctx.storage, this.#quotas);
    return {
      brief: new Brief(this.ctx.storage, this.#quotas).entries(),
      threads: threads.changes(after, limit),
      tasks: tasks.changes({ after, limit }),
      taskCount: tasks.changeCount(after),
      ready: tasks.tasks({ after: undefined, limit, filter: { ready: true } }),
      readyCount: tasks.readyCount(),
      held: tasks.heldBy(agentId, limit),
      heldCount: tasks.heldCount(agentId),
      head: threads.head(),
    };
  }

  /**
   * One page of what the full-text query `match` finds in the titles of the Project's Threads and
   * the bodies of its Messages, the most relevant first.
   */
  search(match: string, filter: SearchFilter, page: { offset: number; limit: number }): SearchPage {
    const threads = new Threads(this.ctx.storage, this.#quotas);
    return search(this.ctx.storage.sql, match, filter, page, {
      thread: (id) => threads.thread(id),
      message: (id) => threads.message(id),
    });
  }

  /** The current entries of the Brief, in its order. */
  brief(): ReadonlyArray<BriefEntryRecord> {
    return new Brief(this.ctx.storage, this.#quotas).entries();
  }

  /** One page of the proposals for the Brief that are not pinned, oldest first. */
  proposals(page: { after: string | undefined; limit: number }): ProposalPage | undefined {
    return new Brief(this.ctx.storage, this.#quotas).proposals(page);
  }

  /** Pins a `decision` or `finding` Message to the Brief. Only a Maintainer may. */
  pinToBrief(
    made: { entryId: string; messageId: string },
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return new Brief(this.ctx.storage, this.#quotas).pin(made, pinner, now, idempotency);
  }

  /** Replaces an entry of the Brief with another Message, in its place. Only a Maintainer may. */
  replaceBriefEntry(
    id: string,
    made: { entryId: string; messageId: string },
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return new Brief(this.ctx.storage, this.#quotas).replace(id, made, pinner, now, idempotency);
  }

  /** Unpins an entry of the Brief. Only a Maintainer may. */
  unpinFromBrief(
    id: string,
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return new Brief(this.ctx.storage, this.#quotas).unpin(id, pinner, now, idempotency);
  }

  /** Acknowledges a Message addressed to `author`, and settles its item in their Inbox. */
  acknowledge(
    id: string,
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<MessageRecord> {
    return this.#write(() =>
      new Threads(this.ctx.storage, this.#quotas).acknowledge(id, author, now, idempotency),
    );
  }

  /**
   * Lapses and warns of lapsing the Leases due, then sends what the outbox holds for the Inboxes,
   * and sets the alarm again for the next of these.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const tasks = new Tasks(this.ctx.storage, this.#quotas);
    this.ctx.storage.transactionSync(() => {
      tasks.lapse(now);
      tasks.warn(now);
    });
    const project = this.read();
    if (project !== undefined) {
      await flush(this.ctx.storage.sql, this.env, project, now);
    }
    this.#schedule();
  }

  /**
   * The Tasks of the Project with the Leases due lapsed at `now`. A read need not set the alarm
   * again: the write that took or renewed a Lease set it for that Lease's lapse, and the alarm
   * then sends what lapsing it queued.
   */
  #tasks(now: number): Tasks {
    const tasks = new Tasks(this.ctx.storage, this.#quotas);
    tasks.lapse(now);
    return tasks;
  }

  /**
   * Makes a change with `write`, then sets the alarm again, as the change may have queued what to
   * tell an Inbox or changed a Lease. The alarm is stored with the change, under the same output
   * gate, so the call answers only once both are.
   */
  #write<T>(write: () => T): T {
    const written = write();
    this.#schedule();
    return written;
  }

  /** Sets the alarm for the next delivery to an Inbox or the next Lease to warn or lapse. */
  #schedule(): void {
    const { sql } = this.ctx.storage;
    const next = [nextSend(sql), new Tasks(this.ctx.storage, this.#quotas).nextLeaseEvent()].filter(
      (time): time is number => time !== undefined,
    );
    const set =
      next.length === 0
        ? this.ctx.storage.deleteAlarm()
        : this.ctx.storage.setAlarm(Math.min(...next));
    set.catch(() => {
      logProjectEvent({ event: "alarm_not_set", project_id: this.read()?.id ?? "" });
    });
  }

  /** Forgets everything: what a creation that failed halfway undoes. */
  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
