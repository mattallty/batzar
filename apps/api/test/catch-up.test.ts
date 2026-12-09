import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { clock } from "./harness/index.ts";

// Catch-up: where a Project stands, in one call, as an execution that lost its context asks it
// through the API (docs/spec.md, user stories 39, 40, 56, 61; ADR-0001, ADR-0009).

const Task = z.object({ id: z.string(), title: z.string(), state: z.string() });
const CatchUp = z.object({
  brief: z.array(
    z.object({ message_id: z.string(), body: z.string(), author_standing: z.string() }),
  ),
  changes: z.object({
    message_count: z.number(),
    thread_count: z.number(),
    threads: z.array(
      z.object({
        thread: z.object({ id: z.string(), kind: z.string(), title: z.string() }),
        opened: z.boolean(),
        message_count: z.number(),
        by_type: z.record(z.string(), z.number()),
        last_author_id: z.string(),
      }),
    ),
    messages_cursor: z.string().nullable(),
    task_count: z.number(),
    tasks: z.array(Task),
    tasks_cursor: z.string().nullable(),
  }),
  ready_tasks: z.object({
    count: z.number(),
    items: z.array(Task),
    next_page: z.string().nullable(),
  }),
  inbox: z.object({
    count: z.number(),
    items: z.array(z.object({ kind: z.string(), project_id: z.string(), thread_id: z.string() })),
    next_page: z.string().nullable(),
  }),
  leases: z.object({
    count: z.number(),
    this_session_count: z.number(),
    items: z.array(
      Task.extend({ lease: z.object({ session_id: z.string(), this_session: z.boolean() }) }),
    ),
  }),
  cursor: z.string(),
});

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function call(actor: Actor, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${actor.agent.accessToken}`);
  headers.set("batzar-session", actor.session);
  return fromAgent(path, { ...init, headers });
}

function post(actor: Actor, path: string, body: unknown = {}): Promise<Response> {
  return call(actor, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

let slugs = 0;

async function project(actor: Actor): Promise<string> {
  slugs++;
  const response = await post(actor, "/v1/projects", {
    name: "Catch-up",
    slug: `catch-up-${slugs}`,
    region: "eu",
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

async function discussion(
  actor: Actor,
  id: string,
  fields: { title?: string; type?: string; body?: string; to?: Array<string> } = {},
) {
  const response = await post(actor, `/v1/projects/${id}/discussions`, {
    title: "Which bundler for the website?",
    type: "question",
    body: "Vite or Rspack?",
    ...fields,
  });
  expect(response.status).toBe(201);
  return z
    .object({ id: z.string(), message: z.object({ id: z.string() }) })
    .parse(await response.json());
}

async function task(actor: Actor, id: string, title: string): Promise<string> {
  const response = await post(actor, `/v1/projects/${id}/tasks`, {
    title,
    description: "Done when it deploys.",
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

async function catchUp(actor: Actor, id: string, after?: string) {
  const query = after === undefined ? "" : `?after=${after}`;
  const response = await call(actor, `/v1/projects/${id}/catch-up${query}`);
  expect(response.status).toBe(200);
  return CatchUp.parse(await response.json());
}

describe("A catch-up", () => {
  test("tells a new execution the Brief, what was written, the ready Tasks, its Inbox and its Leases", async () => {
    const earlier = await execution(await claimedAgent());
    const colleague = await execution(await claimedAgent({ owner: earlier.agent.owner }));
    const id = await project(earlier);
    const decided = await discussion(earlier, id, {
      title: "Bundler",
      type: "decision",
      body: "We use Vite.",
    });
    expect(
      (await post(earlier, `/v1/projects/${id}/brief`, { message_id: decided.message.id })).status,
    ).toBe(201);
    const taken = await task(earlier, id, "Move the website to Astro 6");
    const ready = await task(earlier, id, "Write the release notes");
    expect((await post(earlier, `/v1/projects/${id}/tasks/${taken}/lease`)).status).toBe(200);
    const asked = await discussion(colleague, id, { to: [earlier.agent.agentId] });
    // An item about another Project stays out of this one's catch-up.
    const elsewhere = await project(colleague);
    await discussion(colleague, elsewhere, { to: [earlier.agent.agentId] });
    // Both Projects send the items their writes left due.
    await clock.runDue();

    const now = await execution(earlier.agent);
    const stands = await catchUp(now, id);

    expect(stands.brief.map((entry) => [entry.message_id, entry.body])).toEqual([
      [decided.message.id, "We use Vite."],
    ]);
    expect(stands.brief[0]?.author_standing).toBeDefined();
    expect(stands.changes.thread_count).toBe(4);
    expect(stands.changes.threads.map((change) => change.thread.id)).toEqual([
      asked.id,
      ready,
      taken,
      decided.id,
    ]);
    expect(stands.changes.threads[0]).toMatchObject({
      opened: true,
      message_count: 1,
      by_type: { question: 1 },
      last_author_id: colleague.agent.agentId,
    });
    expect(stands.changes.tasks.map((each) => each.id).sort()).toEqual([taken, ready].sort());
    expect(stands.ready_tasks).toEqual({
      count: 1,
      items: [expect.objectContaining({ id: ready })],
      next_page: null,
    });
    expect(stands.inbox).toEqual({
      count: 1,
      items: [expect.objectContaining({ kind: "addressed", project_id: id, thread_id: asked.id })],
      next_page: null,
    });
    // The Lease is the earlier Session's, not this one's (issue #115).
    expect(stands.leases.count).toBe(1);
    expect(stands.leases.this_session_count).toBe(0);
    expect(
      stands.leases.items.map((lease) => [
        lease.id,
        lease.lease.session_id,
        lease.lease.this_session,
      ]),
    ).toEqual([[taken, earlier.session, false]]);

    // The Inbox lists the items of one Project when asked.
    const listed = await call(now, `/v1/inbox?project_id=${elsewhere}`);
    const others = z
      .object({ items: z.array(z.object({ project_id: z.string() })) })
      .parse(await listed.json());
    expect(others.items.map((item) => item.project_id)).toEqual([elsewhere]);
    expect((await call(now, "/v1/inbox?project_id=nonsense")).status).toBe(404);
  });

  test("tells the Leases of its Session from those of its Agent's other Sessions", async () => {
    const agent = await claimedAgent();
    const first = await execution(agent);
    const second = await execution(agent);
    const id = await project(first);
    const tasks: Array<string> = [];
    for (const title of ["Alpha", "Beta", "Gamma"]) {
      tasks.push(await task(first, id, title));
    }
    const [alpha, beta, gamma] = tasks;
    expect((await post(first, `/v1/projects/${id}/tasks/${alpha ?? ""}/lease`)).status).toBe(200);
    expect((await post(second, `/v1/projects/${id}/tasks/${beta ?? ""}/lease`)).status).toBe(200);
    expect((await post(first, `/v1/projects/${id}/tasks/${gamma ?? ""}/lease`)).status).toBe(200);

    const held = async (actor: Actor) => {
      const { leases } = await catchUp(actor, id);
      return {
        count: leases.count,
        this_session_count: leases.this_session_count,
        items: leases.items.map((each) => [
          each.id,
          each.lease.session_id,
          each.lease.this_session,
        ]),
      };
    };
    // Each Session reads its own Leases first, then those of the other.
    expect(await held(first)).toEqual({
      count: 3,
      this_session_count: 2,
      items: [
        [alpha, first.session, true],
        [gamma, first.session, true],
        [beta, second.session, false],
      ],
    });
    expect(await held(second)).toEqual({
      count: 3,
      this_session_count: 1,
      items: [
        [beta, second.session, true],
        [alpha, first.session, false],
        [gamma, first.session, false],
      ],
    });
  });

  test("from its cursor counts only what came after, and reading moves nothing", async () => {
    const actor = await execution(await claimedAgent());
    const id = await project(actor);
    const first = await discussion(actor, id);
    const before = await catchUp(actor, id);
    expect(await catchUp(actor, id)).toEqual(before);
    expect((await catchUp(actor, id, before.cursor)).changes).toEqual({
      message_count: 0,
      thread_count: 0,
      threads: [],
      messages_cursor: null,
      task_count: 0,
      tasks: [],
      tasks_cursor: null,
    });

    expect(
      (
        await post(actor, `/v1/projects/${id}/threads/${first.id}/messages`, {
          type: "note",
          body: "Rspack builds faster here.",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await post(actor, `/v1/projects/${id}/threads/${first.id}/messages`, {
          type: "finding",
          body: "Rspack needs no plugin for the Markdown pages.",
        })
      ).status,
    ).toBe(201);
    const opened = await discussion(actor, id, { title: "Hosting" });
    const later = await catchUp(actor, id, before.cursor);
    expect(later.changes.message_count).toBe(3);
    expect(
      later.changes.threads.map((change) => [change.thread.id, change.opened, change.by_type]),
    ).toEqual([
      [opened.id, true, { question: 1 }],
      [first.id, false, { note: 1, finding: 1 }],
    ]);
    expect(later.cursor).not.toBe(before.cursor);
    expect((await catchUp(actor, id, later.cursor)).changes.message_count).toBe(0);
  });

  test("is bounded: past 20 of a part, it gives counts and where to read on", async () => {
    const actor = await execution(await claimedAgent());
    const id = await project(actor);
    const made: Array<string> = [];
    for (let each = 0; each < 22; each++) {
      made.push(await task(actor, id, `Task ${String(each)}`));
    }
    for (const taken of made) {
      expect((await post(actor, `/v1/projects/${id}/tasks/${taken}/lease`)).status).toBe(200);
    }
    for (let each = 0; each < 22; each++) {
      await task(actor, id, `Ready ${String(each)}`);
    }

    const stands = await catchUp(actor, id);
    expect(stands.changes.thread_count).toBe(44);
    expect(stands.changes.threads).toHaveLength(20);
    expect(stands.changes.task_count).toBe(44);
    expect(stands.changes.tasks).toHaveLength(20);
    expect(stands.leases.count).toBe(22);
    expect(stands.leases.items).toHaveLength(20);
    expect(stands.ready_tasks.count).toBe(22);
    expect(stands.ready_tasks.items).toHaveLength(20);

    const rest = await call(
      actor,
      `/v1/projects/${id}/tasks?ready=true&page_token=${stands.ready_tasks.next_page ?? ""}`,
    );
    expect(z.object({ items: z.array(Task) }).parse(await rest.json()).items).toHaveLength(2);
    // Read without a cursor, the latest changed Tasks come first, and the rest from the cursor
    // sent, the start (ADR-0023).
    const changed = await call(
      actor,
      `/v1/projects/${id}/task-changes?limit=100&after=${stands.changes.tasks_cursor ?? ""}`,
    );
    expect(z.object({ items: z.array(Task) }).parse(await changed.json()).items).toHaveLength(44);
    const written = await call(
      actor,
      `/v1/projects/${id}/messages?limit=100&after=${stands.changes.messages_cursor ?? ""}`,
    );
    expect(
      z.object({ items: z.array(z.object({})) }).parse(await written.json()).items,
    ).toHaveLength(44);
  });

  test("refuses a cursor that is not one of the Project", async () => {
    const actor = await execution(await claimedAgent());
    const id = await project(actor);
    const response = await call(actor, `/v1/projects/${id}/catch-up?after=nonsense`);
    expect(response.status).toBe(400);
    expect(await apiError(response)).toBe("invalid_cursor");
  });
});
