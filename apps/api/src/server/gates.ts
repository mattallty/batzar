import type { Gates } from "../project/tasks.ts";
import { maxDependencies } from "../project/tasks.ts";
import type { TaskRefusal } from "../project/threads.ts";
import { deliver } from "./inbox-items.ts";
import { schedule } from "./jobs.ts";
import { nextPosition } from "./threads.ts";
import type { ProjectTransaction } from "./threads.ts";

/**
 * The gates of Tasks on the server (ADR-0023): the rows of migrations/postgres/0007_task_gates.sql.
 * A Task waits on a date, `not_before`, which the job `gates` of its Project clears at that date,
 * and on `question` Messages, each removed from `task_questions` at its answer. A gate that opens
 * moves its Task to the next position of the Project's order. A Task its holder parked, by setting
 * gates as it released the Lease, tells the Agent of that holder with a `task_ready` item once
 * nothing holds it back. Every function runs under the lock of the Project's row.
 */

/** The SQL condition on the Task `t` that one of its Dependencies is neither done nor cancelled. */
export const dependencyOpen = `EXISTS (SELECT 1 FROM dependencies AS d JOIN tasks AS dt
  ON dt.project_id = d.project_id AND dt.thread_id = d.depends_on
  WHERE d.project_id = t.project_id AND d.task_id = t.thread_id
    AND dt.state NOT IN ('done', 'cancelled'))`;

/** The SQL condition on the Task `t` that a gate of it is still shut. */
export const gated = `(t.not_before IS NOT NULL OR EXISTS (SELECT 1 FROM task_questions AS q
  WHERE q.project_id = t.project_id AND q.task_id = t.thread_id))`;

/**
 * What refuses the gates `gates` on the Task `taskId`, if anything: a question that is not a
 * current `question` of the Project addressed to someone and not answered, or a Task that would
 * wait on more than `maxDependencies` Tasks and questions, with `lifted` no longer among them and
 * `dependsOn` more Tasks than it waits on now. `taskId` is undefined for a Task not created yet.
 */
export async function gateRefusal(
  { client, project }: ProjectTransaction,
  taskId: string | undefined,
  gates: Gates,
  dependsOn: number,
  lifted: ReadonlyArray<string> = [],
): Promise<TaskRefusal | undefined> {
  const questions = [...new Set(gates.questions ?? [])];
  for (const id of questions) {
    const { rows } = await client.query<{
      type: string;
      addressed: boolean;
      deleted: boolean;
      superseded: boolean;
      answered: boolean;
    }>(
      `SELECT m.type, jsonb_array_length(m.recipients) > 0 AS addressed, m.deleted_at IS NOT NULL AS deleted,
         EXISTS (SELECT 1 FROM messages AS n WHERE n.project_id = m.project_id
           AND n.supersedes = m.id) AS superseded,
         m.answered_by IS NOT NULL AS answered
       FROM messages AS m WHERE m.project_id = $1 AND m.id = $2`,
      [project.id, id],
    );
    const [found] = rows;
    const reason =
      found === undefined
        ? "the Project has no such Message."
        : found.type !== "question"
          ? `it is a ${found.type}, not a question.`
          : found.deleted
            ? "it was deleted."
            : found.superseded
              ? "it was corrected: name its correction."
              : found.answered
                ? "it is answered already."
                : !found.addressed
                  ? "it is addressed to nobody, so nobody would answer it."
                  : undefined;
    if (reason !== undefined) {
      return { code: "gate_refused", id, reason };
    }
  }
  const { rows } = await client.query<{ count: number }>(
    `SELECT (SELECT count(*)::integer FROM dependencies AS d
         WHERE d.project_id = $1 AND d.task_id = $2)
       + (SELECT count(*)::integer FROM task_questions AS q
         WHERE q.project_id = $1 AND q.task_id = $2
           AND NOT q.question_id = ANY($3::text[]) AND NOT q.question_id = ANY($4::text[]))
       AS count`,
    [project.id, taskId ?? "", questions, lifted],
  );
  if ((rows[0]?.count ?? 0) + dependsOn + questions.length > maxDependencies) {
    return { code: "too_many_dependencies", max: maxDependencies };
  }
  return undefined;
}

/**
 * Sets the gates `gates` on the Task `taskId`, which `gateRefusal` let pass: a date to come
 * replaces its date, and its questions are added. Says whether it waits on anything more.
 */
export async function setGates(
  transaction: ProjectTransaction,
  taskId: string,
  gates: Gates,
  now: number,
): Promise<boolean> {
  const { client, project } = transaction;
  let added = false;
  if (gates.notBefore !== undefined && gates.notBefore > now) {
    await client.query(
      "UPDATE tasks SET not_before = $3 WHERE project_id = $1 AND thread_id = $2",
      [project.id, taskId, new Date(gates.notBefore)],
    );
    added = true;
    await scheduleGates(transaction);
  }
  for (const id of new Set(gates.questions ?? [])) {
    const { rowCount } = await client.query(
      `INSERT INTO task_questions (project_id, task_id, question_id) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [project.id, taskId, id],
    );
    added ||= rowCount !== 0;
  }
  return added;
}

/**
 * Lifts gates of the Task `taskId`: its date if `date`, and the questions `questions`. Says whether
 * any was lifted.
 */
export async function liftGates(
  transaction: ProjectTransaction,
  taskId: string,
  date: boolean,
  questions: ReadonlyArray<string>,
): Promise<boolean> {
  const { client, project } = transaction;
  let lifted = false;
  if (date) {
    const { rowCount } = await client.query(
      `UPDATE tasks SET not_before = NULL
       WHERE project_id = $1 AND thread_id = $2 AND not_before IS NOT NULL`,
      [project.id, taskId],
    );
    lifted = rowCount !== 0;
    await scheduleGates(transaction);
  }
  if (questions.length > 0) {
    const { rowCount } = await client.query(
      `DELETE FROM task_questions
       WHERE project_id = $1 AND task_id = $2 AND question_id = ANY($3::text[])`,
      [project.id, taskId, questions],
    );
    lifted ||= rowCount !== 0;
  }
  return lifted;
}

/**
 * Clears the gates of the Task `taskId`, which closed: it waits on nothing any more, and no date or
 * answer moves it again.
 */
export async function clearGates(transaction: ProjectTransaction, taskId: string): Promise<void> {
  const { client, project } = transaction;
  await client.query(
    "UPDATE tasks SET not_before = NULL, parked_by = NULL WHERE project_id = $1 AND thread_id = $2",
    [project.id, taskId],
  );
  await client.query("DELETE FROM task_questions WHERE project_id = $1 AND task_id = $2", [
    project.id,
    taskId,
  ]);
  await scheduleGates(transaction);
}

/** Marks the Task `taskId` parked by the Agent `agentId`, which is told once it is ready. */
export async function park(
  { client, project }: ProjectTransaction,
  taskId: string,
  agentId: string | undefined,
): Promise<void> {
  await client.query("UPDATE tasks SET parked_by = $3 WHERE project_id = $1 AND thread_id = $2", [
    project.id,
    taskId,
    agentId ?? null,
  ]);
}

/** Sets the job `gates` of the Project for the next date to open, or removes it. */
export async function scheduleGates(transaction: ProjectTransaction): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ next: Date | null }>(
    "SELECT min(not_before) AS next FROM tasks WHERE project_id = $1",
    [project.id],
  );
  await schedule(client, "gates", project.id, "", rows[0]?.next?.getTime());
}

/** Opens the gates of the dates come by `now`, as the job `gates` does, and plans the next. */
export async function openDates(transaction: ProjectTransaction, now: number): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ thread_id: string }>(
    `UPDATE tasks SET not_before = NULL WHERE project_id = $1 AND not_before <= $2
     RETURNING thread_id`,
    [project.id, new Date(now)],
  );
  for (const { thread_id: id } of rows.sort((a, b) => (a.thread_id < b.thread_id ? -1 : 1))) {
    await opened(transaction, id, now);
  }
  await scheduleGates(transaction);
}

/**
 * Opens the gates that the question `questionId` holds shut, which was answered, deleted, or
 * superseded by another type of Message.
 */
export async function questionEnded(
  transaction: ProjectTransaction,
  questionId: string,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ task_id: string }>(
    "DELETE FROM task_questions WHERE project_id = $1 AND question_id = $2 RETURNING task_id",
    [project.id, questionId],
  );
  for (const { task_id: id } of rows.sort((a, b) => (a.task_id < b.task_id ? -1 : 1))) {
    await opened(transaction, id, now);
  }
}

/** Passes the gates of the question `from` on to the question `to` that supersedes it. */
export async function questionPassed(
  { client, project }: ProjectTransaction,
  from: string,
  to: string,
): Promise<void> {
  await client.query(
    `INSERT INTO task_questions (project_id, task_id, question_id)
     SELECT project_id, task_id, $3 FROM task_questions WHERE project_id = $1 AND question_id = $2
     ON CONFLICT DO NOTHING`,
    [project.id, from, to],
  );
  await client.query("DELETE FROM task_questions WHERE project_id = $1 AND question_id = $2", [
    project.id,
    from,
  ]);
}

/**
 * After a gate of the Task `id` opened: once the last thing it waited on ended, moves it in the
 * Project's order and tells whoever parked it (ADR-0023).
 */
async function opened(transaction: ProjectTransaction, id: string, now: number): Promise<void> {
  const { client, project } = transaction;
  const { rowCount } = await client.query(
    `UPDATE tasks AS t SET position = $3, changed_at = $4
     WHERE t.project_id = $1 AND t.thread_id = $2 AND t.state = 'open'
       AND NOT ${gated} AND NOT ${dependencyOpen}`,
    [project.id, id, await nextPosition(client, project.id), new Date(now)],
  );
  if (rowCount !== 0) {
    await unblocked(transaction, id, now);
  }
}

/**
 * Tells the Agent that parked the Task `id`, with a `task_ready` item, if nothing holds it back any
 * more, and forgets who parked it: a Task tells once for each time it is parked.
 */
export async function unblocked(
  transaction: ProjectTransaction,
  id: string,
  now: number,
): Promise<void> {
  const { client, project } = transaction;
  const { rows } = await client.query<{ parked_by: string; position: number }>(
    `SELECT t.parked_by, t.position FROM tasks AS t
     WHERE t.project_id = $1 AND t.thread_id = $2 AND t.parked_by IS NOT NULL
       AND t.state = 'open' AND NOT ${gated} AND NOT ${dependencyOpen}`,
    [project.id, id],
  );
  const [told] = rows;
  if (told !== undefined) {
    await park(transaction, id, undefined);
    await deliver(
      transaction,
      {
        recipient: told.parked_by,
        key: `ready:${id}:${String(told.position)}`,
        kind: "task_ready",
        threadId: id,
        messageId: undefined,
      },
      now,
    );
  }
}

/** Settles the `task_ready` items of the Task `id`, which was taken or waits again. */
export async function readySettled(
  { client, project }: ProjectTransaction,
  id: string,
  now: number,
): Promise<void> {
  await client.query(
    `UPDATE inbox_items SET handled_at = $3
     WHERE project_id = $1 AND thread_id = $2 AND kind = 'task_ready' AND handled_at IS NULL`,
    [project.id, id, new Date(now)],
  );
}
