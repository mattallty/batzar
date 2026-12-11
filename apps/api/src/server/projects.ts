import type { Pool, PoolClient } from "pg";
import pg from "pg";
import { z } from "zod";
import { quotaWindowMs } from "../limits.ts";
import type { LimitSettings } from "../limits.ts";
import {
  changed,
  readPolicy,
  refusal as policyRefusal,
  storedPolicy,
} from "../project/review-policy.ts";
import { idempotencyWindow } from "../idempotency.ts";
import { changedMaintainers } from "../project/maintainers.ts";
import type { Idempotency } from "../idempotency.ts";
import { newId } from "../ids.ts";
import { isProjectGone, ProjectGone, ProjectReadOnly } from "../project/store.ts";
import type {
  DeletedProject,
  ExportPart,
  ExportStarted,
  ProjectHandle,
  ProjectMade,
  ProjectRecord,
  ProjectStore,
  ProjectToMake,
  Writing,
} from "../project/store.ts";
import type {
  Author,
  MessageContent,
  MessageRecord,
  ThreadRecord,
  WriteRefusal,
} from "../project/threads.ts";
import { logProjectEvent } from "../request-log.ts";
import { sessionIdleTimeout } from "../sessions/policy.ts";
import { activityGranularity } from "../sessions/policy.ts";
import {
  briefEntries,
  briefHistory,
  dismiss,
  pin,
  proposals,
  proposalsWaiting,
  replace,
  unpin,
} from "./brief.ts";
import { openDates } from "./gates.ts";
import { holderHandled } from "./holders.ts";
import { rehome, settleProject } from "./inbox-items.ts";
import { schedule } from "./jobs.ts";
import type { JobHandler, JobKind } from "./jobs.ts";
import { search } from "./search.ts";
import { inTransaction } from "./sql.ts";
import { writersIn } from "./accounts.ts";
import { touchInProject } from "./sessions.ts";
import {
  acknowledge,
  check,
  deleteMessage,
  head,
  insertMessage,
  keyed,
  mustMessage,
  mustThread,
  nextPosition,
  openThread,
  readMessage,
  readMessagesAfter,
  readThread,
  readThreadInOrder,
  readThreads,
  replayed,
  threadChanges,
} from "./threads.ts";
import {
  addDependency,
  callForHelpChanged,
  cancelTask,
  closeTask,
  createPlan,
  createTask,
  endAllLeases,
  endLeasesOf,
  heldBy,
  leaseLapsedAt,
  lapse,
  leasesOf,
  readTask,
  readTaskChanges,
  readTasks,
  releaseLease,
  removeDependency,
  renew,
  retell,
  reviewTask,
  scheduleLeases,
  sessionDue,
  taskCounts,
  taskGuard,
  takeLease,
  takeNext,
  updateTask,
  warn,
} from "./tasks.ts";
import type { ProjectTransaction } from "./threads.ts";

/**
 * The Projects on the server (ADR-0022): rows of migrations/postgres/0003_projects.sql. Each operation runs in one transaction for one Project,
 * which `SET LOCAL batzar.project_id` names, so that row-level security keeps every other
 * Project's rows out of reach. A write locks the Project's row first (`FOR NO KEY UPDATE`), so
 * that the writes of one Project take turns (ADR-0002), and those of two Projects
 * never wait on each other; a read takes no lock and sees one snapshot. The timers of a Project,
 * the warning and lapse of its Leases and its erasure once deleted, are jobs (./jobs.ts), which
 * `projectJobs` runs.
 */
export function serverProjects(pool: Pool): ProjectStore {
  return {
    of: (id, writer) => serverProject(pool, id, writer),
    create: (made, identityId, idempotency, now) =>
      createProject(pool, made, identityId, idempotency, now),
    recheckReviews: (workspaceIds, now) => recheckReviews(pool, workspaceIds, now),
  };
}

/**
 * Sets, due at `now`, the job that re-checks the Tasks in review of each Project of
 * `workspaceIds`, which someone may no longer write in (#156), in the transaction of `db` when it
 * is in one. One statement: the jobs are set together, in the order of the Projects so that two
 * calls take their rows in the same order, and a job already set is only brought forward, unless
 * it failed and waits out its backoff, as `schedule` does.
 */
export async function recheckReviews(
  db: Pick<Pool | PoolClient, "query">,
  workspaceIds: ReadonlyArray<string>,
  now: number,
): Promise<void> {
  await db.query(
    `INSERT INTO jobs (kind, project_id, subject, due_at)
     SELECT 'review', id, '', $2 FROM projects WHERE workspace_id = ANY($1::text[])
     ORDER BY id COLLATE "C"
     ON CONFLICT (kind, project_id, subject) DO UPDATE SET due_at = CASE
       WHEN jobs.attempts = 0 THEN least(jobs.due_at, excluded.due_at)
       ELSE jobs.due_at END`,
    [workspaceIds, new Date(now)],
  );
}

/** Undoes all that a creation wrote, from its savepoint `making`, for the reason it answers. */
async function notMade(client: PoolClient): Promise<"slug_taken"> {
  await client.query("ROLLBACK TO SAVEPOINT making");
  return "slug_taken";
}

/**
 * Makes a Project in one transaction (ADR-0022): the idempotency key of `identityId`, the
 * Directory's identifier and slug, the Project, and its Workspace's index, with the limits the
 * Workspace set, read under a lock that a change of them waits for. A second call with the same
 * key waits for the first to end, then answers the Project it made; a call with a slug taken
 * leaves nothing behind, its key included.
 */
async function createProject(
  pool: Pool,
  made: ProjectToMake,
  identityId: string,
  idempotency: Idempotency | undefined,
  now: number,
): Promise<ProjectMade> {
  const id = newId("prj", now);
  return inTransaction(pool, async (client): Promise<ProjectMade> => {
    await client.query("SAVEPOINT making");
    if (idempotency !== undefined) {
      await client.query(
        "DELETE FROM project_keys WHERE identity_id = $1 AND key = $2 AND created_at <= $3",
        [identityId, idempotency.key, new Date(now - idempotencyWindow)],
      );
      const kept = await client.query(
        `INSERT INTO project_keys (identity_id, key, fingerprint, project_id, created_at)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (identity_id, key) DO NOTHING`,
        [identityId, idempotency.key, idempotency.fingerprint, id, new Date(now)],
      );
      if (kept.rowCount === 0) {
        // Another call wrote the key, and has committed: this one replays it.
        const { rows } = await client.query<{ fingerprint: string; project_id: string }>(
          "SELECT fingerprint, project_id FROM project_keys WHERE identity_id = $1 AND key = $2",
          [identityId, idempotency.key],
        );
        const [first] = rows;
        if (first === undefined) {
          throw new Error("An idempotency key of project_create went missing.");
        }
        if (first.fingerprint !== idempotency.fingerprint) {
          return "idempotency_key_reused";
        }
        await client.query("SELECT set_config('batzar.project_id', $1, true)", [first.project_id]);
        const replayed = await stored(client, first.project_id, false);
        if (replayed === undefined) {
          throw new Error(`The Project ${first.project_id} of an idempotency key is missing.`);
        }
        return { project: replayed.project, replayed: true };
      }
    }
    // The Owners it names as Maintainers are still Members of the Workspace: a departure (#95)
    // locks the Workspace's row for update, so this waits for it, then sees it, or the departure
    // waits for this creation and finds the Project made.
    await client.query("SELECT 1 FROM workspaces WHERE id = $1 FOR KEY SHARE", [made.workspaceId]);
    const { rows: departed } = await client.query(
      `SELECT 1 FROM owners WHERE id = ANY($2::text[]) AND NOT EXISTS (
         SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND owner_id = owners.id
       )`,
      [made.workspaceId, made.maintainers],
    );
    if (departed.length > 0) {
      await client.query("ROLLBACK TO SAVEPOINT making");
      return "workspace_not_found";
    }
    await client.query("SELECT set_config('batzar.project_id', $1, true)", [id]);
    await client.query("INSERT INTO identifiers (id) VALUES ($1)", [id]);
    const published = await client.query(
      `INSERT INTO published_identifiers (kind, within, value, id)
         VALUES ('project_slug', $1, $2, $3) ON CONFLICT (kind, within, value) DO NOTHING`,
      [made.workspaceId, made.slug, id],
    );
    if (published.rowCount === 0) {
      return notMade(client);
    }
    await client.query(
      `INSERT INTO project_records (id, workspace_id, slug, name, visibility, created_at,
           review_policy)
         VALUES ($1, $2, $3, $4, 'private', $5, $6::jsonb)`,
      [id, made.workspaceId, made.slug, made.name, new Date(now), storedPolicy(made.review)],
    );
    for (const [rank, maintainer] of made.maintainers.entries()) {
      await client.query(
        "INSERT INTO project_maintainers (project_id, id, added_at, rank) VALUES ($1, $2, $3, $4)",
        [id, maintainer, new Date(now), rank],
      );
    }
    const indexed = await client.query(
      `INSERT INTO projects (id, workspace_id, slug) VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id, slug) DO NOTHING`,
      [id, made.workspaceId, made.slug],
    );
    if (indexed.rowCount === 0) {
      return notMade(client);
    }
    const found = await stored(client, id, false);
    if (found === undefined) {
      throw new Error("The Project was not made.");
    }
    return { project: found.project, replayed: false };
  });
}

type ProjectRow = {
  id: string;
  workspace_id: string;
  slug: string;
  name: string;
  visibility: "private";
  created_at: Date;
  review_policy: string | null;
  writes_per_agent: number | null;
  writes_per_owner: number | null;
  lease_timeout_minutes: number | null;
  workspace_writes_per_agent: number | null;
  workspace_writes_per_owner: number | null;
  workspace_lease_timeout_minutes: number | null;
  deleted_at: Date | null;
  erase_at: Date | null;
};

// The limits of the Project's Workspace are read from the Workspace's row, in the same snapshot, so
// that a change of them reaches every Project of the Workspace in the transaction that makes it.
// That holds while a Project and its Workspace share one database (ADR-0029).
const projectColumns = `p.id, p.workspace_id, p.slug, p.name, p.visibility, p.created_at,
  p.review_policy::text AS review_policy, p.writes_per_agent, p.writes_per_owner,
  p.lease_timeout_minutes, w.writes_per_agent AS workspace_writes_per_agent,
  w.writes_per_owner AS workspace_writes_per_owner,
  w.lease_timeout_minutes AS workspace_lease_timeout_minutes, p.deleted_at, p.erase_at`;

/** Limits as a row keeps them, `null` where none is set. */
function limits(agent: number | null, owner: number | null, lease: number | null): LimitSettings {
  return {
    writesPerAgent: agent ?? undefined,
    writesPerOwner: owner ?? undefined,
    leaseTimeoutMinutes: lease ?? undefined,
  };
}

/** A Project as stored, deleted or not, with when it was deleted and is erased. */
interface StoredProject {
  readonly project: ProjectRecord;
  readonly deleted: boolean;
  readonly deletedAt: number | undefined;
  readonly eraseAt: number | undefined;
}

/**
 * The read of `stored` for the Project `project`, a parameter or a quoted literal. The Maintainers
 * come in the same statement: one round trip per Project read (#244).
 */
function storedRead(project: string, more = ""): string {
  return `SELECT ${projectColumns},
       ARRAY(SELECT m.id FROM project_maintainers m WHERE m.project_id = p.id ORDER BY m.rank)
         AS maintainers${more}
     FROM project_records p LEFT JOIN workspaces w ON w.id = p.workspace_id
     WHERE p.id = ${project}`;
}

/** A row of `stored`'s read: the Project's columns and its Maintainers. */
type StoredRow = ProjectRow & { maintainers: Array<string> };

/**
 * The rows of `storedRead` for the Project `id`, read under the lock of its row. Under READ
 * COMMITTED a statement reads from the snapshot it took when it began: one that waited for the
 * lock would read the Maintainers as they stood before the write it waited for, so that two
 * removals that each leave an Owner could together leave none (#255). The lock is taken first, in
 * a statement of its own, and the Project read in the next one, whose snapshot follows it: one
 * round trip still, a simple query of two statements with quoted literals.
 */
async function lockedRows<Row extends StoredRow = StoredRow>(
  client: PoolClient,
  id: string,
  more = "",
): Promise<Array<Row>> {
  const project = pg.escapeLiteral(id);
  const answered: unknown = await client.query(
    `SELECT 1 FROM project_records WHERE id = ${project} FOR NO KEY UPDATE;
     ${storedRead(project, more)}`,
  );
  const [, result] = lockedAnswer.parse(answered);
  return result.rows as Array<Row>;
}

/**
 * What `lockedRows` reads: the lock's result, then the Project's rows, typed as the parameterised
 * read types them, PostgreSQL giving the columns.
 */
const lockedAnswer = z.tuple([z.unknown(), z.object({ rows: z.array(z.custom<StoredRow>()) })]);

/**
 * The Project `id` under the lock of its row, for a write of `writing` (#268): in the same read,
 * whether its Owner reaches it, as `reach` reads it at the edge, and whether the call of its
 * Session has nothing to record there. Then the check of `writing`: a Project deleted, or one the
 * writer may not reach, throws `ProjectGone`, and one they may only read `ProjectReadOnly`.
 */
async function lockedFor(
  client: PoolClient,
  id: string,
  writing: Writing,
  now: number,
): Promise<{ project: ProjectRecord; recorded: boolean }> {
  const project = pg.escapeLiteral(id);
  const { inSession } = writing;
  const recorded =
    inSession === undefined
      ? "false"
      : recordedWithin(project, inSession.session, inSession.agent, now);
  const [row] = await lockedRows<StoredRow & { reached: boolean; recorded: boolean }>(
    client,
    id,
    `,
       ${reachedBy(project, writing.ownerId)} AS reached,
       ${recorded} AS recorded`,
  );
  const found = row === undefined ? undefined : storedOf(row);
  if (row === undefined || found === undefined || found.deleted || !row.reached) {
    throw new ProjectGone(id);
  }
  const access = writing.access(found.project);
  if (access === undefined) {
    throw new ProjectGone(id);
  }
  if (access !== "write") {
    throw new ProjectReadOnly(id);
  }
  return { project: found.project, recorded: row.recorded };
}

/**
 * Whether the Owner `ownerId`, a quoted literal, reaches the Project `project`: it has its entry in
 * the index of Projects, and the Owner is a Member of its Workspace. A condition of a statement
 * that runs after `set_config` names the Project.
 */
function reachedBy(project: string, ownerId: string): string {
  return `EXISTS (
         SELECT 1 FROM projects i JOIN workspace_members wm ON wm.workspace_id = i.workspace_id
         WHERE i.id = ${project} AND wm.owner_id = ${pg.escapeLiteral(ownerId)}
       )`;
}

/** The Project as stored, deleted or not, with whether it is deleted. */
export async function stored(
  client: PoolClient,
  id: string,
  lock: boolean,
): Promise<StoredProject | undefined> {
  const [row] = lock
    ? await lockedRows(client, id)
    : (await client.query<StoredRow>(storedRead("$1"), [id])).rows;
  return row === undefined ? undefined : storedOf(row);
}

/** The Project that a row of `storedRead` holds. */
function storedOf(row: StoredRow): StoredProject {
  return {
    project: {
      id: row.id,
      workspaceId: row.workspace_id,
      slug: row.slug,
      name: row.name,
      visibility: row.visibility,
      createdAt: row.created_at.getTime(),
      maintainers: row.maintainers,
      review: readPolicy(row.review_policy),
      limits: limits(row.writes_per_agent, row.writes_per_owner, row.lease_timeout_minutes),
      workspaceLimits: limits(
        row.workspace_writes_per_agent,
        row.workspace_writes_per_owner,
        row.workspace_lease_timeout_minutes,
      ),
    },
    deleted: row.deleted_at !== null,
    deletedAt: row.deleted_at?.getTime(),
    eraseAt: row.erase_at?.getTime(),
  };
}

/**
 * Runs `work` in a transaction for the Project `id`: one snapshot for a read, which locks
 * nothing; for a write, the lock of the Project's row, held until the transaction ends.
 */
async function inProject<T>(
  pool: Pool,
  id: string,
  mode: "read" | "write",
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  // The transaction opens and names its Project in one round trip (#244): a simple query of two
  // statements, which takes no parameter, so the identifier goes in as a quoted literal.
  const begin = mode === "read" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN";
  return inTransaction(
    pool,
    work,
    `${begin}; SELECT set_config('batzar.project_id', ${pg.escapeLiteral(id)}, true)`,
  );
}

/**
 * Runs `work` under the lock of the Project's row, with the Project as it stands then, after
 * lapsing the Leases past their time at `now`, and sets the job of its Leases again before the end.
 * A Project that is not made, or is deleted, was reached between the edge's check and this call:
 * it throws `ProjectGone`, which answers `project_not_found`.
 */
function writing<T>(
  pool: Pool,
  id: string,
  now: number,
  work: (transaction: ProjectTransaction) => Promise<T>,
  writer?: Writing,
): Promise<T> {
  return inProject(pool, id, "write", async (client) => {
    const found =
      writer === undefined
        ? await stored(client, id, true)
        : { ...(await lockedFor(client, id, writer, now)), deleted: false };
    if (found === undefined || found.deleted) {
      throw new ProjectGone(id);
    }
    const transaction = { client, project: found.project };
    await lapse(transaction, now);
    // The call of the Session is recorded in the write's own transaction, under the lock (#268).
    const inSession = writer?.inSession;
    if (inSession !== undefined && "recorded" in found && !found.recorded) {
      const { identityId, session, agent } = inSession;
      if ((await touchInProject(client, identityId, session.id, now, id)) !== undefined) {
        await listSession(transaction, session, agent, now);
      }
    }
    writer?.admitted(found.project);
    const result = await work(transaction);
    await scheduleLeases(transaction);
    return result;
  });
}

/**
 * Lists the Session as active in the Project of `transaction`, which it acted in at `now`, and
 * renews the Leases it holds there; how many Leases it renewed.
 */
async function listSession(
  transaction: ProjectTransaction,
  session: { readonly id: string; readonly openedAt: number },
  agent: { readonly id: string; readonly handle: string },
  now: number,
): Promise<number> {
  const { client, project } = transaction;
  const renewed = await renew(transaction, session.id, now);
  await client.query(
    `INSERT INTO project_sessions (project_id, id, agent_id, agent_handle, opened_at,
       last_activity_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, id) DO UPDATE SET agent_id = excluded.agent_id,
       agent_handle = excluded.agent_handle, opened_at = excluded.opened_at,
       last_activity_at = greatest(project_sessions.last_activity_at,
         excluded.last_activity_at)`,
    [project.id, session.id, agent.id, agent.handle, new Date(session.openedAt), new Date(now)],
  );
  return renewed;
}

/** The limits a change of settings names: a number sets one, `null` returns it to the default. */
const limitColumns = [
  ["writesPerAgent", "writes_per_agent"],
  ["writesPerOwner", "writes_per_owner"],
  ["leaseTimeoutMinutes", "lease_timeout_minutes"],
] as const;

/** Whether `agentId` is a Maintainer of the Project `projectId`. */
async function isMaintainer(
  client: PoolClient,
  projectId: string,
  agentId: string,
): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT 1 FROM project_maintainers WHERE project_id = $1 AND id = $2",
    [projectId, agentId],
  );
  return rows.length > 0;
}

/**
 * Makes the Maintainers of the Project `projectId` those of `next` from `current`: those that left
 * go, and those that came follow the others, in the order they became Maintainers.
 */
async function setMaintainers(
  client: PoolClient,
  projectId: string,
  current: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
  now: number,
): Promise<void> {
  const gone = current.filter((id) => !next.includes(id));
  if (gone.length > 0) {
    await client.query(
      "DELETE FROM project_maintainers WHERE project_id = $1 AND id = ANY($2::text[])",
      [projectId, gone],
    );
  }
  for (const id of next.filter((each) => !current.includes(each))) {
    await client.query(
      `INSERT INTO project_maintainers (project_id, id, added_at, rank)
       SELECT $1, $2, $3, coalesce(max(rank) + 1, 0) FROM project_maintainers WHERE project_id = $1`,
      [projectId, id, new Date(now)],
    );
  }
}

/** The Maintainers of the Project as they stand, if they changed after the position `after`. */
async function maintainersChangedAfter(
  client: PoolClient,
  projectId: string,
  after: number,
): Promise<ReadonlyArray<string> | undefined> {
  const { rows } = await client.query<{ maintainers_position: number }>(
    "SELECT maintainers_position FROM project_records WHERE id = $1",
    [projectId],
  );
  if ((rows[0]?.maintainers_position ?? 0) <= after) {
    return undefined;
  }
  const maintainers = await client.query<{ id: string }>(
    "SELECT id FROM project_maintainers WHERE project_id = $1 ORDER BY rank",
    [projectId],
  );
  return maintainers.rows.map((maintainer) => maintainer.id);
}

/**
 * The jobs of the Projects (./jobs.ts), each run in a transaction that locked the Project's row:
 * `leases` warns and lapses the Leases due, `gates` opens the gates of the dates come, `session`
 * ends the Leases of a Session at its deadline (ADR-0023), `review` re-checks the Tasks in review
 * after someone lost access (#156), `erase` erases a deleted Project at the end of its grace
 * (ADR-0017), and `anonymise` clears the handles of the Agents of deleted accounts (#109).
 */
export function projectJobs(): Readonly<Record<JobKind, JobHandler>> {
  return {
    async leases(client, job, now) {
      const found = await stored(client, job.projectId, false);
      if (found === undefined || found.deleted) {
        return;
      }
      const transaction = { client, project: found.project };
      await lapse(transaction, now);
      await warn(transaction, now);
      await scheduleLeases(transaction);
    },
    async gates(client, job, now) {
      const found = await stored(client, job.projectId, false);
      if (found === undefined || found.deleted) {
        return;
      }
      await openDates({ client, project: found.project }, now);
    },
    async session(client, job, now) {
      const found = await stored(client, job.projectId, false);
      if (found === undefined || found.deleted) {
        return;
      }
      const transaction = { client, project: found.project };
      await sessionDue(transaction, job.subject, now);
      await scheduleLeases(transaction);
    },
    async review(client, job, now) {
      const found = await stored(client, job.projectId, false);
      if (found === undefined || found.deleted) {
        return;
      }
      const { project } = found;
      // Who may write in the Project now, read in this transaction: a loss of access committed
      // before the job was set is seen.
      const writers = await writersIn(client, project.workspaceId, project.id);
      await retell({ client, project }, writers, now);
      // The items of those who no longer reach the Project go to its Maintainers (#241).
      await rehome({ client, project }, now);
    },
    async erase(client, job, now) {
      const found = await stored(client, job.projectId, false);
      if (found?.eraseAt === undefined) {
        // Restored, or erased already.
        return;
      }
      if (found.eraseAt > now) {
        await schedule(client, "erase", job.projectId, "", found.eraseAt);
        return;
      }
      await erase(client, found.project);
    },
    async anonymise(client, job) {
      await anonymise(client, job.projectId);
    },
  };
}

/**
 * Clears, in the Project `projectId`, the handles of the Agents whose Owner deleted their account
 * (#109, ADR-0027): those its Messages recorded, and the Sessions it listed. What they wrote stays, under their
 * identifier, which no longer names anyone. Deleted Projects are anonymised too, so that one
 * restored holds no handle either.
 */
async function anonymise(client: PoolClient, projectId: string): Promise<void> {
  await client.query(
    `UPDATE messages AS m SET author_handle = NULL
     WHERE m.project_id = $1 AND m.author_handle IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM agents AS a WHERE a.id = m.author_id)`,
    [projectId],
  );
  // Their Sessions were deleted with them: the Project lists them no more.
  await client.query(
    `DELETE FROM project_sessions AS s
     WHERE s.project_id = $1 AND s.agent_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM agents AS a WHERE a.id = s.agent_id)`,
    [projectId],
  );
}

/**
 * Sets, due at `at`, the job that anonymises each Project, after the deletion of an
 * account (#109): any of them may hold what its Agents wrote, since an Owner may have left a
 * Workspace before. One statement, as `recheckReviews`; a job already set is only brought forward.
 */
export async function anonymiseProjects(client: PoolClient, at: number): Promise<void> {
  await client.query(
    `INSERT INTO jobs (kind, project_id, subject, due_at)
     SELECT 'anonymise', id, '', $1 FROM projects ORDER BY id COLLATE "C"
     ON CONFLICT (kind, project_id, subject) DO UPDATE SET due_at = CASE
       WHEN jobs.attempts = 0 THEN least(jobs.due_at, excluded.due_at)
       ELSE jobs.due_at END`,
    [new Date(at)],
  );
}

/**
 * Erases the deleted Project for good, in one transaction (ADR-0017): its entry leaves its
 * Workspace's index, its slug and identifier leave the Directory, and its content and its jobs go.
 * Only its identifier stays, in the Inbox items that named it, handled.
 */
export async function erase(client: PoolClient, project: ProjectRecord): Promise<void> {
  await client.query("DELETE FROM projects WHERE id = $1", [project.id]);
  await client.query(
    "DELETE FROM published_identifiers WHERE kind = 'project_slug' AND within = $1 AND id = $2",
    [project.workspaceId, project.id],
  );
  await client.query(
    `DELETE FROM identifiers WHERE id = $1
       AND NOT EXISTS (SELECT 1 FROM published_identifiers WHERE id = $1)`,
    [project.id],
  );
  await client.query("DELETE FROM jobs WHERE project_id = $1", [project.id]);
  await client.query("DELETE FROM project_records WHERE id = $1", [project.id]);
  logProjectEvent({ event: "project_erased", project_id: project.id });
}

/** How many Threads, Messages or Tasks an export reads at once. */
const exportPage = 200;

/**
 * Starts an export of the Project `id` (ADR-0026), unless `limit` exports of it started in the
 * hour before `now`: the start is recorded under the lock of the Project's row, so that exports
 * asked at once are counted one after the other.
 */
async function startExport(
  pool: Pool,
  id: string,
  now: number,
  limit: number,
): Promise<ExportStarted> {
  const retryAt = await writing(pool, id, now, async ({ client }) => {
    await client.query("DELETE FROM project_exports WHERE project_id = $1 AND started_at <= $2", [
      id,
      new Date(now - quotaWindowMs),
    ]);
    const { rows } = await client.query<{ started_at: Date }>(
      "SELECT started_at FROM project_exports WHERE project_id = $1 ORDER BY started_at LIMIT $2",
      [id, limit],
    );
    const [oldest] = rows;
    if (oldest !== undefined && rows.length >= limit) {
      return oldest.started_at.getTime() + quotaWindowMs;
    }
    await client.query("INSERT INTO project_exports (project_id, started_at) VALUES ($1, $2)", [
      id,
      new Date(now),
    ]);
    return undefined;
  });
  return retryAt === undefined ? { parts: exportParts(pool, id) } : { retryAt };
}

/**
 * The parts of the export of the Project `id`, read in pages from one snapshot, in a transaction
 * that reads only and locks nothing. The transaction ends with the last part, or when the reader
 * stops taking them, which gives its connection back to the pool.
 */
async function* exportParts(pool: Pool, id: string): AsyncGenerator<ExportPart> {
  const client = await pool.connect();
  let ended = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SELECT set_config('batzar.project_id', $1, true)", [id]);
    const found = await stored(client, id, false);
    if (found === undefined || found.deleted) {
      throw new ProjectGone(id);
    }
    yield { kind: "project", project: found.project };
    let afterThread: string | undefined;
    for (;;) {
      const threads = await readThreads(client, id, { after: afterThread, limit: exportPage });
      for (const thread of threads.items) {
        yield { kind: "thread", thread };
        let afterMessage: MessageRecord | undefined;
        for (;;) {
          const messages = await readThreadInOrder(client, id, thread.id, {
            after: afterMessage,
            limit: exportPage,
          });
          for (const message of messages.items) {
            yield { kind: "message", message };
          }
          afterMessage = messages.items.at(-1);
          if (!messages.more) {
            break;
          }
        }
      }
      afterThread = threads.items.at(-1)?.id;
      if (!threads.more) {
        break;
      }
    }
    let afterTask: string | undefined;
    for (;;) {
      const tasks = await readTasks(client, id, {
        after: afterTask,
        limit: exportPage,
        filter: {},
      });
      for (const task of tasks.items) {
        yield { kind: "task", task };
      }
      afterTask = tasks.items.at(-1)?.id;
      if (!tasks.more) {
        break;
      }
    }
    for (const entry of await briefHistory(client, id)) {
      yield { kind: "brief_entry", entry };
    }
    await client.query("COMMIT");
    ended = true;
    client.release();
  } finally {
    if (!ended) {
      // A connection whose rollback failed is closed rather than given back to the pool.
      await client.query("ROLLBACK").then(
        () => client.release(),
        (error: unknown) => client.release(error instanceof Error ? error : true),
      );
    }
  }
}

/** The deleted Project as `stored` reads it, with when it was deleted and is erased. */
function deletedOf(found: StoredProject): DeletedProject | undefined {
  return found.deletedAt === undefined || found.eraseAt === undefined
    ? undefined
    : { project: found.project, deletedAt: found.deletedAt, eraseAt: found.eraseAt };
}

/** What refuses a Message in a Task beyond its Thread: the rules of a call for help. */
async function taskGuardOf(
  transaction: ProjectTransaction,
  made: { threadId: string; content: MessageContent; supersedes: string | undefined },
  author: Author,
): Promise<WriteRefusal | undefined> {
  const found = await readThread(transaction.client, transaction.project.id, made.threadId);
  return found === undefined
    ? undefined
    : taskGuard(transaction, found, made.content, made.supersedes, author.sessionId);
}

/**
 * Whether the Session `session` of `agent` is recorded in the Project `project` (a quoted literal)
 * within the last minute of `now`, holds no Lease there that is due for renewal or warned of its
 * lapse, and leaves no Lease of the Project past its time: then a call has nothing to write
 * (#244). The Session's store must know the Project too, as `recordInProject` records it there
 * first. A condition of a statement that runs after `set_config` names the Project.
 */
function recordedWithin(
  project: string,
  session: { readonly id: string; readonly openedAt: number },
  agent: { readonly id: string; readonly handle: string },
  now: number,
): string {
  const sessionId = pg.escapeLiteral(session.id);
  return `EXISTS (
         SELECT 1 FROM session_projects WHERE session_id = ${sessionId} AND project_id = ${project}
       ) AND EXISTS (
         SELECT 1 FROM project_sessions
         WHERE project_id = ${project} AND id = ${sessionId} AND ended_at IS NULL
           AND agent_id = ${pg.escapeLiteral(agent.id)} AND agent_handle = ${pg.escapeLiteral(agent.handle)}
           AND opened_at = ${timestampLiteral(session.openedAt)}
           AND last_activity_at > ${timestampLiteral(now - activityGranularity)}
       ) AND NOT EXISTS (
         -- A warned Lease was renewed 5 minutes or more ago, the floor of a timeout being 10, so
         -- the minute already renews it: the warning only keeps that true if the floor moves.
         SELECT 1 FROM leases
         WHERE project_id = ${project} AND (expires_at <= ${timestampLiteral(now)} OR (session_id = ${sessionId}
           AND (renewed_at <= ${timestampLiteral(now - activityGranularity)} OR warned_for IS NOT NULL)))
       )`;
}

/**
 * The Project `id` as `reach` reads it: one round trip, a simple query that names the Project and
 * reads it in the same implicit transaction, with its index entry, whether `ownerId` is a Member of
 * its Workspace, its Maintainers, and whether the Session's call has anything to record (#248).
 */
async function reach(
  pool: Pool,
  id: string,
  ownerId: string,
  inSession: Parameters<ProjectHandle["reach"]>[1],
  now: number,
): Promise<{ project: ProjectRecord; recorded: boolean } | undefined> {
  const project = pg.escapeLiteral(id);
  const recorded =
    inSession === undefined
      ? "false"
      : recordedWithin(project, inSession.session, inSession.agent, now);
  // A simple query of two statements answers with the result of each.
  const answered: unknown = await pool.query(
    `SELECT set_config('batzar.project_id', ${project}, true);
     SELECT ${projectColumns},
       ARRAY(SELECT m.id FROM project_maintainers m WHERE m.project_id = p.id ORDER BY m.rank)
         AS maintainers,
       ${recorded} AS recorded
     FROM projects i
     JOIN project_records p ON p.id = i.id
     LEFT JOIN workspaces w ON w.id = p.workspace_id
     WHERE i.id = ${project} AND p.deleted_at IS NULL
       AND EXISTS (
         SELECT 1 FROM workspace_members
         WHERE workspace_id = i.workspace_id AND owner_id = ${pg.escapeLiteral(ownerId)}
       )`,
  );
  const [, result] = reachAnswer.parse(answered);
  const [row] = result.rows;
  return row === undefined ? undefined : { project: storedOf(row).project, recorded: row.recorded };
}

/** What `reach` reads: the result of `set_config`, then the Project's row, if it is reached. */
const reachAnswer = z.tuple([
  z.unknown(),
  z.object({ rows: z.array(z.custom<StoredRow & { recorded: boolean }>()) }),
]);

/** A time as a quoted literal of a simple query. */
function timestampLiteral(ms: number): string {
  return `${pg.escapeLiteral(new Date(ms).toISOString())}::timestamptz`;
}

function serverProject(pool: Pool, id: string, writer?: Writing): ProjectHandle {
  // A handle for a writer reads nothing before one of its writes checked who writes (#268).
  let admitted = writer === undefined;
  const gate: Writing | undefined =
    writer === undefined
      ? undefined
      : {
          ...writer,
          admitted: (project) => {
            admitted = true;
            writer.admitted(project);
          },
        };
  const read = <T>(work: (client: PoolClient) => Promise<T>) => {
    if (!admitted) {
      throw new Error(`A read of the Project ${id} came before the check of who writes in it.`);
    }
    return inProject(pool, id, "read", work);
  };
  const write = <T>(now: number, work: (transaction: ProjectTransaction) => Promise<T>) =>
    writing(pool, id, now, work, gate);
  // A read of Tasks first lapses the Leases past their time, as a write would, so that it never
  // shows a Lease held after it lapsed while its job is still to run.
  // The check and the read share one transaction, and a second one runs only after a lapse (#244).
  const readTasksAt = async <T>(now: number, work: (client: PoolClient) => Promise<T>) => {
    const first = await read(async (client) => {
      const { rows } = await client.query(
        "SELECT 1 FROM leases WHERE project_id = $1 AND expires_at <= $2 LIMIT 1",
        [id, new Date(now)],
      );
      return rows.length > 0
        ? { due: true as const }
        : { due: false as const, read: await work(client) };
    });
    if (!first.due) {
      return first.read;
    }
    await write(now, () => Promise.resolve()).catch((error: unknown) => {
      if (!isProjectGone(error)) {
        throw error;
      }
    });
    return read(work);
  };
  return {
    read: () =>
      read(async (client) => {
        const found = await stored(client, id, false);
        return found === undefined || found.deleted ? undefined : found.project;
      }),

    deletion: () =>
      read(async (client) => {
        const found = await stored(client, id, false);
        return found === undefined ? undefined : deletedOf(found);
      }),

    delete: (ownerId, now, eraseAt) =>
      inProject(pool, id, "write", async (client) => {
        const found = await stored(client, id, true);
        if (found === undefined) {
          return "project_not_found";
        }
        if (!found.project.maintainers.includes(ownerId)) {
          return "not_maintainer";
        }
        const before = deletedOf(found);
        if (before !== undefined) {
          return before;
        }
        // Every Lease ends and every Inbox item about the Project is settled, in the same
        // transaction: the Project is hidden at once, and erased by a job at the end of its grace.
        const transaction = { client, project: found.project };
        await endAllLeases(transaction, now);
        await scheduleLeases(transaction);
        await client.query(
          "UPDATE project_records SET deleted_at = $2, erase_at = $3 WHERE id = $1",
          [id, new Date(now), new Date(eraseAt)],
        );
        await settleProject(client, id, now);
        // The items for a Task's holder are settled too: none follows a Lease after a restore.
        await client.query("DELETE FROM holder_items WHERE project_id = $1", [id]);
        await schedule(client, "erase", id, "", eraseAt);
        logProjectEvent({ event: "project_deleted", project_id: id });
        return { project: found.project, deletedAt: now, eraseAt };
      }),

    restore: (ownerId, now) =>
      inProject(pool, id, "write", async (client) => {
        const found = await stored(client, id, true);
        // Past its grace, a Project is being erased, or is about to be, even if its job is late.
        if (found === undefined || (found.eraseAt !== undefined && found.eraseAt <= now)) {
          return "project_not_found";
        }
        if (!found.project.maintainers.includes(ownerId)) {
          return "not_maintainer";
        }
        if (found.deleted) {
          await client.query(
            "UPDATE project_records SET deleted_at = NULL, erase_at = NULL WHERE id = $1",
            [id],
          );
          await schedule(client, "erase", id, "", undefined);
          logProjectEvent({ event: "project_restored", project_id: id });
        }
        return found.project;
      }),

    update: (settings, writer, now, idempotency) =>
      write(now, async (transaction) =>
        keyed<ProjectRecord, "project">(
          transaction,
          writer,
          now,
          idempotency,
          "project",
          async (replay) => {
            const { client, project } = transaction;
            if (replay === undefined) {
              if (!project.maintainers.includes(writer.id)) {
                return { error: { code: "not_maintainer" } };
              }
              if (settings.review !== undefined) {
                // Who may review, read under the lock with the policy it changes (#268).
                const writers = await writersIn(client, project.workspaceId, id);
                const review = changed(project.review, settings.review(project.review));
                const refused = policyRefusal(review, project.maintainers, writers);
                if (refused !== undefined) {
                  return { error: refused };
                }
                await client.query(
                  "UPDATE project_records SET review_policy = $2::jsonb WHERE id = $1",
                  [id, storedPolicy(review)],
                );
                // The reviewers of the Tasks in review learn of it in this same transaction.
                await retell({ client, project: { ...project, review } }, writers, now);
              }
              for (const [name, column] of limitColumns) {
                const value = settings.limits?.[name];
                if (value !== undefined) {
                  await client.query(`UPDATE project_records SET ${column} = $2 WHERE id = $1`, [
                    id,
                    value,
                  ]);
                }
              }
            }
            const updated = await stored(client, id, false);
            return {
              ok: updated?.project ?? project,
              made: { kind: "project", projectId: id },
            };
          },
        ),
      ),

    changeMaintainers: (change, writer, now, idempotency) =>
      write(now, async (transaction) =>
        keyed<ProjectRecord, "project">(
          transaction,
          writer,
          now,
          idempotency,
          "project",
          async (replay) => {
            const { client, project } = transaction;
            if (replay === undefined) {
              // Who may write, read under the lock with the Maintainers it changes (#268).
              const writers = await writersIn(client, project.workspaceId, id);
              const maintainers = changedMaintainers(project.maintainers, change, writer, writers);
              if ("code" in maintainers) {
                return { error: maintainers };
              }
              if (maintainers !== project.maintainers) {
                await setMaintainers(client, id, project.maintainers, maintainers, now);
                // The change takes a position in the Project's order, which a catch-up from a
                // cursor before it reports with the Maintainers as they now stand.
                const position = await nextPosition(client, id);
                await client.query(
                  "UPDATE project_records SET maintainers_position = $2 WHERE id = $1",
                  [id, position],
                );
                // The Tasks in review are told again under the new Maintainers, in this same
                // transaction: a reviewer added is asked, one removed settled, and the Maintainers
                // learn of a result nobody left may review (#156).
                await retell({ client, project: { ...project, maintainers } }, writers, now);
              }
            }
            const updated = await stored(client, id, false);
            return {
              ok: updated?.project ?? project,
              made: { kind: "project", projectId: id },
            };
          },
        ),
      ),

    reach: (ownerId, inSession, now) => reach(pool, id, ownerId, inSession, now),

    recordSession: async (session, agent, now) => {
      await inProject(pool, id, "write", async (client) => {
        const found = await stored(client, id, true);
        if (found === undefined || found.deleted) {
          throw new ProjectGone(id);
        }
        const transaction = { client, project: found.project };
        const changed =
          (await lapse(transaction, now)) + (await listSession(transaction, session, agent, now));
        if (changed > 0) {
          await scheduleLeases(transaction);
        }
      });
    },

    endSession: (sessionId, now) =>
      inProject(pool, id, "write", async (client) => {
        // An erased Project keeps nothing, not even the end of a Session that acted in it.
        const found = await stored(client, id, true);
        if (found === undefined) {
          return;
        }
        // A call recorded after this keeps the end, so that the Session is never listed again.
        await client.query(
          `INSERT INTO project_sessions (project_id, id, ended_at) VALUES ($1, $2, $3)
           ON CONFLICT (project_id, id) DO UPDATE
             SET ended_at = coalesce(project_sessions.ended_at, excluded.ended_at)`,
          [id, sessionId, new Date(now)],
        );
        const transaction = { client, project: found.project };
        // A Lease past its time lapsed before the Session ended: it is told so, as a lapse.
        if (!found.deleted) {
          await lapse(transaction, now);
        }
        await endLeasesOf(transaction, sessionId, now);
        await scheduleLeases(transaction);
      }),

    holderHandled: (key, agentId) =>
      inProject(pool, id, "write", async (client) => {
        if ((await stored(client, id, true)) !== undefined) {
          await holderHandled(client, id, key, agentId);
        }
      }),

    activeSessions: (now, page) =>
      read(async (client) => {
        const { rows } = await client.query<{
          id: string;
          agent_id: string;
          agent_handle: string;
          opened_at: Date;
          last_activity_at: Date;
        }>(
          `SELECT id, agent_id, agent_handle, opened_at, last_activity_at FROM project_sessions
           WHERE project_id = $1 AND ended_at IS NULL
             -- A Session that holds a Lease here stays listed past 30 silent minutes, as a Lease
             -- timeout may be longer (#127); its Session's expiry ends the Lease.
             AND (last_activity_at > $2 OR EXISTS (SELECT 1 FROM leases AS l
               WHERE l.project_id = $1 AND l.session_id = project_sessions.id))
             AND id COLLATE "C" > $3
           ORDER BY id COLLATE "C" LIMIT $4`,
          [id, new Date(now - sessionIdleTimeout), page.after ?? "", page.limit + 1],
        );
        const shown = rows.slice(0, page.limit);
        const leases = await leasesOf(
          client,
          id,
          shown.map((row) => row.id),
        );
        return {
          items: shown.map((row) => ({
            id: row.id,
            agentId: row.agent_id,
            agentHandle: row.agent_handle,
            openedAt: row.opened_at.getTime(),
            lastActivityAt: row.last_activity_at.getTime(),
            leases: leases.get(row.id) ?? [],
          })),
          more: rows.length > page.limit,
        };
      }),

    thread: (threadId) => read((client) => readThread(client, id, threadId)),
    threads: (page) => read((client) => readThreads(client, id, page)),
    messages: (page) => read((client) => readMessagesAfter(client, id, page)),
    threadWithMessages: (threadId, page) =>
      read(async (client) => {
        const thread = await readThread(client, id, threadId);
        return thread === undefined
          ? undefined
          : { thread, page: await readMessagesAfter(client, id, { ...page, threadId }) };
      }),

    openDiscussion: (made, author, now, idempotency) =>
      write(now, (transaction) =>
        keyed<{ thread: ThreadRecord; message: MessageRecord }, "message">(
          transaction,
          author,
          now,
          idempotency,
          "message",
          async (replay) => {
            const { client } = transaction;
            if (replay === undefined) {
              const refused = await openThread(transaction, "discussion", made, author, now);
              if (refused !== undefined) {
                return { error: refused };
              }
            }
            const pointer = replay ?? {
              kind: "message" as const,
              threadId: made.threadId,
              messageId: made.messageId,
            };
            return {
              ok: {
                thread: await mustThread(client, id, pointer.threadId),
                message: await mustMessage(client, id, pointer.messageId),
              },
              made: pointer,
            };
          },
        ),
      ),

    writeMessage: (made, author, now, idempotency) =>
      write(now, (transaction) =>
        keyed<MessageRecord, "message">(
          transaction,
          author,
          now,
          idempotency,
          "message",
          async (replay) => {
            const { client } = transaction;
            if (replay !== undefined) {
              return { ok: await mustMessage(client, id, replay.messageId), made: replay };
            }
            const refused =
              (await check(transaction, made, author)) ??
              (await taskGuardOf(transaction, made, author));
            if (refused !== undefined) {
              return { error: refused };
            }
            const replaced =
              made.supersedes === undefined
                ? undefined
                : await readMessage(client, id, made.supersedes);
            await insertMessage(transaction, made, author, now);
            if (made.content.type === "blocker" || replaced?.type === "blocker") {
              await callForHelpChanged(transaction, made.threadId, now);
            }
            return {
              ok: await mustMessage(client, id, made.messageId),
              made: { kind: "message", threadId: made.threadId, messageId: made.messageId },
            };
          },
        ),
      ),

    leaseLapsedAt: (taskId, sessionId, now) =>
      readTasksAt(now, (client) => leaseLapsedAt(client, id, taskId, sessionId)),
    task: (taskId, now) => readTasksAt(now, (client) => readTask(client, id, taskId)),
    tasks: (page, now) => readTasksAt(now, (client) => readTasks(client, id, page)),
    taskChanges: (page, now) => readTasksAt(now, (client) => readTaskChanges(client, id, page)),

    createTask: (made, dependsOn, actor, now, idempotency) =>
      write(now, (transaction) =>
        createTask(transaction, made, dependsOn, actor, now, idempotency),
      ),
    takeLease: (taskId, actor, now, idempotency) =>
      write(now, (transaction) => takeLease(transaction, taskId, actor, now, idempotency)),
    takeNext: (actor, now, idempotency) =>
      write(now, (transaction) => takeNext(transaction, actor, now, idempotency)),
    updateTask: (taskId, change, actor, now, idempotency) =>
      write(now, (transaction) => updateTask(transaction, taskId, change, actor, now, idempotency)),
    createPlan: (tasks, actor, now, idempotency) =>
      write(now, (transaction) => createPlan(transaction, tasks, actor, now, idempotency)),
    releaseLease: (taskId, handoff, actor, now, idempotency, gates) =>
      write(now, (transaction) =>
        releaseLease(transaction, taskId, handoff, actor, now, idempotency, gates),
      ),
    // Who may write in the Project, which a review decides on, is read under the lock (#268).
    closeTask: (taskId, result, actor, now, idempotency, reviewAgain) =>
      write(now, async (transaction) =>
        closeTask(
          transaction,
          taskId,
          result,
          actor,
          await writersIn(transaction.client, transaction.project.workspaceId, id),
          now,
          idempotency,
          reviewAgain,
        ),
      ),
    reviewTask: (taskId, review, actor, now, idempotency) =>
      write(now, async (transaction) =>
        reviewTask(
          transaction,
          taskId,
          review,
          actor,
          await writersIn(transaction.client, transaction.project.workspaceId, id),
          now,
          idempotency,
        ),
      ),
    cancelTask: (taskId, reason, actor, now, idempotency, replacedBy) =>
      write(now, (transaction) =>
        cancelTask(transaction, taskId, reason, actor, now, idempotency, replacedBy),
      ),
    addDependency: (taskId, target, actor, now, idempotency) =>
      write(now, (transaction) =>
        addDependency(transaction, taskId, target, actor, now, idempotency),
      ),
    removeDependency: (taskId, target, actor, now, idempotency) =>
      write(now, (transaction) =>
        removeDependency(transaction, taskId, target, actor, now, idempotency),
      ),

    replayed: (authorId, idempotency, now) =>
      read((client) => replayed(client, id, authorId, idempotency, now)),

    deleteMessage: (messageId, author, now, idempotency) =>
      write(now, async (transaction) => {
        const before = await readMessage(transaction.client, id, messageId);
        const deleted = await deleteMessage(transaction, messageId, author, now, idempotency);
        // A call for help deleted no longer stands: its Task moves, so that readers learn of it.
        if (
          "ok" in deleted &&
          !deleted.replayed &&
          before?.type === "blocker" &&
          before.deleted === undefined
        ) {
          await callForHelpChanged(transaction, before.threadId, now);
        }
        return deleted;
      }),

    catchUp: (after, agentId, sessionId, limit, now) =>
      readTasksAt(now, async (client) => {
        const counts = await taskCounts(client, id, after, agentId, sessionId);
        return {
          proposalsWaiting: (await isMaintainer(client, id, agentId))
            ? await proposalsWaiting(client, id)
            : undefined,
          brief: await briefEntries(client, id),
          threads: await threadChanges(client, id, after, limit),
          // Read without a cursor, the latest changed first (ADR-0023).
          tasks: await readTaskChanges(client, id, { after, limit, latestFirst: after === 0 }),
          taskCount: counts.changed,
          ready: await readTasks(client, id, { after: undefined, limit, filter: { ready: true } }),
          readyCount: counts.ready,
          held: await heldBy(client, id, agentId, sessionId, limit),
          heldCount: counts.held,
          heldHereCount: counts.heldHere,
          head: await head(client, id),
          maintainers: await maintainersChangedAfter(client, id, after),
        };
      }),

    search: (match, filter, page) => read((client) => search(client, id, match, filter, page)),
    brief: () => read((client) => briefEntries(client, id)),
    proposals: (page) => read((client) => proposals(client, id, page)),

    pinToBrief: (made, pinner, now, idempotency) =>
      write(now, (transaction) => pin(transaction, made, pinner, now, idempotency)),
    replaceBriefEntry: (entryId, made, pinner, now, idempotency) =>
      write(now, (transaction) => replace(transaction, entryId, made, pinner, now, idempotency)),
    unpinFromBrief: (entryId, pinner, now, idempotency) =>
      write(now, (transaction) => unpin(transaction, entryId, pinner, now, idempotency)),

    dismissProposal: (messageId, dismisser, now, idempotency) =>
      write(now, (transaction) => dismiss(transaction, messageId, dismisser, now, idempotency)),

    acknowledge: (messageId, author, now, idempotency) =>
      write(now, (transaction) => acknowledge(transaction, messageId, author, now, idempotency)),

    exportProject: (now, limit) => startExport(pool, id, now, limit),
  };
}
