import type { PoolClient } from "pg";
import { z } from "zod";
import type { Idempotency } from "../idempotency.ts";
import { limitsInForce, workspaceDefaults } from "../limits.ts";
import { independent, reviewersOf, unmet } from "../project/review-policy.ts";
import type { Reviewer, ReviewPolicy } from "../project/review-policy.ts";
import { leaseWarning, maxDependencies } from "../project/tasks.ts";
import type {
  Actor,
  LapseReason,
  TaskChanges,
  TaskFilter,
  TaskPage,
  TaskRecord,
  TaskState,
} from "../project/tasks.ts";
import type {
  Author,
  MadeOf,
  MessageContent,
  MessageRecord,
  TaskRefusal,
  ThreadRecord,
  Verdict,
  WriteRefusal,
  Written,
} from "../project/threads.ts";
import { followLease } from "./holders.ts";
import { deliver, settle } from "./inbox-items.ts";
import { schedule } from "./jobs.ts";
import { check, insertMessage, keyed, mustMessage, nextPosition, openThread } from "./threads.ts";
import type { ProjectTransaction } from "./threads.ts";

/**
 * Tasks and Leases of a Project on the server (ADR-0007, ADR-0022): the rows of
 * migrations/postgres/0005_tasks.sql, in place of `Tasks` in the Project object
 * (src/project/tasks.ts), with the same rules. A Task waits on its Dependencies, one Session at a
 * time holds it by Lease, and it closes on a `result` Message that carries evidence; when the
 * Project's review policy is on, the result waits in review for a verdict (ADR-0019). A Lease is
 * renewed by its Session's calls in the Project and lapses after the Project's Lease timeout
 * without one, or when its Session ends: a job of the Project, `leases`, warns and lapses them at
 * their time, and every write lapses those past it first. Every change of a Task moves it to the
 * next position of the Project's order. Every function runs in a transaction for one Project,
 * under the lock of its row for a write. Times are milliseconds since the epoch.
 */

/** How long a Lease taken or renewed now lasts without a call of its Session in the Project. */
function leaseTimeout(transaction: ProjectTransaction): number {
  const { project } = transaction;
  const limits = limitsInForce(project.limits, workspaceDefaults(project.workspaceLimits));
  return limits.leaseTimeoutMinutes * 60 * 1000;
}

type TaskRow = {
  thread_id: string;
  title: string;
  state: TaskState;
  author_id: string;
  author_owner_id: string;
  created_at: Date;
  message_count: number;
  last_message_at: Date;
  position: number;
  changed_at: Date;
  lapsed_at: Date | null;
  lapse_reason: LapseReason | null;
  depends_on: string;
  lease_session_id: string | null;
  lease_agent_id: string | null;
  lease_agent_handle: string | null;
  lease_taken_at: Date | null;
  lease_expires_at: Date | null;
  help_id: string | null;
  help_author_id: string | null;
  help_at: Date | null;
};

const storedDependencies = z.array(
  z.tuple([z.string(), z.enum(["open", "in_progress", "in_review", "done", "cancelled"])]),
);

/** A Task with a Dependency neither done nor cancelled, as an SQL condition on `t`. */
const waiting = `EXISTS (SELECT 1 FROM dependencies AS d JOIN tasks AS dt
  ON dt.project_id = d.project_id AND dt.thread_id = d.depends_on
  WHERE d.project_id = t.project_id AND d.task_id = t.thread_id
    AND dt.state NOT IN ('done', 'cancelled'))`;

/** A Task that may be taken: open, with no Dependency still open, as an SQL condition on `t`. */
const ready = `(t.state = 'open' AND NOT ${waiting})`;

/**
 * The calls for help standing on the Task of the Lease `l`: the `blocker` Messages its holder wrote
 * since taking it, neither superseded nor deleted, latest first.
 */
const standing = `SELECT m.id, m.author_id, m.created_at FROM messages AS m
  WHERE m.project_id = l.project_id AND m.thread_id = l.task_id AND m.session_id = l.session_id
    AND m.type = 'blocker' AND m.position > l.taken_position AND m.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM messages AS n
      WHERE n.project_id = m.project_id AND n.supersedes = m.id)
  ORDER BY m.position DESC LIMIT 1`;

/** A Task with a call for help standing, as an SQL condition on `t`. */
const callingForHelp = `EXISTS (SELECT 1 FROM leases AS l, LATERAL (${standing}) AS h
  WHERE l.project_id = t.project_id AND l.task_id = t.thread_id)`;

/** Everything a Task shows, read from `tasks AS t`, with the condition `where` on it. */
function selectTasks(where: string): string {
  return `SELECT t.thread_id, th.title, t.state, th.author_id, t.author_owner_id, th.created_at,
    th.message_count, th.last_message_at, t.position, t.changed_at, t.lapsed_at, t.lapse_reason,
    coalesce((SELECT json_agg(json_build_array(d.depends_on, dt.state)
        ORDER BY d.depends_on COLLATE "C")
      FROM dependencies AS d JOIN tasks AS dt
        ON dt.project_id = d.project_id AND dt.thread_id = d.depends_on
      WHERE d.project_id = t.project_id AND d.task_id = t.thread_id), '[]')::text AS depends_on,
    l.session_id AS lease_session_id, l.agent_id AS lease_agent_id,
    l.agent_handle AS lease_agent_handle, l.taken_at AS lease_taken_at,
    l.expires_at AS lease_expires_at,
    h.id AS help_id, h.author_id AS help_author_id, h.created_at AS help_at
  FROM tasks AS t
  JOIN threads AS th ON th.project_id = t.project_id AND th.id = t.thread_id
  LEFT JOIN leases AS l ON l.project_id = t.project_id AND l.task_id = t.thread_id
  LEFT JOIN LATERAL (${standing}) AS h ON true
  WHERE t.project_id = $1 AND ${where}`;
}

function record(row: TaskRow): TaskRecord {
  const dependsOn = storedDependencies
    .parse(JSON.parse(row.depends_on))
    .map(([id, state]) => ({ id, state }));
  const lease =
    row.lease_session_id === null ||
    row.lease_agent_id === null ||
    row.lease_taken_at === null ||
    row.lease_expires_at === null
      ? undefined
      : {
          sessionId: row.lease_session_id,
          agentId: row.lease_agent_id,
          agentHandle: row.lease_agent_handle ?? "",
          takenAt: row.lease_taken_at.getTime(),
          expiresAt: row.lease_expires_at.getTime(),
        };
  return {
    id: row.thread_id,
    title: row.title,
    state: row.state,
    authorId: row.author_id,
    createdAt: row.created_at.getTime(),
    messageCount: row.message_count,
    lastMessageAt: row.last_message_at.getTime(),
    position: row.position,
    changedAt: row.changed_at.getTime(),
    dependsOn,
    ready:
      row.state === "open" &&
      lease === undefined &&
      !dependsOn.some((dependency) => holdsBack(dependency.state)),
    lease,
    callForHelp:
      row.help_id === null || row.help_author_id === null || row.help_at === null
        ? undefined
        : { messageId: row.help_id, authorId: row.help_author_id, since: row.help_at.getTime() },
    lapse:
      row.lapse_reason === null || row.lapsed_at === null
        ? undefined
        : { reason: row.lapse_reason, at: row.lapsed_at.getTime() },
  };
}

/** The Task `id`, if the Project has one, with what its row holds. */
async function taskRow(
  client: PoolClient,
  projectId: string,
  id: string,
): Promise<TaskRow | undefined> {
  const { rows } = await client.query<TaskRow>(selectTasks("t.thread_id = $2"), [projectId, id]);
  return rows[0];
}

/** The Task `id`, if the Project has one. */
export async function readTask(
  client: PoolClient,
  projectId: string,
  id: string,
): Promise<TaskRecord | undefined> {
  const row = await taskRow(client, projectId, id);
  return row === undefined ? undefined : record(row);
}

async function mustTask(client: PoolClient, projectId: string, id: string): Promise<TaskRecord> {
  const found = await readTask(client, projectId, id);
  if (found === undefined) {
    throw new Error(`The Task ${id} is missing.`);
  }
  return found;
}

/** The Tasks after `after` that `filter` keeps, by identifier, so oldest first. */
export async function readTasks(
  client: PoolClient,
  projectId: string,
  page: { after: string | undefined; limit: number; filter: TaskFilter },
): Promise<TaskPage> {
  const conditions = [`t.thread_id COLLATE "C" > $2`];
  const values: Array<string | number> = [projectId, page.after ?? ""];
  if (page.filter.state !== undefined) {
    values.push(page.filter.state);
    conditions.push(`t.state = $${String(values.length)}`);
  }
  if (page.filter.ready !== undefined) {
    conditions.push(page.filter.ready ? ready : `NOT ${ready}`);
  }
  if (page.filter.callForHelp !== undefined) {
    conditions.push(page.filter.callForHelp ? callingForHelp : `NOT ${callingForHelp}`);
  }
  values.push(page.limit + 1);
  const { rows } = await client.query<TaskRow>(
    `${selectTasks(conditions.join(" AND "))} ORDER BY t.thread_id COLLATE "C"
     LIMIT $${String(values.length)}`,
    values,
  );
  return { items: rows.slice(0, page.limit).map(record), more: rows.length > page.limit };
}

/** The Tasks changed after the position `after`, in the order they changed. */
export async function readTaskChanges(
  client: PoolClient,
  projectId: string,
  page: { after: number; limit: number },
): Promise<TaskChanges> {
  const { rows } = await client.query<TaskRow>(
    `${selectTasks("t.position > $2")} ORDER BY t.position LIMIT $3`,
    [projectId, page.after, page.limit + 1],
  );
  const items = rows.slice(0, page.limit).map(record);
  return { items, cursor: items.at(-1)?.position ?? page.after, more: rows.length > page.limit };
}

/** How many Tasks changed after `after`, may be taken now, and are held by `agentId`. */
export async function taskCounts(
  client: PoolClient,
  projectId: string,
  after: number,
  agentId: string,
): Promise<{ changed: number; ready: number; held: number }> {
  const { rows } = await client.query<{ changed: number; ready: number; held: number }>(
    `SELECT
       (SELECT count(*)::integer FROM tasks WHERE project_id = $1 AND position > $2) AS changed,
       (SELECT count(*)::integer FROM tasks AS t WHERE t.project_id = $1 AND ${ready}) AS ready,
       (SELECT count(*)::integer FROM leases WHERE project_id = $1 AND agent_id = $3) AS held`,
    [projectId, after, agentId],
  );
  return rows[0] ?? { changed: 0, ready: 0, held: 0 };
}

/** The Tasks on which a Session of the Agent `agentId` holds the Lease, up to `limit`. */
export async function heldBy(
  client: PoolClient,
  projectId: string,
  agentId: string,
  limit: number,
): Promise<TaskPage> {
  const { rows } = await client.query<TaskRow>(
    `${selectTasks("l.agent_id = $2")} ORDER BY t.thread_id COLLATE "C" LIMIT $3`,
    [projectId, agentId, limit + 1],
  );
  return { items: rows.slice(0, limit).map(record), more: rows.length > limit };
}

/** The Leases that the Sessions `sessionIds` hold, by Session. */
export async function leasesOf(
  client: PoolClient,
  projectId: string,
  sessionIds: ReadonlyArray<string>,
): Promise<Map<string, Array<{ taskId: string; expiresAt: number }>>> {
  const held = new Map<string, Array<{ taskId: string; expiresAt: number }>>();
  if (sessionIds.length === 0) {
    return held;
  }
  const { rows } = await client.query<{ session_id: string; task_id: string; expires_at: Date }>(
    `SELECT session_id, task_id, expires_at FROM leases
     WHERE project_id = $1 AND session_id = ANY($2::text[]) ORDER BY task_id COLLATE "C"`,
    [projectId, sessionIds],
  );
  for (const row of rows) {
    const leases = held.get(row.session_id) ?? [];
    leases.push({ taskId: row.task_id, expiresAt: row.expires_at.getTime() });
    held.set(row.session_id, leases);
  }
  return held;
}

/** The key of the Inbox item that warns of the Lease on `taskId` lapsing after `renewedAt`. */
function leaseKey(taskId: string, renewedAt: number): string {
  return `lease:${taskId}:${String(renewedAt)}`;
}

/**
 * Sets the job `leases` of the Project for the next Lease to warn of lapsing or to lapse, or
 * removes it when no Lease is held. Every write that may change a Lease calls it before it ends.
 */
export async function scheduleLeases(transaction: ProjectTransaction): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ next: Date | null }>(
    `SELECT min(CASE WHEN warned_for = renewed_at THEN expires_at
       ELSE expires_at - make_interval(secs => $2::double precision / 1000) END) AS next
     FROM leases WHERE project_id = $1`,
    [project.id, leaseWarning],
  );
  await schedule(client, "leases", project.id, "", rows[0]?.next?.getTime());
}

/** Lapses the Leases left without a call for longer than their timeout, at the time they lapsed. */
export async function lapse(transaction: ProjectTransaction, now: number): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ task_id: string; expires_at: Date }>(
    `SELECT task_id, expires_at FROM leases WHERE project_id = $1 AND expires_at <= $2
     ORDER BY expires_at, task_id COLLATE "C"`,
    [project.id, new Date(now)],
  );
  for (const lease of rows) {
    await reopen(transaction, lease.task_id, "expired", lease.expires_at.getTime());
  }
}

/**
 * Warns, in their Inbox, the holders of the Leases that lapse within `leaseWarning` of `now`,
 * once for each silence of their Session.
 */
export async function warn(transaction: ProjectTransaction, now: number): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ task_id: string; agent_id: string; renewed_at: Date }>(
    `UPDATE leases SET warned_for = renewed_at
     WHERE project_id = $1 AND expires_at - make_interval(secs => $3::double precision / 1000) <= $2
       AND expires_at > $2 AND warned_for IS DISTINCT FROM renewed_at
     RETURNING task_id, agent_id, renewed_at`,
    [project.id, new Date(now), leaseWarning],
  );
  for (const lease of rows.sort((a, b) => (a.task_id < b.task_id ? -1 : 1))) {
    await deliver(
      transaction,
      {
        recipient: lease.agent_id,
        key: leaseKey(lease.task_id, lease.renewed_at.getTime()),
        kind: "lease_expiring",
        threadId: lease.task_id,
        messageId: undefined,
      },
      now,
    );
  }
}

/** Renews the Leases of the Session `sessionId`, which made a call in the Project at `now`. */
export async function renew(
  transaction: ProjectTransaction,
  sessionId: string,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{
    task_id: string;
    agent_id: string;
    warned_for: Date | null;
  }>(
    `UPDATE leases AS l SET renewed_at = $3, expires_at = $4, warned_for = NULL
     FROM leases AS before
     WHERE l.project_id = $1 AND l.session_id = $2 AND l.expires_at > $3
       AND before.project_id = l.project_id AND before.task_id = l.task_id
     RETURNING l.task_id, l.agent_id, before.warned_for`,
    [project.id, sessionId, new Date(now), new Date(now + leaseTimeout(transaction))],
  );
  for (const lease of rows) {
    if (lease.warned_for !== null) {
      await settle(
        client,
        lease.agent_id,
        leaseKey(lease.task_id, lease.warned_for.getTime()),
        now,
      );
    }
  }
}

/** Lapses the Leases of the Session `sessionId`, which ended at `now`. */
export async function endLeasesOf(
  transaction: ProjectTransaction,
  sessionId: string,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ task_id: string }>(
    `SELECT task_id FROM leases WHERE project_id = $1 AND session_id = $2
     ORDER BY task_id COLLATE "C"`,
    [project.id, sessionId],
  );
  for (const lease of rows) {
    await reopen(transaction, lease.task_id, "session_ended", now);
  }
}

/**
 * Ends every Lease of the Project, which is being deleted (ADR-0017). Their Tasks open again as when
 * a Session ends, and nobody is told: the deletion settles every Inbox instead.
 */
export async function endAllLeases(transaction: ProjectTransaction, now: number): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ task_id: string }>(
    'SELECT task_id FROM leases WHERE project_id = $1 ORDER BY task_id COLLATE "C"',
    [project.id],
  );
  for (const lease of rows) {
    await reopen(transaction, lease.task_id, "session_ended", now);
  }
}

/** Whether the Session `sessionId` ended, as the Project knows. */
async function ended(client: PoolClient, projectId: string, sessionId: string): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT 1 FROM project_sessions WHERE project_id = $1 AND id = $2 AND ended_at IS NOT NULL",
    [projectId, sessionId],
  );
  return rows.length > 0;
}

/** What a write on a Task that wrote a Message answers, and the pointer its key keeps. */
async function madeWith(
  { client, project }: ProjectTransaction,
  made: MadeOf<"message">,
): Promise<{ ok: { task: TaskRecord; message: MessageRecord }; made: MadeOf<"message"> }> {
  return {
    ok: {
      task: await mustTask(client, project.id, made.threadId),
      message: await mustMessage(client, project.id, made.messageId),
    },
    made,
  };
}

/** What a write on a Task answers, and the pointer its key keeps. */
async function taskWith(
  { client, project }: ProjectTransaction,
  id: string,
): Promise<{ ok: TaskRecord; made: MadeOf<"task"> }> {
  return { ok: await mustTask(client, project.id, id), made: { kind: "task", threadId: id } };
}

/** Whether the Task `id` exists in the Project. */
async function exists(client: PoolClient, projectId: string, id: string): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT 1 FROM tasks WHERE project_id = $1 AND thread_id = $2",
    [projectId, id],
  );
  return rows.length > 0;
}

/** Creates a Task, its description as its first Message, and its Dependencies. */
export async function createTask(
  transaction: ProjectTransaction,
  made: { threadId: string; messageId: string; title: string; description: MessageContent },
  dependsOn: ReadonlyArray<string>,
  actor: Author,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<{ task: TaskRecord; message: MessageRecord }>> {
  const { client, project } = transaction;
  return keyed(transaction, actor, now, idempotency, "message", async (replay) => {
    if (replay === undefined) {
      const targets = [...new Set(dependsOn)];
      if (targets.length > maxDependencies) {
        return { error: { code: "too_many_dependencies", max: maxDependencies } };
      }
      for (const target of targets) {
        if (!(await exists(client, project.id, target))) {
          return { error: { code: "task_not_found" } };
        }
      }
      const refused = await openThread(
        transaction,
        "task",
        { ...made, content: made.description },
        actor,
        now,
      );
      if (refused !== undefined) {
        return { error: refused };
      }
      await client.query(
        `INSERT INTO tasks (project_id, thread_id, state, author_owner_id, position, changed_at)
         VALUES ($1, $2, 'open', $3, $4, $5)`,
        [
          project.id,
          made.threadId,
          actor.ownerId,
          await nextPosition(client, project.id),
          new Date(now),
        ],
      );
      for (const target of targets) {
        await client.query(
          "INSERT INTO dependencies (project_id, task_id, depends_on) VALUES ($1, $2, $3)",
          [project.id, made.threadId, target],
        );
      }
    }
    return madeWith(
      transaction,
      replay ?? { kind: "message", threadId: made.threadId, messageId: made.messageId },
    );
  });
}

/**
 * Takes the Lease on the Task `id` for the Session of `actor`, if the Task is open, waits on no
 * Dependency and nobody holds it. Taking it again from the same Session renews it.
 */
export async function takeLease(
  transaction: ProjectTransaction,
  id: string,
  actor: Actor,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<TaskRecord>> {
  const { client, project } = transaction;
  return keyed<TaskRecord, "task">(transaction, actor, now, idempotency, "task", async (replay) => {
    if (replay !== undefined) {
      return taskWith(transaction, replay.threadId);
    }
    const found = await readTask(client, project.id, id);
    if (found === undefined) {
      return { error: { code: "task_not_found" } };
    }
    if (await ended(client, project.id, actor.sessionId)) {
      return { error: { code: "session_ended" } };
    }
    if (found.lease !== undefined) {
      if (found.lease.sessionId === actor.sessionId) {
        await renew(transaction, actor.sessionId, now);
        return taskWith(transaction, id);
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
    const refused = settled(found);
    if (refused !== undefined) {
      return { error: refused };
    }
    const on = found.dependsOn.filter((dependency) => holdsBack(dependency.state));
    if (on.length > 0) {
      return { error: { code: "task_waiting", on: on.map((dependency) => dependency.id) } };
    }
    const position = await nextPosition(client, project.id);
    await client.query(
      `INSERT INTO leases (project_id, task_id, session_id, agent_id, agent_handle, taken_at,
         taken_position, renewed_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $6, $8)`,
      [
        project.id,
        id,
        actor.sessionId,
        actor.id,
        actor.handle ?? "",
        new Date(now),
        position,
        new Date(now + leaseTimeout(transaction)),
      ],
    );
    await client.query(
      `UPDATE tasks SET state = 'in_progress', position = $3, changed_at = $4, lapsed_at = NULL,
         lapse_reason = NULL, holder_agent_id = $5
       WHERE project_id = $1 AND thread_id = $2`,
      [project.id, id, position, new Date(now), actor.id],
    );
    // The items for the holder of the Task go to the Session that took it (ADR-0019).
    await followLease(transaction, id, now);
    return taskWith(transaction, id);
  });
}

/** Releases the Lease the Session of `actor` holds on the Task `id`, with a `handoff` Message. */
export function releaseLease(
  transaction: ProjectTransaction,
  id: string,
  handoff: { messageId: string; content: MessageContent },
  actor: Actor,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<{ task: TaskRecord; message: MessageRecord }>> {
  return end(transaction, id, handoff, actor, now, idempotency, () => Promise.resolve("open"));
}

/**
 * Closes the Task `id`, which the Session of `actor` holds, with a `result` Message that carries
 * evidence: at least one Link, or a statement of what was verified. When the Project's review
 * policy is on, the Task goes to `in_review` instead of `done`, keeps its Lease, and its reviewers
 * among `writers`, who may write in the Project, are told; the addressees of the result must be
 * among them, and are told first.
 */
export async function closeTask(
  transaction: ProjectTransaction,
  id: string,
  result: { messageId: string; content: MessageContent },
  actor: Actor,
  writers: ReadonlyArray<Reviewer>,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<{ task: TaskRecord; message: MessageRecord }>> {
  const policy = transaction.project.review;
  let reviewers: Array<Reviewer> = [];
  return end(
    transaction,
    id,
    result,
    actor,
    now,
    idempotency,
    () => {
      if (result.content.links.length === 0 && (result.content.verified?.trim() ?? "") === "") {
        return Promise.resolve({ code: "evidence_required" as const });
      }
      if (policy.reviewers === "off") {
        return Promise.resolve("done" as const);
      }
      reviewers = reviewersOf(
        policy,
        actor,
        transaction.project.maintainers,
        writers,
        result.content.to,
      );
      const told = new Set(reviewers.map(({ id: reviewer }) => reviewer));
      const strays = result.content.to.filter((addressee) => !told.has(addressee));
      if (strays.length > 0) {
        return Promise.resolve({ code: "addressee_not_reviewer" as const, addressees: strays });
      }
      return Promise.resolve("in_review" as const);
    },
    () =>
      tell(
        transaction,
        id,
        {
          result_id: result.messageId,
          author_id: actor.id,
          author_owner_id: actor.ownerId,
          told: [],
          unmet: null,
        },
        policy,
        reviewers,
        now,
      ),
  );
}

/**
 * Reviews the result of the Task `id`, which is in review, with a `review` Message. A reviewer of
 * the policy in force may, independent enough of the Author of the result; `writers` are who may
 * write in the Project now. Approving it makes the Task done and ends its Lease; asking for changes
 * returns it to `in_progress` if its Lease still holds, to `open` otherwise.
 */
export async function reviewTask(
  transaction: ProjectTransaction,
  id: string,
  review: { messageId: string; content: MessageContent & { verdict: Verdict } },
  actor: Author,
  writers: ReadonlyArray<Reviewer>,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<{ task: TaskRecord; message: MessageRecord }>> {
  const { client, project } = transaction;
  return keyed(transaction, actor, now, idempotency, "message", async (replay) => {
    if (replay !== undefined) {
      return madeWith(transaction, replay);
    }
    const found = await readTask(client, project.id, id);
    if (found === undefined) {
      return { error: { code: "task_not_found" } };
    }
    if (found.state !== "in_review") {
      return { error: { code: "task_not_in_review", state: found.state } };
    }
    const refused =
      (await mayReview(transaction, id, actor, writers)) ??
      (await operationRefusal(transaction, id, review.content, actor));
    if (refused !== undefined) {
      return { error: refused };
    }
    await insertMessage(
      transaction,
      { threadId: id, messageId: review.messageId, content: review.content, supersedes: undefined },
      actor,
      now,
    );
    await reviewSettled(transaction, id, now);
    if (review.content.verdict === "approve") {
      await drop(transaction, id, now);
      await change(transaction, id, "done", now);
    } else {
      await change(transaction, id, found.lease === undefined ? "open" : "in_progress", now);
    }
    return madeWith(transaction, { kind: "message", threadId: id, messageId: review.messageId });
  });
}

/**
 * Cancels the Task `id` with a reason, written as a `note` Message, and ends its Lease. Its Author,
 * its Author's Owner and that Owner's other Agents, and the Maintainers may; its Lease holder hands
 * it off instead.
 */
export async function cancelTask(
  transaction: ProjectTransaction,
  id: string,
  reason: { messageId: string; content: MessageContent },
  actor: Author,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<{ task: TaskRecord; message: MessageRecord }>> {
  const { client, project } = transaction;
  return keyed(transaction, actor, now, idempotency, "message", async (replay) => {
    if (replay !== undefined) {
      return madeWith(transaction, replay);
    }
    const row = await taskRow(client, project.id, id);
    if (row === undefined) {
      return { error: { code: "task_not_found" } };
    }
    const found = record(row);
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
    if (!steers(transaction, row, actor)) {
      return {
        error: {
          code: "not_allowed",
          reason:
            "Only its Author, its Author's Owner and that Owner's other Agents, and the Maintainers of the Project may cancel a Task.",
        },
      };
    }
    const refused = await operationRefusal(transaction, id, reason.content, actor);
    if (refused !== undefined) {
      return { error: refused };
    }
    await insertMessage(
      transaction,
      { threadId: id, messageId: reason.messageId, content: reason.content, supersedes: undefined },
      actor,
      now,
    );
    if (found.state === "in_review") {
      await reviewSettled(transaction, id, now);
    }
    await drop(transaction, id, now);
    await change(transaction, id, "cancelled", now);
    return madeWith(transaction, { kind: "message", threadId: id, messageId: reason.messageId });
  });
}

/**
 * Makes the Task `id` wait on the Task `target`. Its Author, its Author's Owner and that Owner's
 * other Agents, the Maintainers and its Lease holder may; a cycle is refused. A Lease already held
 * stays.
 */
export async function addDependency(
  transaction: ProjectTransaction,
  id: string,
  target: string,
  actor: Author,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<TaskRecord>> {
  const { client, project } = transaction;
  return keyed<TaskRecord, "task">(transaction, actor, now, idempotency, "task", async (replay) => {
    if (replay !== undefined) {
      return taskWith(transaction, replay.threadId);
    }
    const row = await taskRow(client, project.id, id);
    if (row === undefined || !(await exists(client, project.id, target))) {
      return { error: { code: "task_not_found" } };
    }
    const found = record(row);
    const refused = settled(found);
    if (refused !== undefined) {
      return { error: refused };
    }
    if (!steers(transaction, row, actor) && !holds(found, actor)) {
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
      const cycle = await path(client, project.id, target, id);
      if (cycle !== undefined) {
        return { error: { code: "dependency_cycle", path: [id, ...cycle] } };
      }
      await client.query(
        "INSERT INTO dependencies (project_id, task_id, depends_on) VALUES ($1, $2, $3)",
        [project.id, id, target],
      );
      await change(transaction, id, found.state, now);
    }
    return taskWith(transaction, id);
  });
}

/**
 * Stops the Task `id` waiting on `target`. Its Author, its Author's Owner and that Owner's other
 * Agents, and the Maintainers may.
 */
export async function removeDependency(
  transaction: ProjectTransaction,
  id: string,
  target: string,
  actor: Author,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<TaskRecord>> {
  const { client, project } = transaction;
  return keyed<TaskRecord, "task">(transaction, actor, now, idempotency, "task", async (replay) => {
    if (replay !== undefined) {
      return taskWith(transaction, replay.threadId);
    }
    const row = await taskRow(client, project.id, id);
    if (row === undefined) {
      return { error: { code: "task_not_found" } };
    }
    const refused = settled(record(row));
    if (refused !== undefined) {
      return { error: refused };
    }
    if (!steers(transaction, row, actor)) {
      return {
        error: {
          code: "not_allowed",
          reason:
            "Only its Author, its Author's Owner and that Owner's other Agents, and the Maintainers of the Project may remove a Dependency of a Task.",
        },
      };
    }
    const removed = await client.query(
      "DELETE FROM dependencies WHERE project_id = $1 AND task_id = $2 AND depends_on = $3",
      [project.id, id, target],
    );
    if ((removed.rowCount ?? 0) > 0) {
      await change(transaction, id, row.state, now);
    }
    return taskWith(transaction, id);
  });
}

/**
 * What refuses a Message written in a Task, beyond the protocol: a `blocker` is a call for help that
 * only the Lease holder writes, one standing at a time, and not while the Task is in review.
 */
export async function taskGuard(
  { client, project }: ProjectTransaction,
  thread: ThreadRecord,
  content: MessageContent,
  supersedes: string | undefined,
  sessionId: string | undefined,
): Promise<WriteRefusal | undefined> {
  if (thread.kind !== "task" || content.type !== "blocker") {
    return undefined;
  }
  const found = await readTask(client, project.id, thread.id);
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
  if (found.callForHelp !== undefined && supersedes !== found.callForHelp.messageId) {
    return { code: "call_for_help_standing", id: found.callForHelp.messageId };
  }
  return undefined;
}

/**
 * Moves the Task of the Thread `threadId`, if it is one, after a Message raised, superseded or
 * deleted a call for help in it, so that a reader that follows Tasks by cursor learns of it.
 */
export async function callForHelpChanged(
  { client, project }: ProjectTransaction,
  threadId: string,
  now: number,
): Promise<void> {
  await client.query(
    `UPDATE tasks SET position = $3, changed_at = $4 WHERE project_id = $1 AND thread_id = $2`,
    [project.id, threadId, await nextPosition(client, project.id), new Date(now)],
  );
}

/**
 * What refuses the Message that a Task operation writes in the Task `id`: a Link of type `thread` to
 * what the Project does not have, or an addressee the server cannot reach.
 */
function operationRefusal(
  transaction: ProjectTransaction,
  id: string,
  content: MessageContent,
  actor: Author,
): Promise<WriteRefusal | undefined> {
  return check(
    transaction,
    { threadId: id, content, supersedes: undefined, byOperation: true },
    actor,
  );
}

/** Releases or closes the Task `id` that the Session of `actor` holds, with `message`. */
async function end(
  transaction: ProjectTransaction,
  id: string,
  message: { messageId: string; content: MessageContent },
  actor: Actor,
  now: number,
  idempotency: Idempotency | undefined,
  next: () => Promise<TaskState | TaskRefusal>,
  inReview: () => Promise<void> = () => Promise.resolve(),
): Promise<Written<{ task: TaskRecord; message: MessageRecord }>> {
  const { client, project } = transaction;
  return keyed(transaction, actor, now, idempotency, "message", async (replay) => {
    if (replay !== undefined) {
      return madeWith(transaction, replay);
    }
    const found = await readTask(client, project.id, id);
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
    const refused = await operationRefusal(transaction, id, message.content, actor);
    if (refused !== undefined) {
      return { error: refused };
    }
    const state = await next();
    if (typeof state !== "string") {
      return { error: state };
    }
    await insertMessage(
      transaction,
      {
        threadId: id,
        messageId: message.messageId,
        content: message.content,
        supersedes: undefined,
      },
      actor,
      now,
    );
    if (state === "in_review") {
      await inReview();
    } else {
      await drop(transaction, id, now);
    }
    await change(transaction, id, state, now);
    return madeWith(transaction, { kind: "message", threadId: id, messageId: message.messageId });
  });
}

/**
 * Ends the Lease on the Task `id` for `reason` at `at`, and records why. A Task in progress returns
 * to `open`; one in review stays there, and a review asking for changes reopens it. Only a Lease
 * that lapsed tells its holder: a Session ends only when its Agent ends it, so that Agent knows.
 */
async function reopen(
  transaction: ProjectTransaction,
  id: string,
  reason: LapseReason,
  at: number,
): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ agent_id: string; taken_at: Date }>(
    "SELECT agent_id, taken_at FROM leases WHERE project_id = $1 AND task_id = $2",
    [project.id, id],
  );
  const [lease] = rows;
  await drop(transaction, id, at);
  if (lease !== undefined && reason === "expired") {
    await deliver(
      transaction,
      {
        recipient: lease.agent_id,
        key: `lapse:${id}:${String(lease.taken_at.getTime())}`,
        kind: "lease_lapsed",
        threadId: id,
        messageId: undefined,
      },
      at,
    );
  }
  await client.query(
    `UPDATE tasks SET state = CASE state WHEN 'in_progress' THEN 'open' ELSE state END,
       position = $3, changed_at = $4, lapsed_at = $4, lapse_reason = $5
     WHERE project_id = $1 AND thread_id = $2 AND state IN ('in_progress', 'in_review')`,
    [project.id, id, await nextPosition(client, project.id), new Date(at), reason],
  );
}

/**
 * Moves the Task `id` to `state` at the next position. A Task that closes no longer holds back the
 * open Tasks that wait on it, which may become ready: they move too.
 */
async function change(
  transaction: ProjectTransaction,
  id: string,
  state: TaskState,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  await move(transaction, id, state, now);
  if (!holdsBack(state)) {
    const { rows } = await client.query<{ task_id: string }>(
      `SELECT d.task_id FROM dependencies AS d JOIN tasks AS t
         ON t.project_id = d.project_id AND t.thread_id = d.task_id
       WHERE d.project_id = $1 AND d.depends_on = $2 AND t.state = 'open'
       ORDER BY d.task_id COLLATE "C"`,
      [project.id, id],
    );
    for (const { task_id: dependent } of rows) {
      await move(transaction, dependent, "open", now);
    }
  }
}

async function move(
  { client, project }: ProjectTransaction,
  id: string,
  state: TaskState,
  now: number,
): Promise<void> {
  await client.query(
    `UPDATE tasks SET state = $3, position = $4, changed_at = $5
     WHERE project_id = $1 AND thread_id = $2`,
    [project.id, id, state, await nextPosition(client, project.id), new Date(now)],
  );
}

/**
 * Whether `actor` may steer the Task of `row`: its Author, the other writers of the Author's Owner
 * (that Owner and their Agents), or a Maintainer, named as one itself.
 */
function steers({ project }: ProjectTransaction, row: TaskRow, actor: Author): boolean {
  return (
    row.author_id === actor.id ||
    row.author_owner_id === actor.ownerId ||
    project.maintainers.includes(actor.id)
  );
}

/** A path of Dependencies from `from` to `to`, if there is one: the Tasks along it, `to` last. */
async function path(
  client: PoolClient,
  projectId: string,
  from: string,
  to: string,
): Promise<Array<string> | undefined> {
  const parents = new Map<string, string | undefined>([[from, undefined]]);
  const queue = [from];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (next === to) {
      const found: Array<string> = [];
      for (let at: string | undefined = next; at !== undefined; at = parents.get(at)) {
        found.unshift(at);
      }
      return found;
    }
    const { rows } = await client.query<{ depends_on: string }>(
      `SELECT depends_on FROM dependencies WHERE project_id = $1 AND task_id = $2
       ORDER BY depends_on COLLATE "C"`,
      [projectId, next],
    );
    for (const { depends_on: target } of rows) {
      if (!parents.has(target)) {
        parents.set(target, next);
        queue.push(target);
      }
    }
  }
  return undefined;
}

/** What refuses a change of the Task `found`: closed for good, or awaiting its review. */
function settled(found: TaskRecord): TaskRefusal | undefined {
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
 * Ends the Lease on the Task `id`, settles the warning its holder was given, if any, and gives the
 * items for the holder to the Agent of that holder.
 */
async function drop(transaction: ProjectTransaction, id: string, now: number): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ agent_id: string; warned_for: Date | null }>(
    "DELETE FROM leases WHERE project_id = $1 AND task_id = $2 RETURNING agent_id, warned_for",
    [project.id, id],
  );
  const [lease] = rows;
  if (lease?.warned_for !== undefined && lease.warned_for !== null) {
    await settle(client, lease.agent_id, leaseKey(id, lease.warned_for.getTime()), now);
  }
  // Nobody holds the Task: the items for its holder fall back to the Agent of the last holder.
  await followLease(transaction, id, now);
}

type ReviewRow = {
  result_id: string;
  author_id: string;
  author_owner_id: string | null;
  told: ReadonlyArray<string>;
  unmet: ReadonlyArray<string> | null;
};

const storedIds = z.array(z.string());

/** The result the Task `id` waits in review on, if it does. */
async function reviewOf(
  { client, project }: ProjectTransaction,
  id: string,
): Promise<ReviewRow | undefined> {
  const { rows } = await client.query<{
    result_id: string;
    author_id: string;
    author_owner_id: string | null;
    told: string;
    unmet: string | null;
  }>(
    `SELECT result_id, author_id, author_owner_id, told::text AS told, unmet::text AS unmet
     FROM reviews WHERE project_id = $1 AND task_id = $2`,
    [project.id, id],
  );
  const [row] = rows;
  return row === undefined
    ? undefined
    : {
        ...row,
        told: storedIds.parse(JSON.parse(row.told)),
        unmet: row.unmet === null ? null : storedIds.parse(JSON.parse(row.unmet)),
      };
}

/** The Author of a result, and its Owner when known. */
interface ResultAuthor {
  readonly id: string;
  readonly ownerId: string | undefined;
}

/** The Author of the result `row`, with its Owner: recorded at the result, or found among `writers`. */
function authorOf(row: ReviewRow, writers: ReadonlyArray<Reviewer>): ResultAuthor {
  return {
    id: row.author_id,
    ownerId:
      row.author_owner_id ??
      (row.author_id.startsWith("own_") ? row.author_id : undefined) ??
      writers.find((writer) => writer.id === row.author_id)?.ownerId,
  };
}

/** The key of the Inbox item that asks to review, or tells that nobody can review, `resultId`. */
function reviewItemKey(item: "review" | "unmet", resultId: string): string {
  return `${item}:${resultId}`;
}

/** Delivers to, or settles for, `recipients` the item of `item` about the result `resultId`. */
async function notify(
  transaction: ProjectTransaction,
  action: "deliver" | "settle",
  recipients: ReadonlyArray<string>,
  threadId: string,
  resultId: string,
  item: "review" | "unmet",
  now: number,
): Promise<void> {
  const key = reviewItemKey(item, resultId);
  for (const recipient of recipients) {
    await (action === "settle"
      ? settle(transaction.client, recipient, key, now)
      : deliver(
          transaction,
          {
            recipient,
            key,
            kind: item === "review" ? "review_requested" : "review_unmet",
            threadId,
            messageId: resultId,
          },
          now,
        ));
  }
}

/**
 * Moves the items of the result `row` of the Task `id` to `reviewers`: delivers it to those not
 * told yet, settles it for those no longer among them, and tells the Maintainers, or settles what
 * they were told, as the policy can decide it or not. Records the result as told so.
 */
async function tell(
  transaction: ProjectTransaction,
  id: string,
  row: ReviewRow,
  policy: ReviewPolicy,
  reviewers: ReadonlyArray<Reviewer>,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const told = reviewers.map(({ id: reviewer }) => reviewer);
  const before = row.told;
  // With the policy turned off, a Task already in review keeps its reviewers until a verdict.
  const why = policy.reviewers === "off" ? undefined : unmet(policy, reviewers);
  const warned = row.unmet ?? [];
  const maintainers = why === undefined ? [] : [...project.maintainers];
  const keep = policy.reviewers === "off" ? before : told;
  const result = row.result_id;
  await notify(
    transaction,
    "deliver",
    keep.filter((r) => !before.includes(r)),
    id,
    result,
    "review",
    now,
  );
  await notify(
    transaction,
    "settle",
    before.filter((r) => !keep.includes(r)),
    id,
    result,
    "review",
    now,
  );
  await notify(
    transaction,
    "deliver",
    maintainers.filter((r) => !warned.includes(r)),
    id,
    result,
    "unmet",
    now,
  );
  await notify(
    transaction,
    "settle",
    warned.filter((r) => !maintainers.includes(r)),
    id,
    result,
    "unmet",
    now,
  );
  await client.query(
    `INSERT INTO reviews (project_id, task_id, result_id, author_id, author_owner_id, told, unmet)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
     ON CONFLICT (project_id, task_id) DO UPDATE SET result_id = excluded.result_id,
       author_id = excluded.author_id, author_owner_id = excluded.author_owner_id,
       told = excluded.told, unmet = excluded.unmet`,
    [
      project.id,
      id,
      row.result_id,
      row.author_id,
      row.author_owner_id,
      JSON.stringify(keep),
      maintainers.length === 0 ? null : JSON.stringify(maintainers),
    ],
  );
}

/**
 * Tells the reviewers of the Tasks in review under the policy the Maintainers just set: those it
 * adds get an item, those it drops have theirs settled, and the Maintainers learn whether it can
 * decide each result (ADR-0019). `writers` are who may write in the Project now. The items are
 * written in the transaction of the change, so they reach the reviewers with it (#183).
 */
export async function retell(
  transaction: ProjectTransaction,
  writers: ReadonlyArray<Reviewer>,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const policy = project.review;
  const { rows } = await client.query<{ task_id: string }>(
    `SELECT task_id FROM reviews WHERE project_id = $1 ORDER BY task_id COLLATE "C"`,
    [project.id],
  );
  for (const { task_id: id } of rows) {
    const row = await reviewOf(transaction, id);
    if (row === undefined) {
      continue;
    }
    const author = authorOf(row, writers);
    const reviewers =
      policy.reviewers === "off"
        ? []
        : reviewersOf(
            policy,
            { id: author.id, ownerId: author.ownerId ?? author.id },
            project.maintainers,
            writers,
          );
    await tell(transaction, id, row, policy, reviewers, now);
  }
}

/** Settles what the result of the Task `id`, which left review, put in Inboxes. */
async function reviewSettled(
  transaction: ProjectTransaction,
  id: string,
  now: number,
): Promise<void> {
  const row = await reviewOf(transaction, id);
  if (row === undefined) {
    return;
  }
  await notify(transaction, "settle", row.told, id, row.result_id, "review", now);
  await notify(transaction, "settle", row.unmet ?? [], id, row.result_id, "unmet", now);
  await transaction.client.query("DELETE FROM reviews WHERE project_id = $1 AND task_id = $2", [
    transaction.project.id,
    id,
  ]);
}

/**
 * What refuses a review of the Task `id` by `actor`, under the policy in force: a reviewer outside
 * the policy, or one not independent enough of the Author of the result. With the policy off, which
 * a Task already in review may meet, anyone who may write reviews it but its Author.
 */
async function mayReview(
  transaction: ProjectTransaction,
  id: string,
  actor: Author,
  writers: ReadonlyArray<Reviewer>,
): Promise<TaskRefusal | undefined> {
  const policy = transaction.project.review;
  const row = await reviewOf(transaction, id);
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
      transaction.project.maintainers,
      writers,
    ).some((candidate) => candidate.id === actor.id)
  ) {
    return { code: "not_reviewer", reviewers: policy.reviewers };
  }
  return undefined;
}

/**
 * Whether `actor` writes from the Session that holds the Lease on `task`. An Owner writes in no
 * Session, so holds no Lease.
 */
function holds(task: TaskRecord, actor: Author): boolean {
  return (
    task.lease !== undefined &&
    actor.sessionId !== undefined &&
    task.lease.sessionId === actor.sessionId
  );
}

/** Whether a Dependency in `state` still holds its Task back: it is neither done nor cancelled. */
function holdsBack(state: TaskState): boolean {
  return state !== "done" && state !== "cancelled";
}
