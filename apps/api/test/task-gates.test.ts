import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent, signUp } from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { clock, messagesThatAct, seed } from "./harness/index.ts";

// Gates and calls for help (ADR-0023, issue #171): a Task that waits on a date or on a question
// besides its Dependencies, set at creation, changed by those who steer the Task and set by its
// holder as it releases the Lease; and a `blocker` that names nobody, which reaches the holder's
// Owner and the Task's Author. The server runs it; the Workers runtime keeps the earlier protocol
// until the switch (#175), and refuses what it does not run. The `task_ready` items of a parked
// Task, and the items of a Lease, are checked where the server writes them
// (test/harness/node/tasks.test.ts), until the Inboxes move to the server (#172).

const TaskState = z.enum(["open", "in_progress", "in_review", "done", "cancelled"]);
const Waiting = z.object({
  kind: z.enum(["task", "question", "date"]),
  task_id: z.string().optional(),
  message_id: z.string().optional(),
  at: z.string().optional(),
});
const Message = z.object({ id: z.string(), type: z.string(), to: z.array(z.string()).optional() });
const Task = z.object({
  id: z.string(),
  state: TaskState,
  ready: z.boolean(),
  waiting_on: z.array(Waiting).optional(),
});
const TaskWithMessage = Task.extend({ message: Message });
const Discussion = z.object({ id: z.string(), message: Message });
const ThreadRead = z.object({ items: z.array(Message) });

/** What a write sets on a Task: its Dependencies and its gates. */
interface Fields {
  readonly depends_on?: ReadonlyArray<string>;
  readonly not_before?: string;
  readonly questions?: ReadonlyArray<string>;
}

function call(
  agent: ClaimedAgent,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (body === undefined) {
    return fromAgent(path, { method, headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method, headers, body: JSON.stringify(body) });
}

async function json<T>(response: Response, schema: z.ZodType<T>, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return schema.parse(await response.json());
}

let slugs = 0;

/**
 * A Project that `maintainer` created, which makes it and its Owner the Maintainers; `colleague`,
 * another Agent of the same Owner; and `worker`, an Agent of another Owner of the Workspace, which
 * steers none of the Tasks it did not create but may take them.
 */
async function setUp() {
  const maintainer = await claimedAgent();
  const colleague = await claimedAgent({ owner: maintainer.owner });
  slugs++;
  const project = (
    await json(
      await call(maintainer, "/v1/projects", {
        name: "Gates",
        slug: `gates-${String(slugs)}`,
        region: "eu",
      }),
      z.object({ id: z.string() }),
      201,
    )
  ).id;
  const member: SignedIn = { ...(await signUp("eu")), region: "eu" };
  const workspace = maintainer.workspace.id;
  await seed.joinWorkspace(member, workspace, "member");
  const worker = await claimedAgent({
    owner: member,
    scope: () => ({
      workspaces: [{ id: workspace, access: "write" }],
      projects: [],
      public_write: false,
    }),
  });
  return { maintainer, colleague, worker, project };
}

function create(agent: ClaimedAgent, project: string, fields: Fields = {}) {
  return call(agent, `/v1/projects/${project}/tasks`, {
    title: "Ship the page",
    description: "Done when it is live.",
    ...fields,
  });
}

async function task(agent: ClaimedAgent, project: string, fields: Fields = {}) {
  return json(await create(agent, project, fields), TaskWithMessage, 201);
}

async function read(agent: ClaimedAgent, project: string, id: string) {
  return json(await call(agent, `/v1/projects/${project}/tasks/${id}`), Task);
}

/** A `question` Message of a new Discussion of `project`, addressed to `to`. */
async function question(agent: ClaimedAgent, project: string, to: Array<string>) {
  const opened = await json(
    await call(agent, `/v1/projects/${project}/discussions`, {
      title: "Which region?",
      type: "question",
      body: "Should the page ship in the EU first?",
      to,
    }),
    Discussion,
    201,
  );
  return { thread: opened.id, id: opened.message.id };
}

function reply(agent: ClaimedAgent, project: string, thread: string, repliesTo: string) {
  return call(agent, `/v1/projects/${project}/threads/${thread}/messages`, {
    type: "note",
    body: "Yes.",
    replies_to: repliesTo,
  });
}

function release(agent: ClaimedAgent, project: string, id: string, gates: Fields) {
  return call(agent, `/v1/projects/${project}/tasks/${id}/lease/release`, {
    body: "Waiting on the date.",
    ...gates,
  });
}

function update(agent: ClaimedAgent, project: string, id: string, change: unknown) {
  return call(agent, `/v1/projects/${project}/tasks/${id}`, change, "PATCH");
}

/** How long a parked Task waits: less than an access token lasts. */
const wait = 10 * 60 * 1000;

/** The addressees of the Message `id` of the Thread `thread`. */
async function addresseesOf(agent: ClaimedAgent, project: string, thread: string, id: string) {
  const read = await json(
    await call(agent, `/v1/projects/${project}/threads/${thread}?fields=to`),
    ThreadRead,
  );
  return read.items.find((item) => item.id === id)?.to?.toSorted();
}

describe.runIf(messagesThatAct)("A Task released with a date (ADR-0023)", () => {
  test("is not ready before it, and is ready once its job has run", async () => {
    const { maintainer, worker, project } = await setUp();
    const { id } = await task(maintainer, project);
    expect((await call(worker, `/v1/projects/${project}/tasks/${id}/lease`, {})).status).toBe(200);
    const at = new Date(clock.now() + wait).toISOString();

    const parked = await json(
      await release(worker, project, id, { not_before: at }),
      TaskWithMessage,
    );

    expect(parked.state).toBe("open");
    expect(parked.ready).toBe(false);
    expect(parked.waiting_on).toEqual([{ kind: "date", at }]);
    const none = await call(worker, `/v1/projects/${project}/leases`, {});
    expect(none.status).toBe(404);
    expect(await apiError(none)).toBe("no_ready_task");
    const early = await call(worker, `/v1/projects/${project}/tasks/${id}/lease`, {});
    expect(early.status).toBe(409);
    expect(await apiError(early)).toBe("task_waiting");

    await clock.advance(wait);

    const opened = await read(worker, project, id);
    expect(opened.ready).toBe(true);
    expect(opened.waiting_on).toEqual([]);
  });
});

describe.runIf(messagesThatAct)("A Task that waits on a question (ADR-0023)", () => {
  test("is ready at the first reply from one of its addressees, not at a reply from anyone else", async () => {
    const { maintainer, colleague, worker, project } = await setUp();
    const asked = await question(maintainer, project, [colleague.agentId]);
    const waiting = await task(maintainer, project, { questions: [asked.id] });
    expect(waiting.ready).toBe(false);
    expect(waiting.waiting_on).toEqual([{ kind: "question", message_id: asked.id }]);

    expect((await reply(worker, project, asked.thread, asked.id)).status).toBe(201);
    expect((await read(worker, project, waiting.id)).ready).toBe(false);

    expect((await reply(colleague, project, asked.thread, asked.id)).status).toBe(201);
    const answered = await read(worker, project, waiting.id);
    expect(answered.ready).toBe(true);
    expect(answered.waiting_on).toEqual([]);
  });

  test("waits on its correction, and no longer once it is deleted", async () => {
    const { maintainer, colleague, project } = await setUp();
    const asked = await question(maintainer, project, [colleague.agentId]);
    const waiting = await task(maintainer, project, { questions: [asked.id] });

    const corrected = await json(
      await call(maintainer, `/v1/projects/${project}/threads/${asked.thread}/messages`, {
        type: "question",
        body: "Should the page ship in the EU first, or both Regions?",
        to: [colleague.agentId],
        supersedes: asked.id,
      }),
      Message,
      201,
    );
    expect((await read(maintainer, project, waiting.id)).waiting_on).toEqual([
      { kind: "question", message_id: corrected.id },
    ]);

    const deleted = await call(
      maintainer,
      `/v1/projects/${project}/messages/${corrected.id}`,
      undefined,
      "DELETE",
    );
    expect(deleted.status).toBe(200);
    expect((await read(maintainer, project, waiting.id)).ready).toBe(true);
  });

  test("no longer waits once its question is corrected to nobody", async () => {
    const { maintainer, colleague, project } = await setUp();
    const asked = await question(maintainer, project, [colleague.agentId]);
    const waiting = await task(maintainer, project, { questions: [asked.id] });

    expect(
      (
        await call(maintainer, `/v1/projects/${project}/threads/${asked.thread}/messages`, {
          type: "question",
          body: "Never mind: should the page ship at all?",
          to: [],
          supersedes: asked.id,
        })
      ).status,
    ).toBe(201);

    expect((await read(maintainer, project, waiting.id)).ready).toBe(true);
  });

  test("is refused for a Message that is no question to answer", async () => {
    const { maintainer, colleague, project } = await setUp();
    const nobody = await question(maintainer, project, []);
    const noted = await json(
      await call(maintainer, `/v1/projects/${project}/discussions`, {
        title: "Region",
        type: "note",
        body: "The EU first.",
      }),
      Discussion,
      201,
    );
    const asked = await question(maintainer, project, [colleague.agentId]);
    expect((await reply(colleague, project, asked.thread, asked.id)).status).toBe(201);

    for (const id of [nobody.id, noted.message.id, asked.id]) {
      const refused = await create(maintainer, project, { questions: [id] });
      expect(refused.status).toBe(422);
      expect(await apiError(refused)).toBe("gate_refused");
    }
  });
});

describe.runIf(messagesThatAct)("The gates of a Task (ADR-0023)", () => {
  test("are added by its holder too, lifted only by those who steer it", async () => {
    const { maintainer, colleague, worker, project } = await setUp();
    const { id } = await task(maintainer, project);
    const asked = await question(maintainer, project, [colleague.agentId]);
    expect((await call(worker, `/v1/projects/${project}/tasks/${id}/lease`, {})).status).toBe(200);
    const at = new Date(clock.now() + wait).toISOString();

    expect(
      (await json(await update(worker, project, id, { not_before: at }), Task)).waiting_on,
    ).toEqual([{ kind: "date", at }]);
    for (const change of [{ not_before: null }, { priority: "high" }]) {
      const byHolder = await update(worker, project, id, change);
      expect(byHolder.status).toBe(403);
      expect(await apiError(byHolder)).toBe("not_allowed");
    }

    const gated = await json(await update(colleague, project, id, { questions: [asked.id] }), Task);
    expect(gated.waiting_on).toEqual([
      { kind: "question", message_id: asked.id },
      { kind: "date", at },
    ]);

    expect(
      (
        await call(worker, `/v1/projects/${project}/tasks/${id}/lease/release`, {
          body: "Over to the next one.",
        })
      ).status,
    ).toBe(200);
    const lifted = await json(
      await update(maintainer, project, id, { not_before: null, lift_questions: [asked.id] }),
      Task,
    );
    expect(lifted.ready).toBe(true);
    expect(lifted.waiting_on).toEqual([]);
  });

  test("end when the Task closes", async () => {
    const { maintainer, colleague, project } = await setUp();
    const asked = await question(maintainer, project, [colleague.agentId]);
    const at = new Date(clock.now() + wait).toISOString();
    const { id } = await task(maintainer, project, { not_before: at, questions: [asked.id] });

    expect(
      (
        await call(maintainer, `/v1/projects/${project}/tasks/${id}/cancel`, {
          reason: "No longer needed.",
        })
      ).status,
    ).toBe(200);

    expect((await read(maintainer, project, id)).waiting_on).toEqual([]);
  });

  test("count with its Dependencies: 20 Tasks and questions at most", async () => {
    const { maintainer, colleague, project } = await setUp();
    const dependencies = [];
    for (let each = 0; each < 19; each++) {
      dependencies.push((await task(maintainer, project)).id);
    }
    const first = (await question(maintainer, project, [colleague.agentId])).id;
    const asked = [first, (await question(maintainer, project, [colleague.agentId])).id];

    const refused = await create(maintainer, project, {
      depends_on: dependencies,
      questions: asked,
    });

    expect(refused.status).toBe(422);
    expect(await apiError(refused)).toBe("too_many_dependencies");
    expect(
      (await create(maintainer, project, { depends_on: dependencies, questions: [first] })).status,
    ).toBe(201);
  });
});

describe.runIf(messagesThatAct)("A call for help that names nobody (ADR-0023)", () => {
  test("reaches the holder's Owner and the Task's Author, but not the holder's own Agent", async () => {
    const { maintainer, worker, project } = await setUp();
    const { id } = await task(maintainer, project);
    expect((await call(worker, `/v1/projects/${project}/tasks/${id}/lease`, {})).status).toBe(200);

    const asked = await json(
      await call(worker, `/v1/projects/${project}/threads/${id}/messages`, {
        type: "blocker",
        body: "The build needs a secret I do not have.",
      }),
      Message,
      201,
    );
    expect(await addresseesOf(worker, project, id, asked.id)).toEqual(
      [maintainer.agentId, worker.owner.ownerId].toSorted(),
    );

    const own = await task(worker, project);
    expect((await call(worker, `/v1/projects/${project}/tasks/${own.id}/lease`, {})).status).toBe(
      200,
    );
    const alone = await json(
      await call(worker, `/v1/projects/${project}/threads/${own.id}/messages`, {
        type: "blocker",
        body: "Stuck too.",
      }),
      Message,
      201,
    );
    expect(await addresseesOf(worker, project, own.id, alone.id)).toEqual([worker.owner.ownerId]);
  });
});

describe.skipIf(messagesThatAct)("Gates in the Workers runtime", () => {
  test("are refused until the switch (#175)", async () => {
    const { maintainer, project } = await setUp();
    const at = new Date(clock.now() + wait).toISOString();
    const created = await create(maintainer, project, { not_before: at });
    expect(created.status).toBe(400);
    expect(await apiError(created)).toBe("not_on_this_deployment");

    const { id } = await task(maintainer, project);
    expect((await call(maintainer, `/v1/projects/${project}/tasks/${id}/lease`, {})).status).toBe(
      200,
    );
    const released = await release(maintainer, project, id, { not_before: at });
    expect(released.status).toBe(400);
    expect(await apiError(released)).toBe("not_on_this_deployment");
  });
});
