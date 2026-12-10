import type { PoolClient } from "pg";
import { z } from "zod";
import type { Idempotency } from "../idempotency.ts";
import { limitsInForce, workspaceDefaults } from "../limits.ts";
import { sessionIdleTimeout } from "../sessions/policy.ts";
import { independent, reviewersOf, unmet } from "../project/review-policy.ts";
import type { Reviewer, ReviewPolicy } from "../project/review-policy.ts";
import { excerptLength, leaseWarning, maxDependencies, priorities } from "../project/tasks.ts";
import { ProjectGone } from "../project/store.ts";
import type { PlannedTask, TakenTask } from "../project/store.ts";
import type {
  Actor,
  Excerpt,
  Gates,
  LapseReason,
  TaskChange,
  Priority,
  TaskChanges,
  TaskFilter,
  TaskPage,
  TaskRecord,
  TaskState,
  Waiting,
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
import {
  clearGates,
  dependencyOpen,
  gateRefusal,
  gated,
  liftGates,
  park,
  readySettled,
  setGates,
  unblocked,
} from "./gates.ts";
import { followLease } from "./holders.ts";
import { awaited, deliver, meantForKey, settle } from "./inbox-items.ts";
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
  priority: number;
  replaced_by: string | null;
  progress_id: string | null;
  progress_author_id: string | null;
  progress_at: Date | null;
  progress_body: string | null;
  progress_truncated: boolean | null;
  handoff_id: string | null;
  handoff_author_id: string | null;
  handoff_at: Date | null;
  handoff_body: string | null;
  handoff_truncated: boolean | null;
  not_before: Date | null;
  questions: string;
  approved_by_review: string | null;
  approved_by: string | null;
  approved_at: Date | null;
};

/** A priority as the column `priority` keeps it: 0 the most urgent, 3 the least. */
function storedPriority(priority: Priority): number {
  return priorities.indexOf(priority);
}

/** The latest Message of `type` in the Task `t` that stands, with the start of its body. */
function latest(type: "progress" | "handoff"): string {
  return `SELECT m.id, m.author_id, m.created_at, left(coalesce(m.body, ''), ${String(excerptLength)}) AS body,
      length(coalesce(m.body, '')) > ${String(excerptLength)} AS truncated
    FROM messages AS m
    WHERE m.project_id = t.project_id AND m.thread_id = t.thread_id AND m.type = '${type}'
      AND m.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM messages AS n
        WHERE n.project_id = m.project_id AND n.supersedes = m.id)
    ORDER BY m.position DESC LIMIT 1`;
}

/** The latest Message of a type, read from the columns `latest()` gives, if the Task has one. */
function excerptOf(
  id: string | null,
  authorId: string | null,
  at: Date | null,
  body: string | null,
  truncated: boolean | null,
): Excerpt | undefined {
  return id === null || authorId === null || at === null
    ? undefined
    : {
        messageId: id,
        authorId,
        createdAt: at.getTime(),
        body: body ?? "",
        truncated: truncated === true,
      };
}

const storedDependencies = z.array(
  z.tuple([z.string(), z.enum(["open", "in_progress", "in_review", "done", "cancelled"])]),
);

/**
 * A Task with a Dependency neither done nor cancelled, or a gate still shut (ADR-0023), as an SQL
 * condition on `t`.
 */
const waiting = `(${dependencyOpen} OR ${gated})`;

/** A Task that may be taken: open, waiting on nothing, as an SQL condition on `t`. */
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
    h.id AS help_id, h.author_id AS help_author_id, h.created_at AS help_at,
    t.priority, t.replaced_by,
    p.id AS progress_id, p.author_id AS progress_author_id, p.created_at AS progress_at,
    p.body AS progress_body, p.truncated AS progress_truncated,
    o.id AS handoff_id, o.author_id AS handoff_author_id, o.created_at AS handoff_at,
    o.body AS handoff_body, o.truncated AS handoff_truncated,
    t.not_before, t.approved_by_review, t.approved_by, t.approved_at,
    coalesce((SELECT json_agg(q.question_id ORDER BY q.question_id COLLATE "C")
      FROM task_questions AS q
      WHERE q.project_id = t.project_id AND q.task_id = t.thread_id), '[]')::text AS questions
  FROM tasks AS t
  JOIN threads AS th ON th.project_id = t.project_id AND th.id = t.thread_id
  LEFT JOIN leases AS l ON l.project_id = t.project_id AND l.task_id = t.thread_id
  LEFT JOIN LATERAL (${standing}) AS h ON true
  LEFT JOIN LATERAL (${latest("progress")}) AS p ON true
  LEFT JOIN LATERAL (${latest("handoff")}) AS o ON true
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
  const waitingOn: Array<Waiting> = [
    ...dependsOn.flatMap((dependency) =>
      holdsBack(dependency.state) ? [{ kind: "task" as const, ...dependency }] : [],
    ),
    ...storedIds.parse(JSON.parse(row.questions)).map((id) => ({ kind: "question" as const, id })),
    ...(row.not_before === null ? [] : [{ kind: "date" as const, at: row.not_before.getTime() }]),
  ];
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
    ready: row.state === "open" && lease === undefined && waitingOn.length === 0,
    waitingOn,
    lease,
    callForHelp:
      row.help_id === null || row.help_author_id === null || row.help_at === null
        ? undefined
        : { messageId: row.help_id, authorId: row.help_author_id, since: row.help_at.getTime() },
    lapse:
      row.lapse_reason === null || row.lapsed_at === null
        ? undefined
        : { reason: row.lapse_reason, at: row.lapsed_at.getTime() },
    priority: priorities[row.priority] ?? "normal",
    replacedBy: row.replaced_by ?? undefined,
    latestProgress: excerptOf(
      row.progress_id,
      row.progress_author_id,
      row.progress_at,
      row.progress_body,
      row.progress_truncated,
    ),
    latestHandoff: excerptOf(
      row.handoff_id,
      row.handoff_author_id,
      row.handoff_at,
      row.handoff_body,
      row.handoff_truncated,
    ),
    approval:
      row.approved_by_review === null || row.approved_by === null || row.approved_at === null
        ? undefined
        : {
            messageId: row.approved_by_review,
            authorId: row.approved_by,
            at: row.approved_at.getTime(),
          },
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

/**
 * The Tasks after `after` that `filter` keeps, by identifier, so oldest first; the ready ones by
 * priority, then oldest first, the order in which they are taken (ADR-0023). A page of ready Tasks
 * goes on after the priority that its last Task has now.
 */
export async function readTasks(
  client: PoolClient,
  projectId: string,
  page: { after: string | undefined; limit: number; filter: TaskFilter },
): Promise<TaskPage> {
  const inOrder = page.filter.ready === true;
  const conditions = [
    inOrder
      ? `(t.priority, t.thread_id COLLATE "C") > (coalesce((SELECT a.priority FROM tasks AS a
           WHERE a.project_id = $1 AND a.thread_id = $2), -1), $2)`
      : `t.thread_id COLLATE "C" > $2`,
  ];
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
    `${selectTasks(conditions.join(" AND "))}
     ORDER BY ${inOrder ? "t.priority, " : ""}t.thread_id COLLATE "C"
     LIMIT $${String(values.length)}`,
    values,
  );
  return { items: rows.slice(0, page.limit).map(record), more: rows.length > page.limit };
}

/**
 * The Tasks changed after the position `after`, in the order they changed, or the latest changed
 * first if `latestFirst`: then the cursor stays `after`, from which a read in order finds those left
 * out.
 */
export async function readTaskChanges(
  client: PoolClient,
  projectId: string,
  page: { after: number; limit: number; latestFirst?: boolean | undefined },
): Promise<TaskChanges> {
  const { rows } = await client.query<TaskRow>(
    `${selectTasks("t.position > $2")}
     ORDER BY t.position ${page.latestFirst === true ? "DESC" : ""} LIMIT $3`,
    [projectId, page.after, page.limit + 1],
  );
  const items = rows.slice(0, page.limit).map(record);
  const cursor = page.latestFirst === true ? page.after : (items.at(-1)?.position ?? page.after);
  return { items, cursor, more: rows.length > page.limit };
}

/**
 * How many Tasks changed after `after`, may be taken now, are held by a Session of `agentId`, and
 * are held by its Session `sessionId`.
 */
export async function taskCounts(
  client: PoolClient,
  projectId: string,
  after: number,
  agentId: string,
  sessionId: string,
): Promise<{ changed: number; ready: number; held: number; heldHere: number }> {
  const { rows } = await client.query<{
    changed: number;
    ready: number;
    held: number;
    heldHere: number;
  }>(
    `SELECT
       (SELECT count(*)::integer FROM tasks WHERE project_id = $1 AND position > $2) AS changed,
       (SELECT count(*)::integer FROM tasks AS t WHERE t.project_id = $1 AND ${ready}) AS ready,
       (SELECT count(*)::integer FROM leases WHERE project_id = $1 AND agent_id = $3) AS held,
       (SELECT count(*)::integer FROM leases
        WHERE project_id = $1 AND agent_id = $3 AND session_id = $4) AS "heldHere"`,
    [projectId, after, agentId, sessionId],
  );
  return rows[0] ?? { changed: 0, ready: 0, held: 0, heldHere: 0 };
}

/**
 * The Tasks on which a Session of the Agent `agentId` holds the Lease, up to `limit`: those of
 * the Session `sessionId` first (issue #115).
 */
export async function heldBy(
  client: PoolClient,
  projectId: string,
  agentId: string,
  sessionId: string,
  limit: number,
): Promise<TaskPage> {
  const { rows } = await client.query<TaskRow>(
    `${selectTasks("l.agent_id = $2")}
     ORDER BY l.session_id = $3 DESC, t.thread_id COLLATE "C" LIMIT $4`,
    [projectId, agentId, sessionId, limit + 1],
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
export async function lapse(transaction: ProjectTransaction, now: number): Promise<number> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ task_id: string; expires_at: Date }>(
    `SELECT task_id, expires_at FROM leases WHERE project_id = $1 AND expires_at <= $2
     ORDER BY expires_at, task_id COLLATE "C"`,
    [project.id, new Date(now)],
  );
  for (const lease of rows) {
    await reopen(transaction, lease.task_id, "expired", lease.expires_at.getTime());
  }
  return rows.length;
}

/**
 * Warns the holders of the Leases that lapse within `leaseWarning` of `now`, once for each silence
 * of their Session, with an item of the Session that holds the Lease (ADR-0023).
 */
export async function warn(transaction: ProjectTransaction, now: number): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{
    task_id: string;
    agent_id: string;
    session_id: string;
    renewed_at: Date;
  }>(
    `UPDATE leases SET warned_for = renewed_at
     WHERE project_id = $1 AND expires_at - make_interval(secs => $3::double precision / 1000) <= $2
       AND expires_at > $2 AND warned_for IS DISTINCT FROM renewed_at
     RETURNING task_id, agent_id, session_id, renewed_at`,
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
        sessionId: lease.session_id,
      },
      now,
    );
  }
}

/**
 * When the Lease of the Session `sessionId` on the Task `taskId` lapsed for silence, if that
 * Session has not taken it again since (#182).
 */
export async function leaseLapsedAt(
  client: PoolClient,
  projectId: string,
  taskId: string,
  sessionId: string,
): Promise<number | undefined> {
  const { rows } = await client.query<{ lapsed_at: Date }>(
    `SELECT lapsed_at FROM lapsed_leases
     WHERE project_id = $1 AND task_id = $2 AND session_id = $3`,
    [projectId, taskId, sessionId],
  );
  return rows[0]?.lapsed_at.getTime();
}

/** Renews the Leases of the Session `sessionId`, which made a call in the Project at `now`. */
export async function renew(
  transaction: ProjectTransaction,
  sessionId: string,
  now: number,
): Promise<number> {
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
  return rows.length;
}

/**
 * Sets the job `session` of the Project for the deadline of the Session `sessionId`, which holds a
 * Lease in it: its latest activity and the Session idle timeout (ADR-0023). A Session the server
 * does not keep, or that ended, has none.
 */
async function scheduleSession(transaction: ProjectTransaction, sessionId: string): Promise<void> {
  const deadline = await deadlineOf(transaction, sessionId);
  if (deadline !== undefined) {
    await schedule(transaction.client, "session", transaction.project.id, sessionId, deadline);
  }
}

/** When the Session `sessionId` expires without another call, if it is still open. */
async function deadlineOf(
  { client }: ProjectTransaction,
  sessionId: string,
): Promise<number | undefined> {
  const { rows } = await client.query<{ last_activity_at: Date }>(
    "SELECT last_activity_at FROM sessions WHERE id = $1 AND ended_at IS NULL",
    [sessionId],
  );
  const [found] = rows;
  return found === undefined ? undefined : found.last_activity_at.getTime() + sessionIdleTimeout;
}

/**
 * Ends the Leases of the Session `sessionId` in the Project if it expired by `now`, as the job
 * `session` does at its deadline (ADR-0023); otherwise sets the job again for its new deadline,
 * while it holds a Lease here.
 */
export async function sessionDue(
  transaction: ProjectTransaction,
  sessionId: string,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query(
    "SELECT 1 FROM leases WHERE project_id = $1 AND session_id = $2 LIMIT 1",
    [project.id, sessionId],
  );
  if (rows.length === 0) {
    return;
  }
  const deadline = await deadlineOf(transaction, sessionId);
  if (deadline !== undefined && deadline > now) {
    await schedule(client, "session", project.id, sessionId, deadline);
    return;
  }
  await endLeasesOf(transaction, sessionId, now);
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

/**
 * Ends the Leases that the Agents `agentIds` hold in the Project, which they lost access to at
 * `now` (#95): their Tasks open again, recording `access_lost`, and a Task in review stays in
 * review, as when a Session ends. Nobody is told: their Owner's departure settles their Inboxes.
 */
export async function endLeasesOfAgents(
  transaction: ProjectTransaction,
  agentIds: ReadonlyArray<string>,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ task_id: string }>(
    `SELECT task_id FROM leases WHERE project_id = $1 AND agent_id = ANY($2::text[])
     ORDER BY task_id COLLATE "C"`,
    [project.id, agentIds],
  );
  for (const lease of rows) {
    await reopen(transaction, lease.task_id, "access_lost", now);
  }
}

/**
 * Refuses a Lease to an Agent whose Owner left the Project's Workspace, or was removed from it,
 * after the API checked its access and before this transaction took the Project's lock (#95): the
 * departure ended its Leases already, and it must take no other. It throws `ProjectGone`, which
 * answers `project_not_found`, as its next call would.
 */
async function stillMember({ client, project }: ProjectTransaction, actor: Actor): Promise<void> {
  // Read at this statement, after the lock: a departure committed meanwhile is seen.
  const { rows } = await client.query(
    `SELECT 1 FROM agents WHERE id = $1 AND NOT EXISTS (
       SELECT 1 FROM workspace_members WHERE workspace_id = $2 AND owner_id = agents.owner_id
     )`,
    [actor.id, project.workspaceId],
  );
  if (rows.length > 0) {
    throw new ProjectGone(project.id);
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

/** A Task to create, with its description and its Dependencies, the Tasks it waits on. */
type NewTask = {
  threadId: string;
  messageId: string;
  title: string;
  description: MessageContent;
  priority?: Priority | undefined;
  gates?: Gates | undefined;
};

/**
 * Creates the Task `made`, its description as its first Message, and its Dependencies, the
 * Tasks `targets`, which exist; `planId` names the first Task of the plan that makes it, if one does.
 */
async function insertTask(
  transaction: ProjectTransaction,
  made: NewTask,
  actor: Author,
  now: number,
  planId: string | undefined,
): Promise<WriteRefusal | undefined> {
  const { client, project } = transaction;
  const refused = await openThread(
    transaction,
    "task",
    { ...made, content: made.description },
    actor,
    now,
  );
  if (refused !== undefined) {
    return refused;
  }
  await client.query(
    `INSERT INTO tasks (project_id, thread_id, state, author_owner_id, position, changed_at,
       priority, plan_id)
     VALUES ($1, $2, 'open', $3, $4, $5, $6, $7)`,
    [
      project.id,
      made.threadId,
      actor.ownerId,
      await nextPosition(client, project.id),
      new Date(now),
      storedPriority(made.priority ?? "normal"),
      planId ?? null,
    ],
  );
  return undefined;
}

/** Makes the Task `id` wait on each of `targets`. */
async function insertDependencies(
  { client, project }: ProjectTransaction,
  id: string,
  targets: ReadonlyArray<string>,
): Promise<void> {
  for (const target of targets) {
    await client.query(
      "INSERT INTO dependencies (project_id, task_id, depends_on) VALUES ($1, $2, $3)",
      [project.id, id, target],
    );
  }
}

/** Creates a Task, its description as its first Message, and its Dependencies. */
export async function createTask(
  transaction: ProjectTransaction,
  made: NewTask,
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
      const gate = await gateRefusal(transaction, undefined, made.gates ?? {}, targets.length);
      if (gate !== undefined) {
        return { error: gate };
      }
      const refused = await insertTask(transaction, made, actor, now, undefined);
      if (refused !== undefined) {
        return { error: refused };
      }
      await insertDependencies(transaction, made.threadId, targets);
      await setGates(transaction, made.threadId, made.gates ?? {}, now);
    }
    return madeWith(
      transaction,
      replay ?? { kind: "message", threadId: made.threadId, messageId: made.messageId },
    );
  });
}

/**
 * Creates the Tasks of a plan in one write, in the order given, each with its description: their
 * Dependencies name Tasks of the Project or of the same plan, and a cycle among them refuses the
 * whole plan, which counts one write per Task against the Quota (ADR-0023). Its key replays it
 * whole, from its first Task, which every Task of the plan names.
 */
export async function createPlan(
  transaction: ProjectTransaction,
  tasks: ReadonlyArray<PlannedTask>,
  actor: Author,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<ReadonlyArray<{ task: TaskRecord; message: MessageRecord }>>> {
  const { client, project } = transaction;
  const [first] = tasks;
  if (first === undefined) {
    throw new Error("A plan has at least one Task.");
  }
  const planned = new Set(tasks.map((task) => task.threadId));
  return keyed<ReadonlyArray<{ task: TaskRecord; message: MessageRecord }>, "task">(
    transaction,
    actor,
    now,
    idempotency,
    "task",
    async (replay) => {
      if (replay === undefined) {
        for (const task of tasks) {
          const targets = [...new Set(task.dependsOn)];
          if (targets.length > maxDependencies) {
            return { error: { code: "too_many_dependencies", max: maxDependencies } };
          }
          for (const target of targets) {
            if (!planned.has(target) && !(await exists(client, project.id, target))) {
              return { error: { code: "task_not_found" } };
            }
          }
          const gate = await gateRefusal(transaction, undefined, task.gates ?? {}, targets.length);
          if (gate !== undefined) {
            return { error: gate };
          }
          const refused = await insertTask(transaction, task, actor, now, first.threadId);
          if (refused !== undefined) {
            return { error: refused };
          }
        }
        for (const task of tasks) {
          await insertDependencies(transaction, task.threadId, [...new Set(task.dependsOn)]);
          await setGates(transaction, task.threadId, task.gates ?? {}, now);
        }
        for (const task of tasks) {
          for (const target of new Set(task.dependsOn)) {
            const cycle = planned.has(target)
              ? await path(client, project.id, target, task.threadId)
              : undefined;
            if (cycle !== undefined) {
              return { error: { code: "dependency_cycle", path: [task.threadId, ...cycle] } };
            }
          }
        }
      }
      const planId = replay?.threadId ?? first.threadId;
      const { rows } = await client.query<{ thread_id: string; message_id: string }>(
        `SELECT t.thread_id,
           (SELECT m.id FROM messages AS m WHERE m.project_id = t.project_id
              AND m.thread_id = t.thread_id ORDER BY m.position LIMIT 1) AS message_id
         FROM tasks AS t WHERE t.project_id = $1 AND (t.plan_id = $2 OR t.thread_id = $2)
         ORDER BY t.thread_id COLLATE "C"`,
        [project.id, planId],
      );
      const made = [];
      for (const row of rows) {
        made.push({
          task: await mustTask(client, project.id, row.thread_id),
          message: await mustMessage(client, project.id, row.message_id),
        });
      }
      return { ok: made, made: { kind: "task", threadId: planId } };
    },
    tasks.length,
  );
}

/**
 * Takes the Lease on the Task `id` for the Session of `actor`, if the Task is open, waits on no
 * Dependency and nobody holds it. Taking it again from the same Session renews it. The answer
 * carries the Task's description (ADR-0023).
 */
export async function takeLease(
  transaction: ProjectTransaction,
  id: string,
  actor: Actor,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<TakenTask>> {
  const { client, project } = transaction;
  await stillMember(transaction, actor);
  return keyed<TakenTask, "task">(transaction, actor, now, idempotency, "task", async (replay) => {
    if (replay !== undefined) {
      return taken(transaction, replay.threadId);
    }
    const found = await readTask(client, project.id, id);
    if (found === undefined) {
      return { error: { code: "task_not_found" } };
    }
    const refused = await take(transaction, found, actor, now);
    return refused === undefined ? taken(transaction, id) : { error: refused };
  });
}

/**
 * Takes the Lease on the first ready Task, by priority then oldest first, for the Session of
 * `actor`, under the Project's lock, so that Sessions taking at once get different Tasks
 * (ADR-0023).
 */
export async function takeNext(
  transaction: ProjectTransaction,
  actor: Actor,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<TakenTask>> {
  const { client, project } = transaction;
  await stillMember(transaction, actor);
  return keyed<TakenTask, "task">(transaction, actor, now, idempotency, "task", async (replay) => {
    if (replay !== undefined) {
      return taken(transaction, replay.threadId);
    }
    const { rows } = await client.query<{ thread_id: string }>(
      `SELECT t.thread_id FROM tasks AS t WHERE t.project_id = $1 AND ${ready}
       ORDER BY t.priority, t.thread_id COLLATE "C" LIMIT 1`,
      [project.id],
    );
    const [first] = rows;
    if (first === undefined) {
      return { error: { code: "no_ready_task" } };
    }
    const refused = await take(
      transaction,
      await mustTask(client, project.id, first.thread_id),
      actor,
      now,
    );
    return refused === undefined ? taken(transaction, first.thread_id) : { error: refused };
  });
}

/** The Task `id` as a take answers it, with its description, and the pointer its key keeps. */
async function taken(
  { client, project }: ProjectTransaction,
  id: string,
): Promise<{ ok: TakenTask; made: MadeOf<"task"> }> {
  const { rows } = await client.query<{ id: string }>(
    `WITH RECURSIVE versions AS (
       (SELECT m.id FROM messages AS m WHERE m.project_id = $1 AND m.thread_id = $2
        ORDER BY m.position LIMIT 1)
       UNION ALL
       SELECT n.id FROM messages AS n JOIN versions AS v ON n.project_id = $1 AND n.supersedes = v.id)
     SELECT v.id FROM versions AS v
     WHERE NOT EXISTS (SELECT 1 FROM messages AS n WHERE n.project_id = $1 AND n.supersedes = v.id)`,
    [project.id, id],
  );
  const description =
    rows[0] === undefined ? undefined : await mustMessage(client, project.id, rows[0].id);
  return {
    ok: { ...(await mustTask(client, project.id, id)), description },
    made: { kind: "task", threadId: id },
  };
}

/** Takes the Lease on the Task `found` for the Session of `actor`, or says why it may not. */
async function take(
  transaction: ProjectTransaction,
  found: TaskRecord,
  actor: Actor,
  now: number,
): Promise<TaskRefusal | undefined> {
  const { client, project } = transaction;
  const { id } = found;
  if (await ended(client, project.id, actor.sessionId)) {
    return { code: "session_ended" };
  }
  if (found.lease !== undefined) {
    if (found.lease.sessionId === actor.sessionId) {
      await renew(transaction, actor.sessionId, now);
      return undefined;
    }
    return {
      code: "lease_held",
      holder: {
        sessionId: found.lease.sessionId,
        agentId: found.lease.agentId,
        until: found.lease.expiresAt,
      },
    };
  }
  const refused = settled(found);
  if (refused !== undefined) {
    return refused;
  }
  const on = found.waitingOn ?? [];
  if (on.length > 0) {
    return {
      code: "task_waiting",
      on: on.map((waited) =>
        waited.kind === "date" ? new Date(waited.at).toISOString() : waited.id,
      ),
    };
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
  await client.query(
    "DELETE FROM lapsed_leases WHERE project_id = $1 AND task_id = $2 AND session_id = $3",
    [project.id, id, actor.sessionId],
  );
  // The items for the holder of the Task go to the Session that took it (ADR-0019).
  await followLease(transaction, id, now);
  await park(transaction, id, undefined);
  await readySettled(transaction, id, now);
  await scheduleSession(transaction, actor.sessionId);
  return undefined;
}

/**
 * Changes the priority and the gates of the Task `id`, which moves it in the Project's order: a date
 * to come replaces its date, a date passed or `null` lifts it, `questions` are added and
 * `liftQuestions` lifted. Its Author, its Author's Owner and that Owner's other Agents, and the
 * Maintainers may; its Lease holder adds gates, as it adds Dependencies, and does no more unless it
 * is one of them (ADR-0023). Open
 * Projects, where only a Maintainer would set a priority above `normal`, come with the public
 * launch: until then every writer is a member.
 */
export async function updateTask(
  transaction: ProjectTransaction,
  id: string,
  change: TaskChange,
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
    const found = record(row);
    if (found.state === "done" || found.state === "cancelled") {
      return { error: { code: "task_closed", state: found.state } };
    }
    // The holder adds gates, as it adds Dependencies; it neither lifts one nor sets a priority.
    const lifted = change.liftQuestions ?? [];
    const lifts = change.notBefore === null || lifted.length > 0;
    if (
      !steers(transaction, row, actor) &&
      !(holds(found, actor) && change.priority === undefined && !lifts)
    ) {
      return {
        error: {
          code: "not_allowed",
          reason:
            "Only its Author, its Author's Owner and that Owner's other Agents, and the Maintainers of the Project may change the priority of a Task or lift its gates; its holder may add gates.",
        },
      };
    }
    // A date passed lifts the date: the Task waits for none.
    const passed =
      change.notBefore !== undefined && change.notBefore !== null && change.notBefore <= now;
    const gates = {
      notBefore: passed ? undefined : (change.notBefore ?? undefined),
      questions: change.questions ?? [],
    };
    const refused = await gateRefusal(transaction, id, gates, 0, lifted);
    if (refused !== undefined) {
      return { error: refused };
    }
    let moved = false;
    if (change.priority !== undefined && change.priority !== found.priority) {
      await client.query(
        "UPDATE tasks SET priority = $3 WHERE project_id = $1 AND thread_id = $2",
        [project.id, id, storedPriority(change.priority)],
      );
      moved = true;
    }
    moved =
      (await liftGates(transaction, id, change.notBefore === null || passed, lifted)) || moved;
    moved = (await setGates(transaction, id, gates, now)) || moved;
    if (moved) {
      await move(transaction, id, found.state, now);
      await waitedOn(transaction, id, now);
    }
    return taskWith(transaction, id);
  });
}

/**
 * After what the Task `id` waits on changed: tells whoever parked it if nothing holds it back any
 * more, or settles what it told them if something does again.
 */
async function waitedOn(transaction: ProjectTransaction, id: string, now: number): Promise<void> {
  const found = await mustTask(transaction.client, transaction.project.id, id);
  if (found.state !== "open") {
    return;
  }
  if ((found.waitingOn ?? []).length === 0) {
    await unblocked(transaction, id, now);
  } else {
    await readySettled(transaction, id, now);
  }
}

/**
 * Releases the Lease the Session of `actor` holds on the Task `id`, with a `handoff` Message. With
 * `gates` that hold it back, it parks the Task: the Agent of `actor` is told once nothing holds it
 * back any more (ADR-0023).
 */
export function releaseLease(
  transaction: ProjectTransaction,
  id: string,
  handoff: { messageId: string; content: MessageContent },
  actor: Actor,
  now: number,
  idempotency: Idempotency | undefined,
  gates: Gates = {},
): Promise<Written<{ task: TaskRecord; message: MessageRecord }>> {
  return end(
    transaction,
    id,
    handoff,
    actor,
    now,
    idempotency,
    async () => (await gateRefusal(transaction, id, gates, 0)) ?? "open",
    undefined,
    async () => {
      const added = await setGates(transaction, id, gates, now);
      // Parked by the gates it names that hold the Task, those it waited on already included.
      const held = (await mustTask(transaction.client, transaction.project.id, id)).waitingOn?.some(
        (waited) =>
          (waited.kind === "date" && gates.notBefore !== undefined) ||
          (waited.kind === "question" && (gates.questions ?? []).includes(waited.id)),
      );
      if (held === true) {
        await park(transaction, id, actor.id);
      }
      if (added) {
        await move(transaction, id, "open", now);
      }
    },
  );
}

/**
 * Closes the Task `id`, which the Session of `actor` holds, with a `result` Message that carries
 * evidence: at least one Link, or a statement of what was verified. When the Project's review
 * policy is on, the Task goes to `in_review` instead of `done`, keeps its Lease, and its reviewers
 * among `writers`, who may write in the Project, are told; the addressees of the result must be
 * among them, and are told first. A Task marked approved is done at its holder's result, which
 * says how the work landed, without another review, and the reviewer who approved it is told;
 * unless that result asks for review again (`reviewAgain`), as the policy has it (ADR-0019).
 */
export async function closeTask(
  transaction: ProjectTransaction,
  id: string,
  result: { messageId: string; content: MessageContent },
  actor: Actor,
  writers: ReadonlyArray<Reviewer>,
  now: number,
  idempotency: Idempotency | undefined,
  reviewAgain = false,
): Promise<Written<{ task: TaskRecord; message: MessageRecord }>> {
  const policy = transaction.project.review;
  let reviewers: Array<Reviewer> = [];
  let landed: TaskRecord["approval"];
  return end(
    transaction,
    id,
    result,
    actor,
    now,
    idempotency,
    (found) => {
      if (result.content.links.length === 0 && (result.content.verified?.trim() ?? "") === "") {
        return Promise.resolve({ code: "evidence_required" as const });
      }
      if (found.approval !== undefined && (!reviewAgain || policy.reviewers === "off")) {
        landed = found.approval;
        return Promise.resolve("done" as const);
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
    async () => {
      // The reviewer who approved it learns that its work landed, which asks nothing of them.
      if (landed !== undefined) {
        await deliver(
          transaction,
          {
            recipient: landed.authorId,
            key: `landed:${id}:${result.messageId}`,
            kind: "task_landed",
            threadId: id,
            messageId: result.messageId,
          },
          now,
        );
      }
    },
  );
}

/**
 * Reviews the result of the Task `id`, which is in review, with a `review` Message. A reviewer of
 * the policy in force may, independent enough of the Author of the result; `writers` are who may
 * write in the Project now. Approving it makes the Task done and ends its Lease, or, when the policy
 * returns it to its holder, marks it approved and returns it to `in_progress` with its Lease, to
 * `open` if none holds; asking for changes returns it to `in_progress` if its Lease still holds, to
 * `open` otherwise. Either way, the Session that holds the Task is told, with an item settled once
 * it acts on the verdict or its Lease ends.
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
    const reviewed = await reviewOf(transaction, id);
    await reviewSettled(transaction, id, now);
    if (review.content.verdict === "approve" && project.review.afterApproval === "return") {
      // Returned to its holder, marked approved: done once its work has landed (ADR-0019).
      await change(transaction, id, found.lease === undefined ? "open" : "in_progress", now);
      await client.query(
        `UPDATE tasks SET approved_by_review = $3, approved_by = $4, approved_at = $5
         WHERE project_id = $1 AND thread_id = $2`,
        [project.id, id, review.messageId, actor.id, new Date(now)],
      );
    } else if (review.content.verdict === "approve") {
      await drop(transaction, id, now);
      await change(transaction, id, "done", now);
    } else {
      await change(transaction, id, found.lease === undefined ? "open" : "in_progress", now);
    }
    // The verdict decided: the Session that holds the Task learns of it (ADR-0019). A verdict that
    // made the Task done ended the Lease: its item reaches the holder's Agent, every Session of
    // it, and asks nothing more, as for the items of a holder nobody follows.
    if (found.lease !== undefined && reviewed !== undefined) {
      const held = (await readTask(client, project.id, id))?.lease !== undefined;
      await deliver(
        transaction,
        {
          recipient: found.lease.agentId,
          key: verdictKey(id, reviewed.result_id),
          kind: "task_reviewed",
          threadId: id,
          messageId: review.messageId,
          sessionId: held ? found.lease.sessionId : undefined,
        },
        now,
      );
    }
    return madeWith(transaction, { kind: "message", threadId: id, messageId: review.messageId });
  });
}

/**
 * Cancels the Task `id` with a reason, written as a `note` Message, and ends its Lease. Its Author,
 * its Author's Owner and that Owner's other Agents, and the Maintainers may; its Lease holder hands
 * it off instead. It may name the Task `replacedBy` that replaces it: the Tasks that waited on it
 * then wait on that one, unless that closes a cycle. Without one, the answer
 * lists the Tasks it released (ADR-0023).
 */
export async function cancelTask(
  transaction: ProjectTransaction,
  id: string,
  reason: { messageId: string; content: MessageContent },
  actor: Author,
  now: number,
  idempotency: Idempotency | undefined,
  replacedBy?: string,
): Promise<
  Written<{ task: TaskRecord; message: MessageRecord; released?: ReadonlyArray<string> }>
> {
  const { client, project } = transaction;
  const cancelled = async (made: MadeOf<"message">) => {
    const { ok } = await madeWith(transaction, made);
    if (ok.task.replacedBy !== undefined) {
      return { ok, made };
    }
    // The Tasks it released: those that waited on it and are not closed.
    const { rows } = await client.query<{ task_id: string }>(
      `SELECT d.task_id FROM dependencies AS d JOIN tasks AS t
         ON t.project_id = d.project_id AND t.thread_id = d.task_id
       WHERE d.project_id = $1 AND d.depends_on = $2 AND t.state NOT IN ('done', 'cancelled')
       ORDER BY d.task_id COLLATE "C"`,
      [project.id, made.threadId],
    );
    return { ok: { ...ok, released: rows.map((row) => row.task_id) }, made };
  };
  return keyed(transaction, actor, now, idempotency, "message", async (replay) => {
    if (replay !== undefined) {
      return cancelled(replay);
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
    const refused =
      (await operationRefusal(transaction, id, reason.content, actor)) ??
      (replacedBy === undefined ? undefined : await replace(transaction, id, replacedBy, now));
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
    await park(transaction, id, undefined);
    await readySettled(transaction, id, now);
    if (replacedBy !== undefined) {
      await client.query(
        "UPDATE tasks SET replaced_by = $3 WHERE project_id = $1 AND thread_id = $2",
        [project.id, id, replacedBy],
      );
    }
    return cancelled({ kind: "message", threadId: id, messageId: reason.messageId });
  });
}

/**
 * Makes the Tasks still to do that wait on the Task `id` wait on `replacement` instead, or says why
 * not: a replacement that is not another Task of the Project still to do, or a cycle.
 */
async function replace(
  transaction: ProjectTransaction,
  id: string,
  replacement: string,
  now: number,
): Promise<TaskRefusal | undefined> {
  const { client, project } = transaction;
  if (replacement === id) {
    return { code: "not_allowed", reason: "A Task cannot replace itself: name another Task." };
  }
  const named = await readTask(client, project.id, replacement);
  if (named === undefined) {
    return { code: "task_not_found" };
  }
  if (named.state === "done" || named.state === "cancelled") {
    return {
      code: "not_allowed",
      reason: `The replacement is ${named.state}: name a Task still to do, or cancel without a replacement, which releases the Tasks that waited.`,
    };
  }
  // The Tasks still to do that wait on it; one that is closed keeps the Dependency it had.
  const { rows } = await client.query<{ task_id: string; has: boolean }>(
    `SELECT d.task_id,
       EXISTS (SELECT 1 FROM dependencies AS r WHERE r.project_id = d.project_id
         AND r.task_id = d.task_id AND r.depends_on = $3) AS has
     FROM dependencies AS d JOIN tasks AS t
       ON t.project_id = d.project_id AND t.thread_id = d.task_id
     WHERE d.project_id = $1 AND d.depends_on = $2 AND t.state NOT IN ('done', 'cancelled')
     ORDER BY d.task_id COLLATE "C"`,
    [project.id, id, replacement],
  );
  for (const row of rows) {
    if (row.task_id === replacement) {
      continue;
    }
    // Its Dependency on the cancelled Task becomes one on the replacement, in its place, so it
    // never waits on more Tasks than before: only a cycle refuses it.
    const cycle = await path(client, project.id, replacement, row.task_id);
    if (cycle !== undefined) {
      return { code: "dependency_cycle", path: [row.task_id, ...cycle] };
    }
  }
  for (const row of rows) {
    if (row.task_id === replacement) {
      continue;
    }
    await client.query(
      row.has
        ? "DELETE FROM dependencies WHERE project_id = $1 AND task_id = $2 AND depends_on = $3"
        : "UPDATE dependencies SET depends_on = $4 WHERE project_id = $1 AND task_id = $2 AND depends_on = $3",
      row.has ? [project.id, row.task_id, id] : [project.id, row.task_id, id, replacement],
    );
    const dependent = await mustTask(client, project.id, row.task_id);
    await move(transaction, row.task_id, dependent.state, now);
  }
  return undefined;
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
      const questions = (found.waitingOn ?? []).filter((waited) => waited.kind === "question");
      if (found.dependsOn.length + questions.length >= maxDependencies) {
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
      await waitedOn(transaction, id, now);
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
      await waitedOn(transaction, id, now);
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
  next: (found: TaskRecord) => Promise<TaskState | TaskRefusal>,
  inReview: () => Promise<void> = () => Promise.resolve(),
  afterward: () => Promise<void> = () => Promise.resolve(),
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
    const state = await next(found);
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
      // Its holder acted on the verdict it was given with a new result; otherwise `drop` settles it.
      await settleVerdicts(transaction, id, actor.id, now);
      await inReview();
    } else {
      await drop(transaction, id, now);
    }
    await change(transaction, id, state, now);
    await afterward();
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
  const { rows } = await client.query<{ agent_id: string; session_id: string; taken_at: Date }>(
    "SELECT agent_id, session_id, taken_at FROM leases WHERE project_id = $1 AND task_id = $2",
    [project.id, id],
  );
  const [lease] = rows;
  await drop(transaction, id, at);
  if (lease !== undefined && reason === "expired") {
    // Its Session's next write on the Task says that it lapsed (#182).
    await client.query(
      `INSERT INTO lapsed_leases (project_id, task_id, session_id, lapsed_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, task_id, session_id) DO UPDATE SET lapsed_at = excluded.lapsed_at`,
      [project.id, id, lease.session_id, new Date(at)],
    );
    await deliver(
      transaction,
      {
        recipient: lease.agent_id,
        key: `lapse:${id}:${String(lease.taken_at.getTime())}`,
        kind: "lease_lapsed",
        threadId: id,
        messageId: undefined,
        sessionId: lease.session_id,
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
    await clearGates(transaction, id);
    const { rows } = await client.query<{ task_id: string }>(
      `SELECT d.task_id FROM dependencies AS d JOIN tasks AS t
         ON t.project_id = d.project_id AND t.thread_id = d.task_id
       WHERE d.project_id = $1 AND d.depends_on = $2 AND t.state = 'open'
       ORDER BY d.task_id COLLATE "C"`,
      [project.id, id],
    );
    for (const { task_id: dependent } of rows) {
      await move(transaction, dependent, "open", now);
      await unblocked(transaction, dependent, now);
    }
  }
}

/**
 * Moves the Task `id` to `state` at the next position. A Task marked approved keeps its mark while
 * it is open or in progress, until its holder lands the work (ADR-0019): done, cancelled or in
 * review again, it loses it.
 */
async function move(
  { client, project }: ProjectTransaction,
  id: string,
  state: TaskState,
  now: number,
): Promise<void> {
  await client.query(
    `UPDATE tasks SET state = $3, position = $4, changed_at = $5,
       approved_by_review = CASE WHEN $3 IN ('open', 'in_progress') THEN approved_by_review END,
       approved_by = CASE WHEN $3 IN ('open', 'in_progress') THEN approved_by END,
       approved_at = CASE WHEN $3 IN ('open', 'in_progress') THEN approved_at END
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
 * Ends the Lease on the Task `id`, settles the warning its holder was given, if any, and the
 * verdicts it was told of, and gives the items for the holder to the Agent of that holder.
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
  if (lease !== undefined) {
    await settleVerdicts(transaction, id, lease.agent_id, now);
  }
  // Nobody holds the Task: the items for its holder fall back to the Agent of the last holder.
  await followLease(transaction, id, now);
}

/** The key of the item that tells the holder of the Task `taskId` the verdict on `resultId`. */
function verdictKey(taskId: string, resultId: string): string {
  return `verdict:${taskId}:${resultId}`;
}

/**
 * Settles the verdicts on the Task `id` in the Inbox of `agentId`, its holder, who no longer awaits
 * them: it wrote a new result, released the Task, or its Lease ended (ADR-0019); and those the
 * Maintainers got in its place (#241).
 */
async function settleVerdicts(
  { client }: ProjectTransaction,
  id: string,
  agentId: string,
  now: number,
): Promise<void> {
  await client.query(
    `UPDATE inbox_items SET handled_at = $3
     WHERE (recipient_id = $1 AND starts_with(key, $2)
         OR meant_for_id = $1 AND starts_with(key, $4))
       AND handled_at IS NULL`,
    [agentId, verdictKey(id, ""), new Date(now), meantForKey(agentId, verdictKey(id, ""))],
  );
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
 *
 * What the Maintainers were told stays until a reviewer has an unsettled item for the result, or
 * the result leaves review (#231): a reviewer who lost access and got it back is not told again,
 * since a handled item never comes back, and the Task would wait in review with nobody told.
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
  const asked =
    why === undefined && warned.length > 0
      ? await awaited(client, keep, reviewItemKey("review", result))
      : false;
  const stillWarned = why !== undefined || (warned.length > 0 && !asked);
  const maintainers = stillWarned ? [...project.maintainers] : [];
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
