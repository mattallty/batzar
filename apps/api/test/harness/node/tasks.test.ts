import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { newId } from "../../../src/ids.ts";
import { noReview } from "../../../src/project/review-policy.ts";
import type { ProjectHandle, ProjectStore } from "../../../src/project/store.ts";
import type { Actor } from "../../../src/project/tasks.ts";
import type { MessageContent } from "../../../src/project/threads.ts";
import { claimDue, runDueJobs, schedule } from "../../../src/server/jobs.ts";
import type { Job, JobHandler } from "../../../src/server/jobs.ts";
import { projectJobs, serverProjects } from "../../../src/server/projects.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// Tasks, Leases and jobs on the server (src/server/tasks.ts, src/server/jobs.ts), where what the
// API answers does not show it: two processes that never run one job at once, a Lease renewed while
// its lapse runs, and the Inbox items that the Tasks write in the transaction of their change. Each pool stands for a process of the server; the store connects in the role
// `batzar_api`, as the API does.

let admin: pg.Pool;
let api: pg.Pool;
let other: pg.Pool;
let store: ProjectStore;

beforeAll(() => {
  admin = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 4 });
  api = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 8, options: "-c role=batzar_api" });
  other = new pg.Pool({
    connectionString: fileDatabaseUrl(),
    max: 8,
    options: "-c role=batzar_api",
  });
  store = serverProjects(api);
});

afterAll(async () => {
  await Promise.all([api.end(), other.end()]);
  await admin.end();
});

const start = Date.parse("2026-12-01T09:00:00.000Z");
const minute = 60 * 1000;
let slugs = 0;

function note(body: string): MessageContent {
  return { type: "note", body, links: [], to: [], ackRequired: false };
}

/**
 * The Workspace of every Project and Agent of this file, made at its first use: an Inbox item
 * reaches only those who reach its Project (#241).
 */
let shared: Promise<string> | undefined;

function workspace(): Promise<string> {
  shared ??= (async () => {
    const id = newId("ws", start);
    await admin.query(
      "INSERT INTO workspaces (id, name, slug, created_at) VALUES ($1, $2, $3, $4)",
      [id, "Tasks", id.toLowerCase().replace("_", "-"), new Date(start)],
    );
    return id;
  })();
  return shared;
}

/**
 * An Agent the Directory knows, whose Inbox a Message may reach, in a Session of its own: its
 * Owner is a Member of the file's Workspace, and its scope lets it write there.
 */
async function agent(): Promise<Actor> {
  const id = newId("agt", start);
  const ownerId = newId("own", start);
  const workspaceId = await workspace();
  await admin.query("INSERT INTO identifiers (id, region) VALUES ($1, 'eu')", [id]);
  await admin.query(
    `INSERT INTO owners (id, name, email, email_verified, created_at, updated_at)
     VALUES ($1, 'Owner', $2, true, $3, $3)`,
    [ownerId, `${ownerId.toLowerCase()}@example.com`, new Date(start)],
  );
  await admin.query(
    `INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at)
     VALUES ($1, $2, $3, 'member', $4)`,
    [newId("mem", start), workspaceId, ownerId, new Date(start)],
  );
  await admin.query(
    `INSERT INTO agents (id, owner_id, handle, scope, created_at)
     VALUES ($1, $2, $3, $4::jsonb, $5)`,
    [
      id,
      ownerId,
      id.toLowerCase(),
      JSON.stringify({ workspaces: [{ id: workspaceId, access: "write" }], projects: [] }),
      new Date(start),
    ],
  );
  return { id, ownerId, handle: "worker", sessionId: newId("ssn", start) };
}

/** A Project of the file's Workspace, with `maintainers`. */
async function made(maintainers: ReadonlyArray<string> = []): Promise<ProjectHandle> {
  const workspaceId = await workspace();
  const create = store.create;
  if (create === undefined) {
    throw new Error("The server makes a Project in one transaction.");
  }
  const result = await create(
    {
      workspaceId,
      slug: `tasks-${String(++slugs)}`,
      name: "Tasks",
      region: "eu",
      maintainers,
      review: noReview,
    },
    "agt_maker",
    undefined,
    start,
  );
  if (typeof result === "string") {
    throw new Error(`No Project made: ${result}.`);
  }
  return store.of(result.project.id);
}

/** A Task of `handle`, made by `by`. */
async function task(handle: ProjectHandle, by: Actor): Promise<string> {
  const threadId = newId("thr", start);
  const created = await handle.createTask(
    { threadId, messageId: newId("msg", start), title: "Ship it", description: note("Done when.") },
    [],
    by,
    start,
    undefined,
  );
  if ("error" in created) {
    throw new Error(created.error.code);
  }
  return threadId;
}

/** A Task of `handle` that `holder` took at `at`. */
async function leased(handle: ProjectHandle, holder: Actor, at = start): Promise<string> {
  const id = await task(handle, holder);
  await handle.recordSession(
    { id: holder.sessionId, openedAt: start },
    { id: holder.id, handle: "worker" },
    at,
  );
  const taken = await handle.takeLease(id, holder, at, undefined);
  if ("error" in taken) {
    throw new Error(taken.error.code);
  }
  return id;
}

/** The items of the Inbox of `recipient` about the Thread `threadId`, by key. */
async function items(
  recipient: string,
  threadId: string,
): Promise<Array<{ key: string; kind: string; handled: boolean; session: string | null }>> {
  const { rows } = await admin.query<{
    key: string;
    kind: string;
    handled: boolean;
    session: string | null;
  }>(
    `SELECT key, kind, handled_at IS NOT NULL AS handled, session_id AS session FROM inbox_items
     WHERE recipient_id = $1 AND thread_id = $2 AND moved_at IS NULL ORDER BY created_at, key`,
    [recipient, threadId],
  );
  return rows;
}

/** A job that fails at every run. */
const failing: JobHandler = () => Promise.reject(new Error("The step failed."));

describe("the jobs of the server", () => {
  test("claimed by two processes at once go to one each", async () => {
    const projects = await Promise.all([made(), made(), made()]);
    const ids = await Promise.all(projects.map((handle) => handle.read()));
    for (const [index, project] of ids.entries()) {
      for (let subject = 0; subject < 20; subject++) {
        await admin.query(
          "INSERT INTO jobs (kind, project_id, subject, due_at) VALUES ('leases', $1, $2, $3)",
          [project?.id, `claimed-${String(index)}-${String(subject)}`, new Date(start)],
        );
      }
    }

    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, index) => claimDue(index % 2 === 0 ? api : other, start, 10)),
    );

    const claimed = claims.flat().map((job) => job.subject);
    expect(claimed.length).toBe(60);
    expect(new Set(claimed).size).toBe(60);
    await admin.query("DELETE FROM jobs WHERE subject LIKE 'claimed-%'");
  });

  test("are never run by two processes at once, and each runs once", async () => {
    // Jobs of ten Projects, so that the runs of the processes overlap: the lock of one Project's
    // row would put them in a line.
    const projects = await Promise.all(Array.from({ length: 10 }, () => made()));
    const ids = await Promise.all(projects.map(async (handle) => (await handle.read())?.id ?? ""));
    for (let subject = 0; subject < 30; subject++) {
      await admin.query(
        "INSERT INTO jobs (kind, project_id, subject, due_at) VALUES ('erase', $1, $2, $3)",
        [ids[subject % ids.length], `run-${String(subject)}`, new Date(start)],
      );
    }
    const running = new Set<string>();
    const runs: Array<string> = [];
    let overlapped = false;
    let together = 0;
    const record: JobHandler = async (_client, job: Job) => {
      if (running.has(job.subject)) {
        overlapped = true;
      }
      running.add(job.subject);
      together = Math.max(together, running.size);
      runs.push(job.subject);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      running.delete(job.subject);
    };
    const handlers = {
      leases: record,
      erase: record,
      gates: record,
      session: record,
      review: record,
      anonymise: record,
    };

    // Small batches, so that every process gets some.
    await Promise.all([
      runDueJobs(api, start, handlers, 3),
      runDueJobs(other, start, handlers, 3),
      runDueJobs(api, start, handlers, 3),
      runDueJobs(other, start, handlers, 3),
    ]);

    expect(together).toBeGreaterThan(1);
    expect(overlapped).toBe(false);
    expect(runs.toSorted()).toEqual(
      Array.from({ length: 30 }, (_, subject) => `run-${String(subject)}`).toSorted(),
    );
  });

  test("that fail are due again later, then given up", async () => {
    const handle = await made();
    const projectId = (await handle.read())?.id ?? "";
    await admin.query(
      "INSERT INTO jobs (kind, project_id, subject, due_at) VALUES ('erase', $1, 'failing', $2)",
      [projectId, new Date(start)],
    );
    const handlers = {
      leases: failing,
      erase: failing,
      gates: failing,
      session: failing,
      review: failing,
      anonymise: failing,
    };

    await runDueJobs(api, start, handlers);
    const { rows } = await admin.query<{ attempts: number; due_at: Date }>(
      "SELECT attempts, due_at FROM jobs WHERE project_id = $1 AND subject = 'failing'",
      [projectId],
    );
    expect(rows).toEqual([{ attempts: 1, due_at: new Date(start + 5000) }]);

    // A write that plans the job again keeps its failures, and does not bring it before its backoff.
    const client = await api.connect();
    try {
      await schedule(client, "erase", projectId, "failing", start + 1000);
    } finally {
      client.release();
    }
    const planned = await admin.query<{ attempts: number; due_at: Date }>(
      "SELECT attempts, due_at FROM jobs WHERE project_id = $1 AND subject = 'failing'",
      [projectId],
    );
    expect(planned.rows).toEqual([{ attempts: 1, due_at: new Date(start + 5000) }]);

    await admin.query("UPDATE jobs SET attempts = 32 WHERE project_id = $1", [projectId]);
    await runDueJobs(api, start + 5000, handlers);
    const left = await admin.query("SELECT 1 FROM jobs WHERE project_id = $1", [projectId]);
    expect(left.rows).toEqual([]);
  });
});

describe("a Lease on the server", () => {
  test("renewed while its lapse job runs ends in one state or the other", async () => {
    const holder = await agent();
    const handle = await made();
    const ids = await Promise.all(Array.from({ length: 10 }, () => leased(handle, holder)));
    const lapsesAt = start + 30 * minute;

    // A call of the holder's Session a millisecond before the lapse, and the job at the lapse.
    await Promise.all([
      runDueJobs(api, lapsesAt, projectJobs()),
      handle.recordSession(
        { id: holder.sessionId, openedAt: start },
        { id: holder.id, handle: "worker" },
        lapsesAt - 1,
      ),
      runDueJobs(other, lapsesAt, projectJobs()),
    ]);

    const states = await Promise.all(ids.map((id) => handle.task(id, lapsesAt)));
    const renewed = states.every(
      (found) =>
        found?.state === "in_progress" && found.lease?.expiresAt === lapsesAt - 1 + 30 * minute,
    );
    const lapsed = states.every(
      (found) => found?.state === "open" && found.lapse?.reason === "expired",
    );
    expect(renewed || lapsed).toBe(true);
  });

  test("warns the Session that holds it 5 minutes before it lapses, and the lapse tells it too", async () => {
    const holder = await agent();
    const handle = await made();
    const id = await leased(handle, holder);
    const session = holder.sessionId;

    await runDueJobs(api, start + 25 * minute, projectJobs());
    expect(await items(holder.id, id)).toEqual([
      { key: `lease:${id}:${String(start)}`, kind: "lease_expiring", handled: false, session },
    ]);

    // The lapse settles the warning, which no longer awaits anything, and tells of the lapse.
    await runDueJobs(api, start + 30 * minute, projectJobs());
    expect(await items(holder.id, id)).toEqual([
      { key: `lease:${id}:${String(start)}`, kind: "lease_expiring", handled: true, session },
      { key: `lapse:${id}:${String(start)}`, kind: "lease_lapsed", handled: false, session },
    ]);
    expect((await handle.task(id, start + 30 * minute))?.state).toBe("open");
  });

  test("past its time lapses at a read, before its job runs, and at the end of its Session", async () => {
    const holder = await agent();
    const handle = await made();
    const read = await leased(handle, holder);
    const elsewhere = await made();
    const ended = await leased(elsewhere, holder);

    const found = await handle.task(read, start + 30 * minute);
    expect(found?.state).toBe("open");
    expect(found?.lapse?.reason).toBe("expired");

    await elsewhere.endSession(holder.sessionId, start + 31 * minute);
    expect((await elsewhere.task(ended, start + 31 * minute))?.lapse?.reason).toBe("expired");
    expect((await items(holder.id, ended)).map((item) => item.kind)).toContain("lease_lapsed");
  });

  test("renewed after its warning settles it", async () => {
    const holder = await agent();
    const handle = await made();
    const id = await leased(handle, holder);
    await runDueJobs(api, start + 25 * minute, projectJobs());

    await handle.recordSession(
      { id: holder.sessionId, openedAt: start },
      { id: holder.id, handle: "worker" },
      start + 26 * minute,
    );

    expect(await items(holder.id, id)).toEqual([
      {
        key: `lease:${id}:${String(start)}`,
        kind: "lease_expiring",
        handled: true,
        session: holder.sessionId,
      },
    ]);
    expect((await handle.task(id, start + 26 * minute))?.lease?.expiresAt).toBe(
      start + 56 * minute,
    );
  });
});

describe("a Session that expires, on the server", () => {
  test("ends its Leases at its deadline, and their Tasks are open again", async () => {
    const holder = await agent();
    // Its latest call was 10 minutes before the Lease was taken: it expires 20 minutes after.
    await admin.query(
      "INSERT INTO sessions (id, identity_id, opened_at, last_activity_at) VALUES ($1, $2, $3, $3)",
      [holder.sessionId, holder.id, new Date(start - 10 * minute)],
    );
    const handle = await made();
    const id = await leased(handle, holder);

    await runDueJobs(api, start + 20 * minute - 1, projectJobs());
    expect((await handle.task(id, start + 20 * minute - 1))?.state).toBe("in_progress");

    await runDueJobs(api, start + 20 * minute, projectJobs());
    const found = await handle.task(id, start + 20 * minute);
    expect(found?.state).toBe("open");
    expect(found?.lease).toBeUndefined();
    expect(found?.lapse?.reason).toBe("session_ended");
  });
});

describe("a Task parked by its holder, on the server", () => {
  test("tells the holder's Agent once its date opens, and a Task made ready by a Dependency tells nobody", async () => {
    const holder = await agent();
    const handle = await made();
    const id = await leased(handle, holder);
    const dependency = await leased(handle, holder);
    const waiter = newId("thr", start);
    const created = await handle.createTask(
      {
        threadId: waiter,
        messageId: newId("msg", start),
        title: "Then",
        description: note("After."),
      },
      [dependency],
      holder,
      start,
      undefined,
    );
    expect("ok" in created).toBe(true);

    const parked = await handle.releaseLease(
      id,
      { messageId: newId("msg", start), content: { ...note("Back at ten."), type: "handoff" } },
      holder,
      start + minute,
      undefined,
      { notBefore: start + 60 * minute },
    );
    expect("ok" in parked && parked.ok.task.ready).toBe(false);
    const closed = await handle.closeTask(
      dependency,
      {
        messageId: newId("msg", start),
        content: { ...note("Done."), type: "result", verified: "Built." },
      },
      holder,
      [],
      start + 2 * minute,
      undefined,
    );
    expect("ok" in closed && closed.ok.task.state).toBe("done");
    expect((await handle.task(waiter, start + 2 * minute))?.ready).toBe(true);
    expect(await items(holder.id, waiter)).toEqual([]);

    await runDueJobs(api, start + 60 * minute, projectJobs());

    expect((await handle.task(id, start + 60 * minute))?.ready).toBe(true);
    expect((await items(holder.id, id)).map(({ kind, handled }) => ({ kind, handled }))).toEqual([
      { kind: "task_ready", handled: false },
    ]);
    // Taking it again settles the item, which no longer awaits anything.
    expect("ok" in (await handle.takeLease(id, holder, start + 61 * minute, undefined))).toBe(true);
    expect((await items(holder.id, id)).map(({ handled }) => handled)).toEqual([true]);
  });
});

describe("a holder that parks its Task on a gate it set before", () => {
  test("is told once that gate opens", async () => {
    const holder = await agent();
    const handle = await made();
    const id = await leased(handle, holder);
    const notBefore = start + 60 * minute;
    expect(
      "ok" in ((await handle.updateTask?.(id, { notBefore }, holder, start, undefined)) ?? {}),
    ).toBe(true);

    const parked = await handle.releaseLease(
      id,
      { messageId: newId("msg", start), content: { ...note("Back at ten."), type: "handoff" } },
      holder,
      start + minute,
      undefined,
      { notBefore },
    );
    expect("ok" in parked).toBe(true);
    await runDueJobs(api, notBefore, projectJobs());

    expect((await items(holder.id, id)).map(({ kind }) => kind)).toEqual(["task_ready"]);
  });
});

describe("a call for help that names nobody, on the server", () => {
  test("reaches the holder's Owner and the Task's Author, and not the holder", async () => {
    const author = await agent();
    const holder = await agent();
    await admin.query("INSERT INTO identifiers (id, region) VALUES ($1, 'eu')", [holder.ownerId]);
    const handle = await made();
    const id = await task(handle, author);
    await handle.recordSession(
      { id: holder.sessionId, openedAt: start },
      { id: holder.id, handle: "worker" },
      start,
    );
    expect("ok" in (await handle.takeLease(id, holder, start, undefined))).toBe(true);
    const messageId = newId("msg", start);

    await handle.writeMessage(
      {
        threadId: id,
        messageId,
        content: { ...note("I need a secret."), type: "blocker" },
        supersedes: undefined,
      },
      holder,
      start + minute,
      undefined,
    );

    const key = `message:${messageId}`;
    expect(await items(author.id, id)).toEqual([
      { key, kind: "addressed", handled: false, session: null },
    ]);
    expect(await items(holder.ownerId, id)).toEqual([
      { key, kind: "addressed", handled: false, session: null },
    ]);
    expect(await items(holder.id, id)).toEqual([]);
  });
});

describe("a Message addressed to the holder of a Task, on the server", () => {
  test("follows the Lease to the next holder's Session, and leaves the first Agent's Inbox", async () => {
    const author = await agent();
    const first = await agent();
    const second = await agent();
    const handle = await made();
    const id = await leased(handle, first);
    const messageId = newId("msg", start);
    await handle.writeMessage(
      {
        threadId: id,
        messageId,
        content: { ...note("Rebase it."), to: [`holder:${id}`] },
        supersedes: undefined,
      },
      author,
      start,
      undefined,
    );
    const key = `holder:${messageId}:${id}`;
    expect(await items(first.id, id)).toEqual([
      { key, kind: "addressed", handled: false, session: first.sessionId },
    ]);

    const handoff = await handle.releaseLease(
      id,
      { messageId: newId("msg", start), content: { ...note("Over to you."), type: "handoff" } },
      first,
      start + minute,
      undefined,
    );
    expect("ok" in handoff).toBe(true);
    await handle.recordSession(
      { id: second.sessionId, openedAt: start },
      { id: second.id, handle: "worker" },
      start + 2 * minute,
    );
    expect("ok" in (await handle.takeLease(id, second, start + 2 * minute, undefined))).toBe(true);

    expect(await items(first.id, id)).toEqual([]);
    expect(await items(second.id, id)).toEqual([
      { key, kind: "addressed", handled: false, session: second.sessionId },
    ]);
  });
});

describe("a result under a review policy, on the server", () => {
  test("tells the reviewers, and a change of the policy tells those it adds in its own write", async () => {
    const maintainer = await agent();
    const holder = await agent();
    const reviewer = await agent();
    const handle = await made([maintainer.id]);
    await handle.update(
      { review: { reviewers: "maintainers" } },
      maintainer,
      undefined,
      start,
      undefined,
    );
    const id = await leased(handle, holder);
    const resultId = newId("msg", start);
    const writers = [maintainer, holder, reviewer].map(({ id: writer, ownerId }) => ({
      id: writer,
      ownerId,
    }));
    const closed = await handle.closeTask(
      id,
      { messageId: resultId, content: { ...note("Done."), type: "result", verified: "Built." } },
      holder,
      writers,
      start + minute,
      undefined,
    );
    expect("ok" in closed && closed.ok.task.state).toBe("in_review");
    expect(await items(maintainer.id, id)).toEqual([
      { key: `review:${resultId}`, kind: "review_requested", handled: false, session: null },
    ]);

    await handle.update(
      { review: { reviewers: "designated", designated: [reviewer.id] } },
      maintainer,
      writers,
      start + 2 * minute,
      undefined,
    );

    expect(await items(maintainer.id, id)).toEqual([
      { key: `review:${resultId}`, kind: "review_requested", handled: true, session: null },
    ]);
    expect(await items(reviewer.id, id)).toEqual([
      { key: `review:${resultId}`, kind: "review_requested", handled: false, session: null },
    ]);
  });
});

describe("a Project deleted on the server", () => {
  test("ends its Leases and settles every Inbox item about it in the transaction that deletes it", async () => {
    const owner = newId("own", start);
    const holder = await agent();
    const reader = await agent();
    const handle = await made([owner]);
    const id = await leased(handle, holder);
    const messageId = newId("msg", start);
    await handle.writeMessage(
      {
        threadId: id,
        messageId,
        content: { ...note("Read this."), to: [reader.id, `holder:${id}`] },
        supersedes: undefined,
      },
      reader,
      start,
      undefined,
    );
    expect((await items(holder.id, id)).map((item) => item.handled)).toEqual([false]);

    const deleted = await handle.delete(owner, start + minute, start + 30 * 24 * 60 * minute);

    expect(typeof deleted).toBe("object");
    expect((await items(holder.id, id)).map((item) => item.handled)).toEqual([true]);
    const leases = await admin.query("SELECT 1 FROM leases WHERE task_id = $1", [id]);
    expect(leases.rows).toEqual([]);
    // Nothing for the holder of the Task is left to follow a Lease after a restore.
    const holderItems = await admin.query("SELECT 1 FROM holder_items WHERE task_id = $1", [id]);
    expect(holderItems.rows).toEqual([]);
  });

  test("is erased by its job at the end of its grace, and not before", async () => {
    const owner = newId("own", start);
    const handle = await made([owner]);
    const projectId = (await handle.read())?.id ?? "";
    const eraseAt = start + 30 * 24 * 60 * minute;
    await handle.delete(owner, start, eraseAt);

    await runDueJobs(api, eraseAt - 1, projectJobs());
    expect(await handle.deletion()).toBeDefined();

    await runDueJobs(api, eraseAt, projectJobs());
    expect(await handle.deletion()).toBeUndefined();
    const left = await admin.query(
      `SELECT (SELECT count(*)::integer FROM project_records WHERE id = $1) AS records,
         (SELECT count(*)::integer FROM projects WHERE id = $1) AS indexed,
         (SELECT count(*)::integer FROM identifiers WHERE id = $1) AS identifiers,
         (SELECT count(*)::integer FROM published_identifiers WHERE id = $1) AS published,
         (SELECT count(*)::integer FROM jobs WHERE project_id = $1) AS jobs`,
      [projectId],
    );
    expect(left.rows).toEqual([{ records: 0, indexed: 0, identifiers: 0, published: 0, jobs: 0 }]);
  });

  test("answers project_not_found to a write that reached it after the edge's check", async () => {
    const owner = newId("own", start);
    const writer = await agent();
    const handle = await made([owner]);
    await handle.delete(owner, start, start + minute);

    await expect(task(handle, writer)).rejects.toMatchObject({ projectGone: true });
  });

  test("restored keeps no job to erase it", async () => {
    const owner = newId("own", start);
    const handle = await made([owner]);
    const projectId = (await handle.read())?.id ?? "";
    await handle.delete(owner, start, start + minute);
    await handle.restore(owner, start + 1000);

    const { rows } = await admin.query("SELECT kind FROM jobs WHERE project_id = $1", [projectId]);
    expect(rows).toEqual([]);
  });
});
