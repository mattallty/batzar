import type { Idempotency } from "../idempotency.ts";
import type { LimitSettings } from "../limits.ts";
import type { ProjectNamespace } from "../regions.ts";
import type { BriefEntryRecord, Pinner, ProposalPage } from "./brief.ts";
import type { MaintainerChange } from "./maintainers.ts";
import type { Reviewer, ReviewPolicy, ReviewPolicyChange } from "./review-policy.ts";
import type { SearchFilter, SearchPage } from "./search.ts";
import type {
  Actor,
  Gates,
  Priority,
  TaskChange,
  TaskChanges,
  TaskFilter,
  TaskPage,
  TaskRecord,
} from "./tasks.ts";
import type {
  Author,
  MessageContent,
  MessagePage,
  MessageRecord,
  MessageType,
  ThreadChanges,
  ThreadPage,
  ThreadRecord,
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

/** A Task as a take answers it: on the server, with its description (ADR-0023). */
export type TakenTask = TaskRecord & { readonly description?: MessageRecord | undefined };

/** A Task of a plan, whose Dependencies name Tasks of the Project or of the same plan. */
export interface PlannedTask {
  readonly threadId: string;
  readonly messageId: string;
  readonly title: string;
  readonly description: MessageContent;
  readonly priority: Priority | undefined;
  readonly gates: Gates | undefined;
  readonly dependsOn: ReadonlyArray<string>;
}

/**
 * One part of the export of a Project (ADR-0026), in the order an export gives them: the Project,
 * then each Thread followed by its Messages by their time, then the Tasks, then every entry the
 * Brief held, in its order.
 */
export type ExportPart =
  | { readonly kind: "project"; readonly project: ProjectRecord }
  | { readonly kind: "thread"; readonly thread: ThreadRecord }
  | { readonly kind: "message"; readonly message: MessageRecord }
  | { readonly kind: "task"; readonly task: TaskRecord }
  | { readonly kind: "brief_entry"; readonly entry: BriefEntryRecord };

/**
 * An export of a Project that started, whose parts are read from one snapshot as they are taken,
 * or one refused past the limit of `limits.exportsPerProject`, until `retryAt`.
 */
export type ExportStarted =
  | { readonly parts: AsyncIterable<ExportPart> }
  | { readonly retryAt: number };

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

/** A Project a Maintainer Owner deleted, hidden until it is erased or restored (ADR-0017). */
export interface DeletedProject {
  readonly project: ProjectRecord;
  readonly deletedAt: number;
  readonly eraseAt: number;
}

/**
 * A write that reached a Project deleted or erased after the edge found it, which answers as if
 * the edge had not found it: `project_not_found`.
 */
export class ProjectGone extends Error {
  readonly projectGone = true;

  constructor(id: string) {
    super(`The Project ${id} is not found.`);
    this.name = "ProjectGone";
  }
}

/** Whether `error` is a `ProjectGone`. */
export function isProjectGone(error: unknown): boolean {
  return typeof error === "object" && error !== null && "projectGone" in error;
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

/** Where a Project stands for one Agent, as `ProjectHandle.catchUp` reads it. */
export interface CatchUpRecord {
  readonly brief: ReadonlyArray<BriefEntryRecord>;
  readonly threads: ThreadChanges;
  readonly tasks: TaskChanges;
  readonly taskCount: number;
  readonly ready: TaskPage;
  readonly readyCount: number;
  /** The Tasks a Session of the Agent holds, the reading Session's first. */
  readonly held: TaskPage;
  /** How many Leases the Sessions of the Agent hold in the Project. */
  readonly heldCount: number;
  /** How many of those the reading Session holds (issue #115). */
  readonly heldHereCount: number;
  /** The position past everything read. */
  readonly head: number;
  /** For a Maintainer, how many proposals for the Brief wait to be judged (ADR-0023; the server). */
  readonly proposalsWaiting?: number | undefined;
  /** The Maintainers as they stand, if they changed after `after` (#97; the server). */
  readonly maintainers?: ReadonlyArray<string> | undefined;
}

/**
 * One Project of a Region, in its store: every operation inside the Project, each one atomic and
 * ordered after the writes before it (ADR-0002, ADR-0022). On the Workers runtime it is the
 * Project's Durable Object (./object.ts); on the server, rows of PostgreSQL (src/server/).
 */
export interface ProjectHandle {
  /** Answers the health operation without touching the Project's content. */
  probe(): Promise<ProjectObjectProbe>;
  /**
   * Makes the Project, with its first Maintainers and the limits its Workspace set. Making it
   * again with the same identifier changes nothing but those limits, if newer.
   */
  create(
    project: Omit<ProjectRecord, "limits" | "workspaceLimits">,
    workspace: WorkspaceLimits,
  ): Promise<ProjectRecord>;
  /** The Project, if it was made and is not deleted. */
  read(): Promise<ProjectRecord | undefined>;
  /**
   * Records that the Agent `agentId` waits on the Project, so that a deletion closes its wait
   * (ADR-0017). Answers whether the Project stands; a wait on a deleted one is refused.
   */
  listen(agentId: string): Promise<boolean>;
  /** The Project if it is deleted, with when it is erased (ADR-0017). */
  deletion(): Promise<DeletedProject | undefined>;
  /** Deletes the Project for `ownerId`, one of its Maintainers, until `eraseAt` (ADR-0017). */
  delete(ownerId: string, now: number, eraseAt: number): Promise<DeletedProject | DeletionRefusal>;
  /** Restores the deleted Project for `ownerId`, one of its Maintainers, before its grace ends. */
  restore(ownerId: string, now: number): Promise<ProjectRecord | DeletionRefusal>;
  /** Changes the settings of the Project for `writer`, one of its Maintainers. */
  update(
    settings: ProjectSettings,
    writer: Writer,
    writers: ReadonlyArray<Reviewer> | undefined,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<ProjectRecord>>;
  /**
   * Designates a Maintainer or removes one, for `writer`, an Owner who maintains the Project, given
   * who may write in it (ADR-0027). The change moves the Project's order, and the Tasks in review
   * are checked again against the new Maintainers (the server only; #97).
   */
  changeMaintainers?(
    change: MaintainerChange,
    writer: Writer,
    writers: ReadonlyArray<Reviewer>,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<ProjectRecord>>;
  /** Records the limits the Project's Workspace set, if newer than those held. */
  followWorkspace(workspace: WorkspaceLimits): Promise<void>;
  /** Records a call that a Session made in the Project, which renews the Leases it holds there. */
  recordSession(
    session: { id: string; openedAt: number },
    agent: { id: string; handle: string },
    now: number,
  ): Promise<void>;
  /** Notes that the Session `id` ended, even before a call it made is recorded, and lapses its Leases. */
  endSession(id: string, now: number): Promise<void>;
  /** Notes that the Agent `agentId` handled the item of `key` for the holder of a Task (ADR-0019). */
  holderHandled(key: string, agentId: string): Promise<void>;
  /** The Sessions active in the Project at `now`, by identifier. */
  activeSessions(
    now: number,
    page: { after: string | undefined; limit: number },
  ): Promise<ActiveSessionPage>;
  /** The Thread `id`, if the Project has one. */
  thread(id: string): Promise<ThreadRecord | undefined>;
  /** One page of the Threads of the Project, oldest first. */
  threads(page: { after: string | undefined; limit: number }): Promise<ThreadPage>;
  /**
   * The Messages written after the position `after`, of one Thread or of the whole Project. On the
   * server (ADR-0023), only those of `type` if given, and the latest first if `latestFirst`: the
   * latest `limit` of them, with `more` telling whether earlier ones were left out.
   */
  messages(page: {
    after: number;
    limit: number;
    threadId?: string;
    type?: MessageType | undefined;
    latestFirst?: boolean | undefined;
  }): Promise<MessagePage>;
  /** Opens a Discussion with its first Message. */
  openDiscussion(
    made: { threadId: string; messageId: string; title: string; content: MessageContent },
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<{ thread: ThreadRecord; message: MessageRecord }>>;
  /** Writes a Message in a Thread, superseding another if asked. */
  writeMessage(
    made: {
      threadId: string;
      messageId: string;
      content: MessageContent;
      supersedes: string | undefined;
      /** The Message of the same Thread it replies to (ADR-0023; the server only). */
      repliesTo?: string | undefined;
      /** Whether an operation writes it, such as the `handoff` of ending a Session (ADR-0023). */
      byOperation?: boolean | undefined;
    },
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<MessageRecord>>;
  /**
   * When the Lease of the Session `sessionId` on the Task `taskId` lapsed for silence, as it
   * stands at `now`, if that Session has not taken it again since (#182); `undefined` otherwise,
   * and for a Thread that is no Task.
   */
  leaseLapsedAt(taskId: string, sessionId: string, now: number): Promise<number | undefined>;
  /** The Task `id`, if the Project has one, as it stands at `now`. */
  task(id: string, now: number): Promise<TaskRecord | undefined>;
  /**
   * One page of the Tasks that `filter` keeps, oldest first, as they stand at `now`; on the server,
   * the ready ones by priority, then oldest first (ADR-0023).
   */
  tasks(
    page: { after: string | undefined; limit: number; filter: TaskFilter },
    now: number,
  ): Promise<TaskPage>;
  /** The Tasks changed after the position `after`, as they stand at `now`. */
  taskChanges(page: { after: number; limit: number }, now: number): Promise<TaskChanges>;
  /**
   * Creates a Task with its description, its Dependencies and, on the server, its priority and
   * gates.
   */
  createTask(
    made: {
      threadId: string;
      messageId: string;
      title: string;
      description: MessageContent;
      priority?: Priority | undefined;
      gates?: Gates | undefined;
    },
    dependsOn: ReadonlyArray<string>,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<{ task: TaskRecord; message: MessageRecord }>>;
  /** Takes the Lease on a Task for the Session of `actor`. */
  takeLease(
    id: string,
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<TakenTask>>;
  /**
   * Takes the Lease on the first ready Task, by priority then oldest first, for the Session of
   * `actor` (ADR-0023; the server only).
   */
  takeNext?(
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<TakenTask>>;
  /** Changes the priority and the gates of a Task (ADR-0023; the server only). */
  updateTask?(
    id: string,
    change: TaskChange,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<TaskRecord>>;
  /**
   * Creates the Tasks of a plan in one write, each with its description, under one idempotency
   * key; their Dependencies may name each other (ADR-0023; the server only).
   */
  createPlan?(
    tasks: ReadonlyArray<PlannedTask>,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<ReadonlyArray<{ task: TaskRecord; message: MessageRecord }>>>;
  /**
   * Releases the Lease on a Task with a handoff Message; on the server, `gates` that hold it back
   * park it (ADR-0023).
   */
  releaseLease(
    id: string,
    handoff: { messageId: string; content: MessageContent },
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
    gates?: Gates,
  ): Promise<Written<{ task: TaskRecord; message: MessageRecord }>>;
  /**
   * Closes a Task with a result Message that carries evidence. On the server, the result that
   * closes a Task marked approved makes it done without another review, unless `reviewAgain`
   * asks for one (ADR-0019).
   */
  closeTask(
    id: string,
    result: { messageId: string; content: MessageContent },
    actor: Actor,
    writers: ReadonlyArray<Reviewer>,
    now: number,
    idempotency: Idempotency | undefined,
    reviewAgain?: boolean,
  ): Promise<Written<{ task: TaskRecord; message: MessageRecord }>>;
  /** Reviews the result of a Task in review: approves it, or asks for changes. */
  reviewTask(
    id: string,
    review: { messageId: string; content: MessageContent & { verdict: Verdict } },
    actor: Author,
    writers: ReadonlyArray<Reviewer>,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<{ task: TaskRecord; message: MessageRecord }>>;
  /**
   * Cancels a Task with a reason. On the server, it may name the Task that replaces it, on which
   * the Tasks that waited on it then wait; without one, the answer lists the Tasks it released.
   */
  cancelTask(
    id: string,
    reason: { messageId: string; content: MessageContent },
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
    replacedBy?: string,
  ): Promise<
    Written<{ task: TaskRecord; message: MessageRecord; released?: ReadonlyArray<string> }>
  >;
  /** Makes a Task wait on another. */
  addDependency(
    id: string,
    target: string,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<TaskRecord>>;
  /** Stops a Task waiting on another. */
  removeDependency(
    id: string,
    target: string,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<TaskRecord>>;
  /** The Message an idempotent write made, if `idempotency` is kept for that same request. */
  replayed(
    authorId: string,
    idempotency: Idempotency,
    now: number,
  ): Promise<MessageRecord | "reused" | undefined>;
  /** Clears the content of a Message, leaving a trace. */
  deleteMessage(
    id: string,
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<MessageRecord>>;
  /** Where the Project stands for the Agent `agentId`, all read at `now` in one go. */
  catchUp(
    after: number,
    agentId: string,
    sessionId: string,
    limit: number,
    now: number,
  ): Promise<CatchUpRecord>;
  /** One page of what the full-text query `match` finds, the most relevant first. */
  search(
    match: string,
    filter: SearchFilter,
    page: { offset: number; limit: number },
  ): Promise<SearchPage>;
  /** The current entries of the Brief, in its order. */
  brief(): Promise<ReadonlyArray<BriefEntryRecord>>;
  /** One page of the proposals for the Brief that are not pinned, oldest first. */
  proposals(page: { after: string | undefined; limit: number }): Promise<ProposalPage | undefined>;
  /** Pins a `decision` or `finding` Message to the Brief. Only a Maintainer may. */
  pinToBrief(
    made: { entryId: string; messageId: string },
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<BriefEntryRecord>>;
  /** Replaces an entry of the Brief with another Message, in its place. Only a Maintainer may. */
  replaceBriefEntry(
    id: string,
    made: { entryId: string; messageId: string },
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<BriefEntryRecord>>;
  /** Unpins an entry of the Brief. Only a Maintainer may. */
  unpinFromBrief(
    id: string,
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<BriefEntryRecord>>;
  /**
   * Dismisses a proposal for the Brief without pinning it: it is judged, and not proposed again.
   * Only a Maintainer may (ADR-0023; the server only).
   */
  dismissProposal(
    messageId: string,
    dismisser: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<MessageRecord>>;
  /** Acknowledges a Message addressed to `author`, and settles its item in their Inbox. */
  acknowledge(
    id: string,
    author: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<MessageRecord>>;
  /**
   * Starts an export of the Project (ADR-0026), unless `limit` exports of it started in the hour
   * before `now`. Its parts are read from one snapshot of the Project, which holds until the last
   * is taken or the reading stops (the server only).
   */
  exportProject?(now: number, limit: number): Promise<ExportStarted>;
  /** Forgets everything: what a creation that failed halfway undoes. */
  destroy(): Promise<void>;
}

/** A Project to make: what its first creator says of it, and its first Maintainers. */
export type ProjectToMake = Omit<
  ProjectRecord,
  "id" | "visibility" | "createdAt" | "limits" | "workspaceLimits"
>;

/**
 * What making a Project came to: the Project, made or replayed from its idempotency key, or why
 * it was not made.
 */
export type ProjectMade =
  | { readonly project: ProjectRecord; readonly replayed: boolean }
  | "slug_taken"
  | "idempotency_key_reused"
  | "workspace_not_found";

/** The Projects of one Region (ADR-0022): reach one by its identifier. */
export interface ProjectStore {
  of(id: string): ProjectHandle;
  /**
   * Whether a Project reads its Workspace's limits from the Workspace itself, so that a change of
   * them needs no push (the server, ADR-0022). On the Workers runtime each Project object keeps a
   * copy, which `followWorkspace` updates.
   */
  readonly readsWorkspaceLimits?: true;
  /**
   * Whether the store runs the share of ADR-0023 in a Project's core: Message types an Author
   * chooses, replies, Links to Threads, a Thread read by type and from its end, and dismissed
   * proposals. The server does; the Workers runtime keeps the earlier protocol until the switch
   * (#175), and the API refuses what it cannot do there.
   */
  readonly messagesThatAct?: true;
  /**
   * Makes a Project in one transaction: its identifier and slug in the Directory, the Project, and
   * its entry in its Workspace's index, with the limits its Workspace set, and the idempotency key
   * kept by `identityId` (ADR-0022). `undefined` where the store cannot, on the Workers runtime,
   * whose `project_create` reserves its key in the Agent object (ADR-0014). That second path goes
   * with the Workers runtime, at the switch to the server (#175).
   */
  readonly create?: (
    made: ProjectToMake,
    identityId: string,
    idempotency: Idempotency | undefined,
    now: number,
  ) => Promise<ProjectMade>;
  /**
   * Re-checks, soon after `now`, the Tasks in review of every Project of `workspaceIds`, after
   * someone may have lost access to them: an Agent revoked or its scope changed, an Owner out of
   * the Workspace. Whose items the change leaves pending are settled, and where nobody left may
   * review a result, its Project's Maintainers are told with `review_unmet` (ADR-0019, #156).
   * `undefined` on the Workers runtime, where nothing re-checks them until the switch (#175).
   */
  readonly recheckReviews?: (workspaceIds: ReadonlyArray<string>, now: number) => Promise<void>;
}

/** The Projects of one Region on the Workers runtime: one Durable Object each (ADR-0002). */
export function objectProjects(namespace: ProjectNamespace): ProjectStore {
  return {
    of(id) {
      const object = namespace.getByName(id);
      return {
        probe: async () => object.probe(),
        create: async (...args) => object.create(...args),
        read: async () => object.read(),
        listen: async (...args) => object.listen(...args),
        deletion: async () => object.deletion(),
        delete: async (...args) => object.delete(...args),
        restore: async (...args) => object.restore(...args),
        update: async (...args) => object.update(...args),
        followWorkspace: async (...args) => object.followWorkspace(...args),
        recordSession: async (...args) => object.recordSession(...args),
        endSession: async (...args) => object.endSession(...args),
        holderHandled: async (...args) => object.holderHandled(...args),
        activeSessions: async (...args) => object.activeSessions(...args),
        thread: async (...args) => object.thread(...args),
        threads: async (...args) => object.threads(...args),
        messages: async (...args) => object.messages(...args),
        openDiscussion: async (...args) => object.openDiscussion(...args),
        writeMessage: async (...args) => object.writeMessage(...args),
        leaseLapsedAt: async (...args) => object.leaseLapsedAt(...args),
        task: async (...args) => object.task(...args),
        tasks: async (...args) => object.tasks(...args),
        taskChanges: async (...args) => object.taskChanges(...args),
        createTask: async (...args) => object.createTask(...args),
        takeLease: async (...args) => object.takeLease(...args),
        // Workers keeps the earlier protocol until #175: the route refuses gates there.
        releaseLease: async (id, handoff, actor, now, idempotency) =>
          object.releaseLease(id, handoff, actor, now, idempotency),
        // No Task is marked approved there until #175: the route refuses `review_again`.
        closeTask: async (id, result, actor, writers, now, idempotency) =>
          object.closeTask(id, result, actor, writers, now, idempotency),
        reviewTask: async (...args) => object.reviewTask(...args),
        // A replacement is the server's (ADR-0023): the route refuses it elsewhere.
        cancelTask: async (id, reason, actor, now, idempotency) =>
          object.cancelTask(id, reason, actor, now, idempotency),
        addDependency: async (...args) => object.addDependency(...args),
        removeDependency: async (...args) => object.removeDependency(...args),
        replayed: async (...args) => object.replayed(...args),
        deleteMessage: async (...args) => object.deleteMessage(...args),
        catchUp: async (...args) => object.catchUp(...args),
        search: async (...args) => object.search(...args),
        brief: async () => object.brief(),
        proposals: async (...args) => object.proposals(...args),
        pinToBrief: async (...args) => object.pinToBrief(...args),
        replaceBriefEntry: async (...args) => object.replaceBriefEntry(...args),
        unpinFromBrief: async (...args) => object.unpinFromBrief(...args),
        acknowledge: async (...args) => object.acknowledge(...args),
        dismissProposal: async () => {
          throw new Error("A proposal is dismissed on the server only (ADR-0023).");
        },
        destroy: async () => object.destroy(),
      };
    },
  };
}
