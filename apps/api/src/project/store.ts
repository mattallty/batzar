import type { Access } from "../identity/scope.ts";
import type { Idempotency } from "../idempotency.ts";
import type { LimitSettings } from "../limits.ts";
import type { BriefEntryRecord, Pinner, ProposalPage } from "./brief.ts";
import type { MaintainerChange } from "./maintainers.ts";
import type { ReviewPolicy, ReviewPolicyChange } from "./review-policy.ts";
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

/** A Task as a take answers it, with its description (ADR-0023). */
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

/**
 * A write of a writer whose scope lets it read the Project, not write in it, which the write
 * found under the lock of the Project (#268): `insufficient_scope`.
 */
export class ProjectReadOnly extends Error {
  readonly projectReadOnly = true;

  constructor(id: string) {
    super(`The Project ${id} is only readable to this writer.`);
    this.name = "ProjectReadOnly";
  }
}

/** Whether `error` is a `ProjectReadOnly`. */
export function isProjectReadOnly(error: unknown): boolean {
  return typeof error === "object" && error !== null && "projectReadOnly" in error;
}

/**
 * Who writes through a handle of the Project, as a call knows them before it reads the Project
 * (#268). Each write checks it in the read it makes under the lock of the Project's row, so that a
 * write reads its Project once and decides its access on what stands under the lock: the Project
 * not deleted, the Owner a Member of its Workspace, and `access` letting them write. A Project the
 * writer may not reach at all throws `ProjectGone`; one they may only read, `ProjectReadOnly`.
 * Nothing is read through such a handle before one of its writes passed the check.
 */
export interface Writing {
  /** The Owner whose Workspaces the writer reaches: the Owner who writes, or the Agent's. */
  readonly ownerId: string;
  /** What the writer may do in the Project: the Agent's scope decides; an Owner writes. */
  readonly access: (project: ProjectRecord) => Access | undefined;
  /**
   * The Session of an Agent's call and whose Sessions it is among: the write records the call in
   * the Project in its own transaction, unless it was recorded within the minute (#244).
   */
  readonly inSession?:
    | {
        readonly identityId: string;
        readonly session: { readonly id: string; readonly openedAt: number };
        readonly agent: { readonly id: string; readonly handle: string };
      }
    | undefined;
  /** Told the Project as the write read it under the lock, once the writer may write in it. */
  readonly admitted: (project: ProjectRecord) => void;
}

/** Why a deletion or a restoration is refused. */
export type DeletionRefusal = "project_not_found" | "not_maintainer";

/**
 * The settings of a Project that its Maintainers change, those left out staying as they are. A
 * limit set to `null` returns to the default.
 */
export interface ProjectSettings {
  /**
   * The fields of the review policy that change, from the policy as it stands under the lock of
   * the Project, which the write reads (#268).
   */
  readonly review?: ((current: ReviewPolicy) => ReviewPolicyChange) | undefined;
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
  /** For a Maintainer, how many proposals for the Brief wait to be judged (ADR-0023). */
  readonly proposalsWaiting?: number | undefined;
  /** The Maintainers as they stand, if they changed after `after` (#97). */
  readonly maintainers?: ReadonlyArray<string> | undefined;
}

/**
 * One Project, in its store: every operation inside the Project, each one atomic and
 * ordered after the writes before it (ADR-0002, ADR-0022), in rows of PostgreSQL (src/server/).
 */
export interface ProjectHandle {
  /** The Project, if it was made and is not deleted. */
  read(): Promise<ProjectRecord | undefined>;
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
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<ProjectRecord>>;
  /**
   * Designates a Maintainer or removes one, for `writer`, an Owner who maintains the Project, among
   * who may write in it as the write reads them (ADR-0028). The change moves the Project's order, and the Tasks in review
   * are checked again against the new Maintainers (#97).
   */
  changeMaintainers(
    change: MaintainerChange,
    writer: Writer,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<ProjectRecord>>;
  /**
   * The Project, unless it is deleted, if `ownerId` is a Member of its Workspace: what an Agent of
   * that Owner or the Owner may reach, in one read with the index of Projects (#248). Given the
   * Session of a call and its Agent, `recorded` says whether the call has nothing to record there:
   * the Session is known to its store in the Project, and `recordSession` was called for it within
   * the last minute and would change nothing now; `false` otherwise.
   */
  reach(
    ownerId: string,
    inSession:
      | {
          readonly session: { readonly id: string; readonly openedAt: number };
          readonly agent: { readonly id: string; readonly handle: string };
        }
      | undefined,
    now: number,
  ): Promise<{ readonly project: ProjectRecord; readonly recorded: boolean } | undefined>;
  /**
   * Records a call that a Session made in the Project, which renews the Leases it holds there. It
   * always writes: a caller asks `reach` first and calls it only when `recorded` is `false`, so
   * that a Session is recorded, and its Leases renewed, at most once a minute (#244, #248). A
   * write through a handle given `Writing` records its call itself, in its own transaction (#268).
   */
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
   * The Messages written after the position `after`, of one Thread or of the whole Project; only
   * those of `type` if given, and the latest first if `latestFirst`: the latest `limit` of them,
   * with `more` telling whether earlier ones were left out (ADR-0023).
   */
  messages(page: {
    after: number;
    limit: number;
    threadId?: string;
    type?: MessageType | undefined;
    latestFirst?: boolean | undefined;
  }): Promise<MessagePage>;
  /**
   * The Thread `threadId`, if the Project has one, and one page of its Messages as `messages`
   * reads them: one snapshot, one transaction (#248).
   */
  threadWithMessages(
    threadId: string,
    page: {
      after: number;
      limit: number;
      type?: MessageType | undefined;
      latestFirst?: boolean | undefined;
    },
  ): Promise<{ thread: ThreadRecord; page: MessagePage } | undefined>;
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
      /** The Message of the same Thread it replies to (ADR-0023). */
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
   * One page of the Tasks that `filter` keeps, as they stand at `now`: the ready ones by priority,
   * then oldest first (ADR-0023).
   */
  tasks(
    page: { after: string | undefined; limit: number; filter: TaskFilter },
    now: number,
  ): Promise<TaskPage>;
  /** The Tasks changed after the position `after`, as they stand at `now`. */
  taskChanges(page: { after: number; limit: number }, now: number): Promise<TaskChanges>;
  /**
   * Creates a Task with its description, its Dependencies, its priority and its gates.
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
   * `actor` (ADR-0023).
   */
  takeNext(
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<TakenTask>>;
  /** Changes the priority and the gates of a Task (ADR-0023). */
  updateTask(
    id: string,
    change: TaskChange,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<TaskRecord>>;
  /**
   * Creates the Tasks of a plan in one write, each with its description, under one idempotency
   * key; their Dependencies may name each other (ADR-0023).
   */
  createPlan(
    tasks: ReadonlyArray<PlannedTask>,
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<ReadonlyArray<{ task: TaskRecord; message: MessageRecord }>>>;
  /**
   * Releases the Lease on a Task with a handoff Message; `gates` that hold it back park it
   * (ADR-0023).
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
   * Closes a Task with a result Message that carries evidence. The result that closes a Task
   * marked approved makes it done without another review, unless `reviewAgain`
   * asks for one (ADR-0019).
   */
  closeTask(
    id: string,
    result: { messageId: string; content: MessageContent },
    actor: Actor,
    now: number,
    idempotency: Idempotency | undefined,
    reviewAgain?: boolean,
  ): Promise<Written<{ task: TaskRecord; message: MessageRecord }>>;
  /** Reviews the result of a Task in review: approves it, or asks for changes. */
  reviewTask(
    id: string,
    review: { messageId: string; content: MessageContent & { verdict: Verdict } },
    actor: Author,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Written<{ task: TaskRecord; message: MessageRecord }>>;
  /**
   * Cancels a Task with a reason. It may name the Task that replaces it, on which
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
   * Only a Maintainer may (ADR-0023).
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
   * is taken or the reading stops.
   */
  exportProject(now: number, limit: number): Promise<ExportStarted>;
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

/** The Projects (ADR-0022): reach one by its identifier. */
export interface ProjectStore {
  /** The Project `id`; given `writing`, a handle whose writes check who writes (#268). */
  of(id: string, writing?: Writing): ProjectHandle;
  /**
   * Makes a Project in one transaction: its identifier and slug in the Directory, the Project, and
   * its entry in its Workspace's index, with the limits its Workspace set, and the idempotency key
   * kept by `identityId` (ADR-0022).
   */
  readonly create: (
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
   */
  readonly recheckReviews: (workspaceIds: ReadonlyArray<string>, now: number) => Promise<void>;
}
