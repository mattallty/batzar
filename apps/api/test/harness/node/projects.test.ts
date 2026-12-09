import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { newId } from "../../../src/ids.ts";
import { noReview } from "../../../src/project/review-policy.ts";
import type { ProjectHandle, ProjectStore } from "../../../src/project/store.ts";
import type { Author, MessageContent } from "../../../src/project/threads.ts";
import { serverProjects } from "../../../src/server/projects.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// The Projects of the server (src/server/projects.ts), where what the API answers does not show
// it: row-level security keeping a Project's rows from a query of another, and the lock that has
// the writes of one Project take turns while those of two Projects never wait on each other
// (ADR-0022). The store connects as the API does, in the role `batzar_api`, which row-level
// security binds; the test's own connection is a superuser's, which it does not.

let admin: pg.Pool;
let api: pg.Pool;
let store: ProjectStore;

beforeAll(() => {
  admin = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 4 });
  api = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 8, options: "-c role=batzar_api" });
  store = serverProjects(api);
});

afterAll(async () => {
  await api.end();
  await admin.end();
});

const start = Date.parse("2026-12-01T09:00:00.000Z");
let slugs = 0;

function author(): Author {
  return {
    id: newId("agt", start),
    ownerId: newId("own", start),
    handle: "tester",
    sessionId: undefined,
  };
}

function note(body: string): MessageContent {
  return { type: "note", body, links: [], to: [], ackRequired: false };
}

/** A new Workspace, as the account tables hold it. */
async function workspace(): Promise<string> {
  const id = newId("ws", start);
  await admin.query("INSERT INTO workspaces (id, name, slug, created_at) VALUES ($1, $2, $3, $4)", [
    id,
    "Stored",
    id.toLowerCase().replace("_", "-"),
    new Date(start),
  ]);
  return id;
}

async function made(
  key?: string,
  maintainers: ReadonlyArray<string> = [],
): Promise<{ id: string; handle: ProjectHandle; workspaceId: string }> {
  return madeIn(await workspace(), key, maintainers);
}

async function madeIn(
  workspaceId: string,
  key?: string,
  maintainers: ReadonlyArray<string> = [],
): Promise<{ id: string; handle: ProjectHandle; workspaceId: string }> {
  // A retry sends the same request: the same slug for one key.
  const slug = key ?? `stored-${String(++slugs)}`;
  const create = store.create;
  if (create === undefined) {
    throw new Error("The server makes a Project in one transaction.");
  }
  const result = await create(
    {
      workspaceId,
      slug,
      name: "Stored",
      region: "eu",
      maintainers,
      review: noReview,
    },
    "agt_maker",
    key === undefined ? undefined : { key, fingerprint: "same request" },
    start,
  );
  if (typeof result === "string") {
    throw new Error(`No Project made: ${result}.`);
  }
  return { id: result.project.id, handle: store.of(result.project.id), workspaceId };
}

async function discussed(handle: ProjectHandle, by: Author): Promise<string> {
  const threadId = newId("thr", start);
  const opened = await handle.openDiscussion(
    { threadId, messageId: newId("msg", start), title: "Which bundler?", content: note("Vite.") },
    by,
    start,
    undefined,
  );
  if ("error" in opened) {
    throw new Error(opened.error.code);
  }
  return threadId;
}

/** Runs `work` in a transaction of the role `batzar_api` that names the Project `projectId`, if any. */
async function asProject<T>(
  projectId: string | undefined,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await api.connect();
  try {
    await client.query("BEGIN");
    if (projectId !== undefined) {
      await client.query("SELECT set_config('batzar.project_id', $1, true)", [projectId]);
    }
    return await work(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

/** Whether a connection other than `holding` waits for a lock that `holding` holds. */
async function waitsForLock(holding: pg.PoolClient): Promise<boolean> {
  const { rows } = await holding.query<{ waiting: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))) AS waiting",
  );
  return rows[0]?.waiting === true;
}

describe("the rows of a Project on the server", () => {
  test("are out of reach of a query that omits its filter, in another Project or in none", async () => {
    const by = author();
    const mine = await made();
    const theirs = await made();
    const myThread = await discussed(mine.handle, by);
    await discussed(theirs.handle, by);

    const read = await asProject(mine.id, async (client) => ({
      threads: (await client.query<{ id: string }>("SELECT id FROM threads")).rows,
      messages: (await client.query<{ project_id: string }>("SELECT project_id FROM messages"))
        .rows,
      projects: (await client.query<{ id: string }>("SELECT id FROM project_records")).rows,
      updated: (await client.query("UPDATE threads SET title = 'Renamed'")).rowCount,
    }));
    expect(read.threads).toEqual([{ id: myThread }]);
    expect(read.messages).toEqual([{ project_id: mine.id }]);
    expect(read.projects).toEqual([{ id: mine.id }]);
    expect(read.updated).toBe(1);

    const none = await asProject(
      undefined,
      async (client) => (await client.query("SELECT id FROM threads")).rowCount,
    );
    expect(none).toBe(0);

    // A row written for another Project is refused, not hidden.
    await expect(
      asProject(mine.id, async (client) =>
        client.query("UPDATE threads SET project_id = $1", [theirs.id]),
      ),
    ).rejects.toThrow("row-level security");
  });
});

describe("the writes of a Project on the server", () => {
  test("made at once take consecutive positions, each once", async () => {
    const by = author();
    const { handle } = await made();
    const threadId = await discussed(handle, by);

    const written = await Promise.all(
      Array.from({ length: 12 }, async (_, each) =>
        handle.writeMessage(
          {
            threadId,
            messageId: newId("msg", start),
            content: note(String(each)),
            supersedes: undefined,
          },
          by,
          start,
          undefined,
        ),
      ),
    );

    expect(written.every((one) => "ok" in one)).toBe(true);
    const page = await handle.messages({ after: 0, limit: 50 });
    expect(page.items.map((message) => message.position)).toEqual(
      Array.from({ length: 13 }, (_, each) => each + 1),
    );
  });

  test("wait for a write of the same Project, and never for one of another", async () => {
    const by = author();
    const busy = await made();
    const free = await made();
    const busyThread = await discussed(busy.handle, by);
    const freeThread = await discussed(free.handle, by);

    const holding = await admin.connect();
    try {
      await holding.query("BEGIN");
      await holding.query("SELECT 1 FROM project_records WHERE id = $1 FOR NO KEY UPDATE", [
        busy.id,
      ]);

      const elsewhere = await free.handle.writeMessage(
        {
          threadId: freeThread,
          messageId: newId("msg", start),
          content: note("Free."),
          supersedes: undefined,
        },
        by,
        start,
        undefined,
      );
      expect("ok" in elsewhere).toBe(true);

      const queued = busy.handle.writeMessage(
        {
          threadId: busyThread,
          messageId: newId("msg", start),
          content: note("Waits."),
          supersedes: undefined,
        },
        by,
        start,
        undefined,
      );
      await expect.poll(async () => waitsForLock(holding)).toBe(true);
      await holding.query("COMMIT");
      expect("ok" in (await queued)).toBe(true);
    } finally {
      holding.release();
    }
  });
});

describe("a Project made on the server", () => {
  test("twice at once with one idempotency key is made once", async () => {
    const workspaceId = await workspace();
    const key = `retried-${String(++slugs)}`;

    const [first, second] = await Promise.all([madeIn(workspaceId, key), madeIn(workspaceId, key)]);

    expect(second.id).toBe(first.id);
    const { rows } = await admin.query<{ count: string }>(
      "SELECT count(*) FROM project_records WHERE workspace_id = $1",
      [workspaceId],
    );
    expect(rows[0]?.count).toBe("1");
  });
});

describe("a Session in a Project on the server", () => {
  test("recorded after its end stays ended", async () => {
    const { handle } = await made();
    const session = { id: newId("ssn", start), openedAt: start };

    await handle.endSession(session.id, start + 1000);
    await handle.recordSession(session, { id: newId("agt", start), handle: "late" }, start + 2000);

    expect(
      (await handle.activeSessions(start + 3000, { after: undefined, limit: 10 })).items,
    ).toEqual([]);
  });
});

/** An Agent the Directory knows, whose Inbox a Message may reach. */
async function registered(): Promise<Author> {
  const by = author();
  await admin.query("INSERT INTO identifiers (id, region) VALUES ($1, 'eu')", [by.id]);
  return by;
}

/** Whether the item of the Message `messageId` in the Inbox of `recipient` is handled. */
async function handled(recipient: string, messageId: string): Promise<boolean | undefined> {
  const { rows } = await admin.query<{ handled: boolean }>(
    "SELECT handled_at IS NOT NULL AS handled FROM inbox_items WHERE recipient_id = $1 AND key = $2",
    [recipient, `message:${messageId}`],
  );
  return rows[0]?.handled;
}

describe("a reply on the server (ADR-0023)", () => {
  test("from an addressee settles their item for the Message it answers, and reaches its Author", async () => {
    const asker = await registered();
    const answerer = await registered();
    const { handle } = await made();
    const threadId = newId("thr", start);
    const questionId = newId("msg", start);
    await handle.openDiscussion(
      {
        threadId,
        messageId: questionId,
        title: "Which bundler?",
        content: { ...note("Vite or Rollup?"), type: "question", to: [answerer.id] },
      },
      asker,
      start,
      undefined,
    );
    expect(await handled(answerer.id, questionId)).toBe(false);

    const replyId = newId("msg", start);
    await handle.writeMessage(
      {
        threadId,
        messageId: replyId,
        content: note("Vite."),
        supersedes: undefined,
        repliesTo: questionId,
      },
      answerer,
      start,
      undefined,
    );

    expect(await handled(answerer.id, questionId)).toBe(true);
    expect(await handled(asker.id, replyId)).toBe(false);
  });
});

describe("a catch-up on the server (ADR-0023)", () => {
  test("tells a Maintainer how many proposals wait, and lists the latest changed Thread first", async () => {
    const maintainer = author();
    const other = author();
    const { handle } = await made(undefined, [maintainer.id]);
    const older = await discussed(handle, other);
    const decided = newId("thr", start);
    await handle.openDiscussion(
      {
        threadId: decided,
        messageId: newId("msg", start),
        title: "Bundler",
        content: { ...note("We use Vite."), type: "decision" },
      },
      other,
      start,
      undefined,
    );
    await handle.writeMessage(
      {
        threadId: older,
        messageId: newId("msg", start),
        content: note("Again."),
        supersedes: undefined,
      },
      other,
      start,
      undefined,
    );

    const mine = await handle.catchUp(0, maintainer.id, 20, start);
    expect(mine.proposalsWaiting).toBe(1);
    expect(mine.threads.items.map(({ thread }) => thread.id)).toEqual([older, decided]);
    expect((await handle.catchUp(0, other.id, 20, start)).proposalsWaiting).toBeUndefined();
  });
});
