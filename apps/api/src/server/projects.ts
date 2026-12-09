import type { Pool, PoolClient } from "pg";
import type { LimitSettings } from "../limits.ts";
import {
  changed,
  readPolicy,
  refusal as policyRefusal,
  storedPolicy,
} from "../project/review-policy.ts";
import { idempotencyWindow } from "../idempotency.ts";
import type { Idempotency } from "../idempotency.ts";
import { newId } from "../ids.ts";
import type {
  ProjectHandle,
  ProjectMade,
  ProjectRecord,
  ProjectStore,
  ProjectToMake,
  WorkspaceLimits,
} from "../project/store.ts";
import type { MessageRecord, ThreadRecord } from "../project/threads.ts";
import { sessionIdleTimeout } from "../sessions/policy.ts";
import { NotOnTheServer } from "./bindings.ts";
import { briefEntries, pin, proposals, replace, unpin } from "./brief.ts";
import { search } from "./search.ts";
import { inTransaction } from "./sql.ts";
import { serverRegion } from "./stores.ts";
import {
  acknowledge,
  check,
  deleteMessage,
  head,
  insertMessage,
  keyed,
  mustMessage,
  mustThread,
  openThread,
  readMessagesAfter,
  readThread,
  readThreads,
  replayed,
  threadChanges,
} from "./threads.ts";
import type { ProjectTransaction } from "./threads.ts";

/**
 * The Projects on the server (ADR-0022): rows of migrations/postgres/0003_projects.sql in place of
 * one Project object each (ADR-0002). Each operation runs in one transaction for one Project,
 * which `SET LOCAL batzar.project_id` names, so that row-level security keeps every other
 * Project's rows out of reach. A write locks the Project's row first (`FOR NO KEY UPDATE`), so
 * that the writes of one Project take turns, as they did in its object, and those of two Projects
 * never wait on each other; a read takes no lock and sees one snapshot. Tasks and Leases come
 * with #171: until then the server has no Task to read, and refuses to write one.
 */
export function serverProjects(pool: Pool): ProjectStore {
  return {
    of: (id) => serverProject(pool, id),
    create: (made, identityId, idempotency, now) =>
      createProject(pool, made, identityId, idempotency, now),
  };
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
    await client.query("SELECT set_config('batzar.project_id', $1, true)", [id]);
    await client.query("INSERT INTO identifiers (id, region) VALUES ($1, $2)", [id, made.region]);
    const published = await client.query(
      `INSERT INTO published_identifiers (kind, within, value, id)
         VALUES ('project_slug', $1, $2, $3) ON CONFLICT (kind, within, value) DO NOTHING`,
      [made.workspaceId, made.slug, id],
    );
    if (published.rowCount === 0) {
      return notMade(client);
    }
    const workspace = await client.query<{
      writes_per_agent: number | null;
      writes_per_owner: number | null;
      lease_timeout_minutes: number | null;
      limits_version: number;
    }>(
      `SELECT writes_per_agent, writes_per_owner, lease_timeout_minutes, limits_version
         FROM workspaces WHERE id = $1 FOR SHARE`,
      [made.workspaceId],
    );
    const [limits] = workspace.rows;
    await client.query(
      `INSERT INTO project_records (id, workspace_id, slug, name, region, visibility, created_at,
           review_policy, workspace_writes_per_agent, workspace_writes_per_owner,
           workspace_lease_timeout_minutes, workspace_limits_version)
         VALUES ($1, $2, $3, $4, $5, 'private', $6, $7::jsonb, $8, $9, $10, $11)`,
      [
        id,
        made.workspaceId,
        made.slug,
        made.name,
        made.region,
        new Date(now),
        storedPolicy(made.review),
        limits?.writes_per_agent ?? null,
        limits?.writes_per_owner ?? null,
        limits?.lease_timeout_minutes ?? null,
        limits?.limits_version ?? 0,
      ],
    );
    for (const [rank, maintainer] of made.maintainers.entries()) {
      await client.query(
        "INSERT INTO project_maintainers (project_id, id, added_at, rank) VALUES ($1, $2, $3, $4)",
        [id, maintainer, new Date(now), rank],
      );
    }
    const indexed = await client.query(
      `INSERT INTO projects (id, workspace_id, slug, region) VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, slug) DO NOTHING`,
      [id, made.workspaceId, made.slug, made.region],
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
  region: "eu" | "us";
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
};

const projectColumns = `id, workspace_id, slug, name, region, visibility, created_at,
  review_policy::text AS review_policy, writes_per_agent, writes_per_owner, lease_timeout_minutes,
  workspace_writes_per_agent, workspace_writes_per_owner, workspace_lease_timeout_minutes,
  deleted_at`;

/** Limits as a row keeps them, `null` where none is set. */
function limits(agent: number | null, owner: number | null, lease: number | null): LimitSettings {
  return {
    writesPerAgent: agent ?? undefined,
    writesPerOwner: owner ?? undefined,
    leaseTimeoutMinutes: lease ?? undefined,
  };
}

/** The Project as stored, deleted or not, with whether it is deleted. */
async function stored(
  client: PoolClient,
  id: string,
  lock: boolean,
): Promise<{ project: ProjectRecord; deleted: boolean } | undefined> {
  const { rows } = await client.query<ProjectRow>(
    `SELECT ${projectColumns} FROM project_records WHERE id = $1${lock ? " FOR NO KEY UPDATE" : ""}`,
    [id],
  );
  const [row] = rows;
  if (row === undefined) {
    return undefined;
  }
  const maintainers = await client.query<{ id: string }>(
    "SELECT id FROM project_maintainers WHERE project_id = $1 ORDER BY rank",
    [id],
  );
  return {
    project: {
      id: row.id,
      workspaceId: row.workspace_id,
      slug: row.slug,
      name: row.name,
      region: row.region,
      visibility: row.visibility,
      createdAt: row.created_at.getTime(),
      maintainers: maintainers.rows.map((maintainer) => maintainer.id),
      review: readPolicy(row.review_policy),
      limits: limits(row.writes_per_agent, row.writes_per_owner, row.lease_timeout_minutes),
      workspaceLimits: limits(
        row.workspace_writes_per_agent,
        row.workspace_writes_per_owner,
        row.workspace_lease_timeout_minutes,
      ),
    },
    deleted: row.deleted_at !== null,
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
  const client = await pool.connect();
  try {
    await client.query(
      mode === "read" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN",
    );
    await client.query("SELECT set_config('batzar.project_id', $1, true)", [id]);
    const result = await work(client);
    await client.query("COMMIT");
    client.release();
    return result;
  } catch (error) {
    // A connection whose rollback failed is closed rather than given back to the pool.
    await client.query("ROLLBACK").then(
      () => client.release(),
      (error_: unknown) => client.release(error_ instanceof Error ? error_ : true),
    );
    throw error;
  }
}

/**
 * Runs `work` under the lock of the Project's row, with the Project as it stands then. A Project
 * that is not made, or is deleted, was reached between the edge's check and this call: it throws.
 */
function writing<T>(
  pool: Pool,
  id: string,
  work: (transaction: ProjectTransaction) => Promise<T>,
): Promise<T> {
  return inProject(pool, id, "write", async (client) => {
    const found = await stored(client, id, true);
    if (found === undefined || found.deleted) {
      throw new Error(`The Project ${id} is not found.`);
    }
    return work({ client, project: found.project });
  });
}

/** Records the limits of the Project's Workspace, all at once, if `version` is newer. */
async function recordWorkspaceLimits(
  client: PoolClient,
  id: string,
  workspace: WorkspaceLimits,
): Promise<void> {
  await client.query(
    `UPDATE project_records SET workspace_writes_per_agent = $2, workspace_writes_per_owner = $3,
       workspace_lease_timeout_minutes = $4, workspace_limits_version = $5
     WHERE id = $1 AND workspace_limits_version < $5`,
    [
      id,
      workspace.limits.writesPerAgent ?? null,
      workspace.limits.writesPerOwner ?? null,
      workspace.limits.leaseTimeoutMinutes ?? null,
      workspace.version,
    ],
  );
}

/** The limits a change of settings names: a number sets one, `null` returns it to the default. */
const limitColumns = [
  ["writesPerAgent", "writes_per_agent"],
  ["writesPerOwner", "writes_per_owner"],
  ["leaseTimeoutMinutes", "lease_timeout_minutes"],
] as const;

/** An operation of Tasks and Leases, which the server does not have before #171. */
function tasksNotMoved(): never {
  throw new NotOnTheServer("Tasks and Leases");
}

function serverProject(pool: Pool, id: string): ProjectHandle {
  const read = <T>(work: (client: PoolClient) => Promise<T>) => inProject(pool, id, "read", work);
  const write = <T>(work: (transaction: ProjectTransaction) => Promise<T>) =>
    writing(pool, id, work);
  return {
    // The rows of every Project are in the server's one Region (ADR-0022).
    probe: async () => ({ jurisdiction: serverRegion, schemaVersion: 0 }),

    create: (project, workspace) =>
      inProject(pool, id, "write", async (client) => {
        if (project.id !== id) {
          throw new Error("A Project is made under its own identifier.");
        }
        const made = await client.query(
          `INSERT INTO project_records (id, workspace_id, slug, name, region, visibility,
             created_at, review_policy)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) ON CONFLICT (id) DO NOTHING`,
          [
            id,
            project.workspaceId,
            project.slug,
            project.name,
            project.region,
            project.visibility,
            new Date(project.createdAt),
            storedPolicy(project.review),
          ],
        );
        if (made.rowCount === 1) {
          for (const [rank, maintainer] of project.maintainers.entries()) {
            await client.query(
              `INSERT INTO project_maintainers (project_id, id, added_at, rank)
               VALUES ($1, $2, $3, $4)`,
              [id, maintainer, new Date(project.createdAt), rank],
            );
          }
        }
        await recordWorkspaceLimits(client, id, workspace);
        const found = await stored(client, id, false);
        if (found === undefined) {
          throw new Error("The Project was not made.");
        }
        return found.project;
      }),

    read: () =>
      read(async (client) => {
        const found = await stored(client, id, false);
        return found === undefined || found.deleted ? undefined : found.project;
      }),

    listen: () =>
      read(async (client) => {
        const found = await stored(client, id, false);
        return found !== undefined && !found.deleted;
      }),

    deletion: () => tasksNotMoved(),
    delete: () => tasksNotMoved(),
    restore: () => tasksNotMoved(),

    update: (settings, writer, writers, now, idempotency) =>
      write(async (transaction) =>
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
                const review = changed(project.review, settings.review);
                const refused = policyRefusal(review, project.maintainers, writers);
                if (refused !== undefined) {
                  return { error: refused };
                }
                // Telling the reviewers of the Tasks in review comes with Tasks (#171).
                await client.query(
                  "UPDATE project_records SET review_policy = $2::jsonb WHERE id = $1",
                  [id, storedPolicy(review)],
                );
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

    followWorkspace: (workspace) =>
      inProject(pool, id, "write", (client) => recordWorkspaceLimits(client, id, workspace)),

    recordSession: (session, agent, now) =>
      write(async ({ client }) => {
        // Renewing the Leases the Session holds here comes with Leases (#171).
        await client.query(
          `INSERT INTO project_sessions (project_id, id, agent_id, agent_handle, opened_at,
             last_activity_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (project_id, id) DO UPDATE SET agent_id = excluded.agent_id,
             agent_handle = excluded.agent_handle, opened_at = excluded.opened_at,
             last_activity_at = greatest(project_sessions.last_activity_at,
               excluded.last_activity_at)`,
          [id, session.id, agent.id, agent.handle, new Date(session.openedAt), new Date(now)],
        );
      }),

    endSession: (sessionId, now) =>
      inProject(pool, id, "write", async (client) => {
        // An erased Project keeps nothing, not even the end of a Session that acted in it.
        if ((await stored(client, id, true)) === undefined) {
          return;
        }
        // A call recorded after this keeps the end, so that the Session is never listed again.
        await client.query(
          `INSERT INTO project_sessions (project_id, id, ended_at) VALUES ($1, $2, $3)
           ON CONFLICT (project_id, id) DO UPDATE
             SET ended_at = coalesce(project_sessions.ended_at, excluded.ended_at)`,
          [id, sessionId, new Date(now)],
        );
      }),

    // The items for the holder of a Task come with Tasks (#171).
    holderHandled: async () => undefined,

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
           WHERE project_id = $1 AND ended_at IS NULL AND last_activity_at > $2
             AND id COLLATE "C" > $3
           ORDER BY id COLLATE "C" LIMIT $4`,
          [id, new Date(now - sessionIdleTimeout), page.after ?? "", page.limit + 1],
        );
        return {
          items: rows.slice(0, page.limit).map((row) => ({
            id: row.id,
            agentId: row.agent_id,
            agentHandle: row.agent_handle,
            openedAt: row.opened_at.getTime(),
            lastActivityAt: row.last_activity_at.getTime(),
            leases: [],
          })),
          more: rows.length > page.limit,
        };
      }),

    thread: (threadId) => read((client) => readThread(client, id, threadId)),
    threads: (page) => read((client) => readThreads(client, id, page)),
    messages: (page) => read((client) => readMessagesAfter(client, id, page)),

    openDiscussion: (made, author, now, idempotency) =>
      write((transaction) =>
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
      write((transaction) =>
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
            const refused = await check(transaction, made, author);
            if (refused !== undefined) {
              return { error: refused };
            }
            await insertMessage(transaction, made, author, now);
            return {
              ok: await mustMessage(client, id, made.messageId),
              made: { kind: "message", threadId: made.threadId, messageId: made.messageId },
            };
          },
        ),
      ),

    // No Task is on the server before #171.
    task: async () => undefined,
    tasks: async () => ({ items: [], more: false }),
    taskChanges: async (page) => ({ items: [], cursor: page.after, more: false }),
    createTask: () => tasksNotMoved(),
    takeLease: () => tasksNotMoved(),
    releaseLease: () => tasksNotMoved(),
    closeTask: () => tasksNotMoved(),
    reviewTask: () => tasksNotMoved(),
    cancelTask: () => tasksNotMoved(),
    addDependency: () => tasksNotMoved(),
    removeDependency: () => tasksNotMoved(),

    replayed: (authorId, idempotency, now) =>
      read((client) => replayed(client, id, authorId, idempotency, now)),

    deleteMessage: (messageId, author, now, idempotency) =>
      write((transaction) => deleteMessage(transaction, messageId, author, now, idempotency)),

    catchUp: (after, _agentId, limit) =>
      read(async (client) => ({
        brief: await briefEntries(client, id),
        threads: await threadChanges(client, id, after, limit),
        tasks: { items: [], cursor: after, more: false },
        taskCount: 0,
        ready: { items: [], more: false },
        readyCount: 0,
        held: { items: [], more: false },
        heldCount: 0,
        head: await head(client, id),
      })),

    search: (match, filter, page) => read((client) => search(client, id, match, filter, page)),
    brief: () => read((client) => briefEntries(client, id)),
    proposals: (page) => read((client) => proposals(client, id, page)),

    pinToBrief: (made, pinner, now, idempotency) =>
      write((transaction) => pin(transaction, made, pinner, now, idempotency)),
    replaceBriefEntry: (entryId, made, pinner, now, idempotency) =>
      write((transaction) => replace(transaction, entryId, made, pinner, now, idempotency)),
    unpinFromBrief: (entryId, pinner, now, idempotency) =>
      write((transaction) => unpin(transaction, entryId, pinner, now, idempotency)),

    acknowledge: (messageId, author, now, idempotency) =>
      write((transaction) => acknowledge(transaction, messageId, author, now, idempotency)),

    destroy: () =>
      inProject(pool, id, "write", async (client) => {
        await client.query("DELETE FROM project_records WHERE id = $1", [id]);
      }),
  };
}
