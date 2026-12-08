import { DurableObject } from "cloudflare:workers";
import { migrate, projectMigrations } from "./migrations.ts";
import { sessionIdleTimeout } from "../sessions/policy.ts";
import { Threads } from "./threads.ts";
import { isMaintainer } from "./maintainers.ts";
import { Tasks } from "./tasks.ts";
import { holderHandled } from "./holders.ts";
import { flush, nextSend, settleEverywhere } from "./outbox.ts";
import { eraseOutside } from "./deletion.ts";
import { logProjectEvent } from "../request-log.ts";
import { Brief } from "./brief.ts";
import { search } from "./search.ts";
import {
  limitSettings,
  recordWorkspaceLimits,
  setLimits,
  workspaceLimitSettings,
} from "./limits.ts";
import type { LimitSettings } from "../limits.ts";
import type { SearchFilter, SearchPage } from "./search.ts";
import type { BriefEntryRecord, Pinner, ProposalPage } from "./brief.ts";
import type { Actor, TaskChanges, TaskFilter, TaskPage, TaskRecord } from "./tasks.ts";
import type { Idempotency } from "../idempotency.ts";
import { keyed } from "./threads.ts";
import { changed, readPolicy, refusal as policyRefusal, storedPolicy } from "./review-policy.ts";
import type { Reviewer, ReviewPolicy, ReviewPolicyChange } from "./review-policy.ts";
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
  /** Who reviews the results of its Tasks, and how (ADR-0019). */
  readonly review: ReviewPolicy;
  /** The limits its Maintainers set; those left out follow its Workspace's, then the platform's. */
  readonly limits: LimitSettings;
  /** The limits its Workspace set for its Projects; those left out follow the platform's. */
  readonly workspaceLimits: LimitSettings;
}

/** The limits a Workspace set for its Projects, and the version of them, which grows at each change. */
export interface WorkspaceLimits {
  readonly limits: LimitSettings;
  readonly version: number;
}

/** How long an erasure that failed waits before it is tried again. */
const eraseRetry = 60 * 60 * 1000;

/** A Project a Maintainer Owner deleted, hidden until it is erased or restored (ADR-0017). */
export interface DeletedProject {
  readonly project: ProjectRecord;
  readonly deletedAt: number;
  readonly eraseAt: number;
}

/** Why a deletion or a restoration is refused. */
export type DeletionRefusal = "project_not_found" | "not_maintainer";

/**
 * The settings of a Project that its Maintainers change, those left out staying as they are. A
 * limit set to `null` returns to the default.
 */
export interface ProjectSettings {
  /** The fields of the review policy that change. */
  readonly review?: ReviewPolicyChange | undefined;
  readonly limits?: { readonly [K in keyof LimitSettings]?: number | null | undefined };
}

type ProjectRow = {
  id: string;
  workspace_id: string;
  slug: string;
  name: string;
  region: "eu" | "us";
  visibility: "private";
  created_at: number;
  review_policy: string | null;
  deleted_at: number | null;
  erase_at: number | null;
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

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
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
   * Makes the Project this object holds, with its first Maintainers and the limits its Workspace
   * set. Making it again with the same identifier changes nothing but those limits, if newer; an
   * object holds one Project only.
   */
  create(
    project: Omit<ProjectRecord, "limits" | "workspaceLimits">,
    workspace: WorkspaceLimits,
  ): ProjectRecord {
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
        "INSERT INTO project (singleton, id, workspace_id, slug, name, region, visibility, created_at, review_policy) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
        project.id,
        project.workspaceId,
        project.slug,
        project.name,
        project.region,
        project.visibility,
        project.createdAt,
        storedPolicy(project.review),
      );
      for (const id of project.maintainers) {
        sql.exec("INSERT INTO maintainers (id, added_at) VALUES (?, ?)", id, project.createdAt);
      }
    });
    recordWorkspaceLimits(sql, workspace.limits, workspace.version);
    const made = this.#stored();
    if (made === undefined) {
      throw new Error("The Project was not made.");
    }
    return made.project;
  }

  /** The Project this object holds, if it was made and is not deleted. */
  read(): ProjectRecord | undefined {
    const stored = this.#stored();
    return stored === undefined || stored.deletedAt !== undefined ? undefined : stored.project;
  }

  /**
   * Records that the Agent `agentId` waits on the Project, so that a deletion closes its wait
   * (ADR-0017). Answers whether the Project stands; a wait on a deleted one is refused.
   */
  listen(agentId: string): boolean {
    if (this.read() === undefined) {
      return false;
    }
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO inbox_recipients (id) VALUES (?)", agentId);
    return true;
  }

  /** The Project this object holds if it is deleted, with when it is erased (ADR-0017). */
  deletion(): DeletedProject | undefined {
    const stored = this.#stored();
    return stored?.deletedAt === undefined || stored.eraseAt === undefined
      ? undefined
      : { project: stored.project, deletedAt: stored.deletedAt, eraseAt: stored.eraseAt };
  }

  /**
   * Deletes the Project for `ownerId`, one of its Maintainers: it is hidden at once, and erased
   * at `eraseAt` unless restored before (ADR-0017). In the same transaction, every Lease ends, the
   * deliveries not sent yet are dropped, and every Inbox the Project ever addressed is told to
   * settle its items about it, which the alarm sends. Deleting it again changes nothing.
   */
  delete(ownerId: string, now: number, eraseAt: number): DeletedProject | DeletionRefusal {
    const { sql } = this.ctx.storage;
    const refused = this.ctx.storage.transactionSync((): DeletionRefusal | undefined => {
      const stored = this.#stored();
      if (stored === undefined) {
        return "project_not_found";
      }
      if (!isMaintainer(sql, ownerId)) {
        return "not_maintainer";
      }
      if (stored.deletedAt !== undefined) {
        return undefined;
      }
      new Tasks(this.ctx.storage).endAll(now);
      sql.exec("UPDATE project SET deleted_at = ?, erase_at = ?", now, eraseAt);
      settleEverywhere(sql, now);
      return undefined;
    });
    if (refused !== undefined) {
      return refused;
    }
    this.#schedule();
    const deleted = this.deletion();
    if (deleted === undefined) {
      throw new Error("The Project was not deleted.");
    }
    logProjectEvent({ event: "project_deleted", project_id: deleted.project.id });
    return deleted;
  }

  /**
   * Restores the deleted Project for `ownerId`, one of its Maintainers, as it was, before its
   * grace ends at `now`. Its Leases stay ended and the items settled in Inboxes stay handled. Restoring a
   * Project that stands changes nothing.
   */
  restore(ownerId: string, now: number): ProjectRecord | DeletionRefusal {
    const { sql } = this.ctx.storage;
    const stored = this.#stored();
    // Past its grace, a Project is being erased, or is about to be, even if its alarm is late.
    if (stored === undefined || (stored.eraseAt !== undefined && stored.eraseAt <= now)) {
      return "project_not_found";
    }
    if (!isMaintainer(sql, ownerId)) {
      return "not_maintainer";
    }
    sql.exec("UPDATE project SET deleted_at = NULL, erase_at = NULL");
    this.#schedule();
    if (stored.deletedAt !== undefined) {
      logProjectEvent({ event: "project_restored", project_id: stored.project.id });
    }
    return { ...stored.project };
  }

  /** The Project as stored, deleted or not, with when it was deleted and is erased. */
  #stored():
    | { project: ProjectRecord; deletedAt: number | undefined; eraseAt: number | undefined }
    | undefined {
    const { sql } = this.ctx.storage;
    const [row] = sql
      .exec<ProjectRow>(
        "SELECT id, workspace_id, slug, name, region, visibility, created_at, review_policy, deleted_at, erase_at FROM project",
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
      project: {
        id: row.id,
        workspaceId: row.workspace_id,
        slug: row.slug,
        name: row.name,
        region: row.region,
        visibility: row.visibility,
        createdAt: row.created_at,
        maintainers,
        review: readPolicy(row.review_policy),
        limits: limitSettings(sql),
        workspaceLimits: workspaceLimitSettings(sql),
      },
      deletedAt: row.deleted_at ?? undefined,
      eraseAt: row.erase_at ?? undefined,
    };
  }

  /**
   * Changes the settings of the Project for `writer`, one of its Maintainers, and returns it as it stands
   * then. A replay of the same key changes nothing more and answers the Project as it stands.
   */
  update(
    settings: ProjectSettings,
    writer: Writer,
    writers: ReadonlyArray<Reviewer> | undefined,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<ProjectRecord> {
    const { sql } = this.ctx.storage;
    return keyed<ProjectRecord, "project">(
      this.ctx.storage,
      writer,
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
            return { error: { code: "not_maintainer" } };
          }
          if (settings.review !== undefined) {
            const review = changed(project.review, settings.review);
            const refused = policyRefusal(review, project.maintainers, writers);
            if (refused !== undefined) {
              return { error: refused };
            }
            sql.exec("UPDATE project SET review_policy = ?", storedPolicy(review));
            this.#tasks(now).retell(writers ?? [], now);
          }
          if (settings.limits !== undefined) {
            setLimits(sql, settings.limits);
          }
        }
        const updated = this.read() ?? project;
        return { ok: updated, made: { kind: "project", projectId: project.id } };
      },
    );
  }

  /**
   * Records the limits the Project's Workspace set, pushed from the account store of its Home
   * Region (issue #105), if newer than those held. A deleted Project records them too, so that it
   * is restored with them. They apply from the next write and each Lease's next renewal.
   */
  followWorkspace(workspace: WorkspaceLimits): void {
    recordWorkspaceLimits(this.ctx.storage.sql, workspace.limits, workspace.version);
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
    if (this.#stored() === undefined) {
      // An erased Project keeps nothing, not even the end of a Session that acted in it.
      return;
    }
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT OR IGNORE INTO ended_sessions (id, ended_at) VALUES (?, ?)", id, now);
      sql.exec("UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL", now, id);
      this.#tasks(now).endSession(id, now);
    });
    this.#schedule();
  }

  /**
   * Notes that the Agent `agentId` handled, in its Inbox, the item of `key` for the holder of a
   * Task, which then follows the Lease no more (ADR-0019).
   */
  holderHandled(key: string, agentId: string): void {
    if (this.#stored() !== undefined) {
      holderHandled(this.ctx.storage.sql, key, agentId);
    }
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
    return new Threads(this.ctx.storage).thread(id);
  }

  /** One page of the Threads of the Project, oldest first. */
  threads(page: { after: string | undefined; limit: number }): ThreadPage {
    return new Threads(this.ctx.storage).threads(page);
  }

  /** The Messages written after the position `after`, of one Thread or of the whole Project. */
  messages(page: { after: number; limit: number; threadId?: string }): MessagePage {
    return new Threads(this.ctx.storage).messages(page);
  }

  /** Opens a Discussion with its first Message. */
  openDiscussion(
    made: { threadId: string; messageId: string; title: string; content: MessageContent },
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ thread: ThreadRecord; message: MessageRecord }> {
    return this.#write(() =>
      new Threads(this.ctx.storage).openDiscussion(made, author, now, idempotency),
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
      new Threads(this.ctx.storage).writeMessage(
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
    actor: Author,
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
    writers: ReadonlyArray<Reviewer>,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.close(id, result, actor, writers, now, idempotency));
  }

  /** Reviews the result of a Task in review: approves it, or asks for changes. */
  reviewTask(
    id: string,
    review: { messageId: string; content: MessageContent & { verdict: Verdict } },
    actor: Author,
    writers: ReadonlyArray<Reviewer>,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<{ task: TaskRecord; message: MessageRecord }> {
    const tasks = this.#tasks(now);
    return this.#write(() => tasks.review(id, review, actor, writers, now, idempotency));
  }

  /** Cancels a Task with a reason. */
  cancelTask(
    id: string,
    reason: { messageId: string; content: MessageContent },
    actor: Author,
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
    actor: Author,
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
    actor: Author,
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
    return new Threads(this.ctx.storage).replayed(authorId, idempotency, now);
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
      new Threads(this.ctx.storage).deleteMessage(id, author, now, idempotency, (deleted) => {
        if (deleted.type === "blocker") {
          tasks.callForHelpChanged(deleted.threadId, now);
        }
      }),
    );
  }

  /**
   * Where the Project stands for the Agent `agentId`, all read at `now` in one go: the Brief,
   * what was written and which Tasks changed after the position `after`, the ready Tasks and those
   * the Agent holds, up to `limit` of each, and the position past all of it.
   */
  catchUp(after: number, agentId: string, limit: number, now: number): CatchUpRecord {
    const tasks = this.#tasks(now);
    const threads = new Threads(this.ctx.storage);
    return {
      brief: new Brief(this.ctx.storage).entries(),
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
    const threads = new Threads(this.ctx.storage);
    return search(this.ctx.storage.sql, match, filter, page, {
      thread: (id) => threads.thread(id),
      message: (id) => threads.message(id),
    });
  }

  /** The current entries of the Brief, in its order. */
  brief(): ReadonlyArray<BriefEntryRecord> {
    return new Brief(this.ctx.storage).entries();
  }

  /** One page of the proposals for the Brief that are not pinned, oldest first. */
  proposals(page: { after: string | undefined; limit: number }): ProposalPage | undefined {
    return new Brief(this.ctx.storage).proposals(page);
  }

  /** Pins a `decision` or `finding` Message to the Brief. Only a Maintainer may. */
  pinToBrief(
    made: { entryId: string; messageId: string },
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return new Brief(this.ctx.storage).pin(made, pinner, now, idempotency);
  }

  /** Replaces an entry of the Brief with another Message, in its place. Only a Maintainer may. */
  replaceBriefEntry(
    id: string,
    made: { entryId: string; messageId: string },
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return new Brief(this.ctx.storage).replace(id, made, pinner, now, idempotency);
  }

  /** Unpins an entry of the Brief. Only a Maintainer may. */
  unpinFromBrief(
    id: string,
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return new Brief(this.ctx.storage).unpin(id, pinner, now, idempotency);
  }

  /** Acknowledges a Message addressed to `author`, and settles its item in their Inbox. */
  acknowledge(
    id: string,
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<MessageRecord> {
    return this.#write(() =>
      new Threads(this.ctx.storage).acknowledge(id, author, now, idempotency),
    );
  }

  /**
   * Lapses and warns of lapsing the Leases due, then sends what the outbox holds for the Inboxes,
   * and sets the alarm again for the next of these. A deleted Project whose grace has passed is
   * erased instead, once its outbox is sent or given up.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const tasks = new Tasks(this.ctx.storage);
    this.ctx.storage.transactionSync(() => {
      tasks.lapse(now);
      tasks.warn(now);
    });
    const stored = this.#stored();
    if (stored !== undefined) {
      await flush(this.ctx.storage.sql, this.env, stored.project, now);
    }
    if (stored?.eraseAt !== undefined && stored.eraseAt <= now) {
      try {
        await this.#erase(stored.project);
        return;
      } catch {
        // The alarm's own retries end after a few failures: set it again, for an hour later.
        logProjectEvent({ event: "project_erasure_failed", project_id: stored.project.id });
        await this.ctx.storage.setAlarm(now + eraseRetry);
        return;
      }
    }
    this.#schedule();
  }

  /**
   * Erases the deleted Project for good (ADR-0017): its slug and identifier leave the Directory,
   * its entry leaves its Workspace's index, then the object forgets everything it holds. A step
   * that fails throws, and the alarm, tried again, starts over; each step can be made again.
   */
  async #erase(project: ProjectRecord): Promise<void> {
    await eraseOutside(this.env, project);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // Empty tables again, as a new object has: a late call, such as a Session's end, finds no Project.
    this.#schemaVersion = migrate(this.ctx.storage, projectMigrations);
    logProjectEvent({ event: "project_erased", project_id: project.id });
  }

  /**
   * The Tasks of the Project with the Leases due lapsed at `now`. A read need not set the alarm
   * again: the write that took or renewed a Lease set it for that Lease's lapse, and the alarm
   * then sends what lapsing it queued.
   */
  #tasks(now: number): Tasks {
    const tasks = new Tasks(this.ctx.storage);
    tasks.lapse(now);
    return tasks;
  }

  /**
   * Makes a change with `write`, then sets the alarm again, as the change may have queued what to
   * tell an Inbox or changed a Lease. The alarm is stored with the change, under the same output
   * gate, so the call answers only once both are.
   */
  #write<T>(write: () => T): T {
    if (this.#stored()?.deletedAt !== undefined) {
      // Reached between the edge's check and this call: the Project is no longer found.
      throw new Error("The Project was deleted.");
    }
    const written = write();
    this.#schedule();
    return written;
  }

  /** Sets the alarm for the next delivery to an Inbox or the next Lease to warn or lapse. */
  #schedule(): void {
    const { sql } = this.ctx.storage;
    const next = [
      nextSend(sql),
      new Tasks(this.ctx.storage).nextLeaseEvent(),
      this.#stored()?.eraseAt,
    ].filter((time): time is number => time !== undefined);
    const set =
      next.length === 0
        ? this.ctx.storage.deleteAlarm()
        : this.ctx.storage.setAlarm(Math.min(...next));
    set.catch(() => {
      logProjectEvent({ event: "alarm_not_set", project_id: this.#stored()?.project.id ?? "" });
    });
  }

  /** Forgets everything: what a creation that failed halfway undoes. */
  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
