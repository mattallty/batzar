import type { Pool, PoolClient } from "pg";
import { logServerEvent } from "../request-log.ts";
import { inTransaction } from "./sql.ts";

/**
 * The jobs of the server (ADR-0022): the rows of `jobs` (migrations/postgres/0005_tasks.sql) in
 * place of the alarms of the Project objects, each with the time it is due. Every process claims
 * the due ones with `FOR UPDATE SKIP LOCKED` in a transaction of its own, which marks them claimed
 * for a while, so that no other process runs them meanwhile. It then runs each in the next
 * transaction, which locks the Project's row first, as every write does, then the job's, and checks
 * that the job is still due: no two transactions wait on each other. A job that fails is due again
 * later, with backoff, and is given up with a log line that names it by identifiers. Times are the
 * API's clock, milliseconds since the epoch, never PostgreSQL's.
 */

/**
 * What a job does, as `jobs.kind` names it. `review` re-checks the Tasks in review of a Project
 * after someone lost access to it (#156), with `subject` empty; `anonymise` clears the handles of
 * the Agents of deleted accounts from a Project (#109), with `subject` empty.
 */
export type JobKind = "leases" | "erase" | "gates" | "session" | "review" | "anonymise";

/** A job, as a process claimed it. */
export interface Job {
  readonly id: string;
  readonly kind: JobKind;
  readonly projectId: string;
  readonly subject: string;
  readonly dueAt: number;
  readonly attempts: number;
}

/**
 * Runs a job that is due, in the transaction that locked its Project's row and removed the job's
 * own: it does its work, and plans the next run with `schedule` if there is one.
 */
export type JobHandler = (client: PoolClient, job: Job, now: number) => Promise<void>;

/** How long a claim keeps the other processes off a job: more than any job takes. */
const claimFor = 5 * 60 * 1000;

/** How many jobs a process claims at once. */
const batch = 50;

/**
 * How many times a job fails before it is given up: about a day of backing off, an hour and a half
 * of doubling waits, then 22 waits of an hour, as the outbox of the Project objects did.
 */
export const maxAttempts = 33;

/** How long to wait before running a job again after `attempts` failures. */
function backoff(attempts: number): number {
  return Math.min(5000 * 2 ** attempts, 60 * 60 * 1000);
}

/**
 * Sets the job `kind` about `subject` in the Project `projectId` due at `dueAt`, or removes it when
 * `dueAt` is `undefined`. Call it in the transaction of the change that calls for it, under the lock
 * of the Project's row. A job a process claimed stays claimed: that process reads it again before
 * it runs it. A job that failed keeps its count of failures, and is never due before its backoff
 * ends: only a run that succeeds sets it again from zero.
 */
export async function schedule(
  client: PoolClient,
  kind: JobKind,
  projectId: string,
  subject: string,
  dueAt: number | undefined,
): Promise<void> {
  if (dueAt === undefined) {
    await client.query("DELETE FROM jobs WHERE kind = $1 AND project_id = $2 AND subject = $3", [
      kind,
      projectId,
      subject,
    ]);
    return;
  }
  await client.query(
    `INSERT INTO jobs (kind, project_id, subject, due_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (kind, project_id, subject) DO UPDATE SET due_at = CASE
       WHEN jobs.attempts = 0 THEN excluded.due_at
       ELSE greatest(jobs.due_at, excluded.due_at) END`,
    [kind, projectId, subject, new Date(dueAt)],
  );
}

type JobRow = {
  id: string;
  kind: JobKind;
  project_id: string;
  subject: string;
  due_at: Date;
  attempts: number;
};

/**
 * Claims up to `batch` jobs due at `now` that no other process holds, in a transaction of their
 * own: a process that claims at the same time skips those this one locked, and finds them claimed
 * once it commits.
 */
export async function claimDue(pool: Pool, now: number, limit = batch): Promise<Array<Job>> {
  const { rows } = await pool.query<JobRow>(
    `UPDATE jobs SET claimed_until = $2 WHERE id IN (
       SELECT id FROM jobs WHERE due_at <= $1 AND (claimed_until IS NULL OR claimed_until <= $1)
       ORDER BY due_at, id LIMIT $3 FOR UPDATE SKIP LOCKED)
     RETURNING id::text AS id, kind, project_id, subject, due_at, attempts`,
    [new Date(now), new Date(now + claimFor), limit],
  );
  return rows
    .map((row) => ({
      id: row.id,
      kind: row.kind,
      projectId: row.project_id,
      subject: row.subject,
      dueAt: row.due_at.getTime(),
      attempts: row.attempts,
    }))
    .sort((a, b) => a.dueAt - b.dueAt || Number(a.id) - Number(b.id));
}

/**
 * Runs the claimed `job` with its handler: in one transaction, it locks the Project's row, then
 * the job's, releases the claim, and runs the handler if the job is still due, which removes it
 * unless the handler sets it again. A job that throws is due again after its backoff, or is given
 * up after `maxAttempts` failures.
 */
async function run(
  pool: Pool,
  job: Job,
  now: number,
  handlers: Readonly<Record<JobKind, JobHandler>>,
): Promise<void> {
  try {
    await inTransaction(pool, async (client) => {
      await client.query("SELECT set_config('batzar.project_id', $1, true)", [job.projectId]);
      await client.query("SELECT 1 FROM project_records WHERE id = $1 FOR NO KEY UPDATE", [
        job.projectId,
      ]);
      const { rows } = await client.query<{ due_at: Date }>(
        "SELECT due_at FROM jobs WHERE id = $1 FOR UPDATE",
        [job.id],
      );
      const [current] = rows;
      // Done or moved by a write since it was claimed: that write set it again if it is still due.
      if (current === undefined) {
        return;
      }
      if (current.due_at.getTime() > now) {
        await client.query("UPDATE jobs SET claimed_until = NULL WHERE id = $1", [job.id]);
        return;
      }
      await client.query("DELETE FROM jobs WHERE id = $1", [job.id]);
      await handlers[job.kind](client, job, now);
    });
  } catch {
    await failed(pool, job, now);
  }
}

/**
 * Counts a failure of `job`, in a transaction that takes the locks in the order a run does: it is
 * due again after its backoff, or given up after `maxAttempts` failures. A write that planned the
 * job again since keeps its count, so the failures of a job that writes keep moving add up.
 */
async function failed(pool: Pool, job: Job, now: number): Promise<void> {
  const attempts = await inTransaction(pool, async (client) => {
    await client.query("SELECT set_config('batzar.project_id', $1, true)", [job.projectId]);
    await client.query("SELECT 1 FROM project_records WHERE id = $1 FOR NO KEY UPDATE", [
      job.projectId,
    ]);
    const { rows } = await client.query<{ attempts: number }>(
      "SELECT attempts FROM jobs WHERE id = $1 FOR UPDATE",
      [job.id],
    );
    const [current] = rows;
    // Removed by a write since: nothing is due any more.
    if (current === undefined) {
      return undefined;
    }
    const count = current.attempts + 1;
    await (count >= maxAttempts
      ? client.query("DELETE FROM jobs WHERE id = $1", [job.id])
      : client.query(
          `UPDATE jobs SET attempts = $2, due_at = greatest(due_at, $3), claimed_until = NULL
           WHERE id = $1`,
          [job.id, count, new Date(now + backoff(current.attempts))],
        ));
    return count;
  });
  if (attempts === undefined) {
    return;
  }
  logServerEvent({
    event: attempts >= maxAttempts ? "job_given_up" : "job_failed",
    pid: process.pid,
    job_id: job.id,
    kind: job.kind,
    project_id: job.projectId,
    subject: job.subject,
    attempts,
  });
}

/**
 * Runs every job due at `now`, those that running others made due included, batch after batch of
 * `limit` jobs, until none is left or a hundred batches ran.
 */
export async function runDueJobs(
  pool: Pool,
  now: number,
  handlers: Readonly<Record<JobKind, JobHandler>>,
  limit = batch,
): Promise<void> {
  for (let round = 0; round < 100; round++) {
    const due = await claimDue(pool, now, limit);
    if (due.length === 0) {
      return;
    }
    for (const job of due) {
      await run(pool, job, now, handlers);
    }
  }
}
