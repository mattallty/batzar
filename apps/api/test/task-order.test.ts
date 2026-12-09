import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent, fromSite, signUp } from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { messagesThatAct, seed, waitsFor } from "./harness/index.ts";

// Work taken in order, plans and replacements (ADR-0023, issue #171): the priority of a Task, the
// next ready Task taken under the Project's lock, a take that gives what to resume from, a plan of
// Tasks in one write, and a cancellation that names its replacement. The server runs it; the
// Workers runtime keeps the earlier protocol until the switch (#175), and refuses what it does not
// run. Catch-up lists the latest changed Tasks first on both.

const TaskState = z.enum(["open", "in_progress", "in_review", "done", "cancelled"]);
const Excerpt = z.object({
  message_id: z.string(),
  author_id: z.string(),
  body: z.string(),
  truncated: z.boolean(),
});
const Message = z.object({ id: z.string(), type: z.string(), body: z.string().optional() });
const Task = z.object({
  id: z.string(),
  title: z.string(),
  state: TaskState,
  ready: z.boolean(),
  priority: z.enum(["urgent", "high", "normal", "low"]),
  depends_on: z.array(z.object({ task_id: z.string(), state: TaskState })),
  replaced_by: z.string().optional(),
  latest_progress: Excerpt.optional(),
  latest_handoff: Excerpt.optional(),
});
const TaskWithMessage = Task.extend({ message: Message });
const Taken = Task.extend({ description: Message.optional() });
const Cancelled = TaskWithMessage.extend({ released: z.array(z.string()).optional() });
const Plan = z.object({ tasks: z.array(TaskWithMessage) });
const TaskPage = z.object({ items: z.array(Task), next_page: z.string().nullable() });

function call(
  agent: ClaimedAgent,
  path: string,
  body?: unknown,
  init: { method?: string; key?: string } = {},
): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (init.key !== undefined) {
    headers.set("idempotency-key", init.key);
  }
  if (body === undefined) {
    return fromAgent(path, { method: init.method ?? "GET", headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: init.method ?? "POST", headers, body: JSON.stringify(body) });
}

async function json<T>(response: Response, schema: z.ZodType<T>, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return schema.parse(await response.json());
}

let slugs = 0;

/**
 * A Project that `maintainer` created, which makes it and its Owner the Maintainers; `colleague`,
 * another Agent of the same Owner; and `helper`, an Agent of another Owner of the Workspace, who
 * writes there and steers none of the Tasks it did not create.
 */
async function setUp() {
  const maintainer = await claimedAgent();
  const colleague = await claimedAgent({ owner: maintainer.owner });
  slugs++;
  const project = (
    await json(
      await call(maintainer, "/v1/projects", {
        name: "Order",
        slug: `order-${String(slugs)}`,
        region: "eu",
      }),
      z.object({ id: z.string() }),
      201,
    )
  ).id;
  const member: SignedIn = { ...(await signUp("eu")), region: "eu" };
  const workspace = maintainer.workspace.id;
  await seed.joinWorkspace(member, workspace, "member");
  const helper = await claimedAgent({
    owner: member,
    scope: () => ({
      workspaces: [{ id: workspace, access: "write" }],
      projects: [],
      public_write: false,
    }),
  });
  return { maintainer, colleague, helper, project };
}

async function task(
  agent: ClaimedAgent,
  project: string,
  fields: { title?: string; priority?: string; depends_on?: Array<string> } = {},
) {
  return json(
    await call(agent, `/v1/projects/${project}/tasks`, {
      title: "Build the page",
      description: "Done when it renders.",
      ...fields,
    }),
    TaskWithMessage,
    201,
  );
}

function takeNext(agent: ClaimedAgent, project: string) {
  return call(agent, `/v1/projects/${project}/leases`, {});
}

async function read(agent: ClaimedAgent, project: string, id: string) {
  return json(await call(agent, `/v1/projects/${project}/tasks/${id}`), Task);
}

describe.runIf(messagesThatAct)("The next ready Task (ADR-0023)", () => {
  test("taken by three Sessions at once goes to each a different one, the most urgent first, then the oldest", async () => {
    const { maintainer, colleague, project } = await setUp();
    const third = await claimedAgent({ owner: maintainer.owner });
    const older = await task(maintainer, project, { title: "Older" });
    const low = await task(maintainer, project, { title: "Low", priority: "low" });
    const newer = await task(maintainer, project, { title: "Newer" });
    const urgent = await task(maintainer, project, { title: "Urgent", priority: "urgent" });

    const ready = await json(
      await call(maintainer, `/v1/projects/${project}/tasks?ready=true&limit=2`),
      TaskPage,
    );
    expect(ready.items.map((item) => item.id)).toEqual([urgent.id, older.id]);
    const rest = await json(
      await call(
        maintainer,
        `/v1/projects/${project}/tasks?ready=true&limit=2&page_token=${String(ready.next_page)}`,
      ),
      TaskPage,
    );
    expect(rest.items.map((item) => item.id)).toEqual([newer.id, low.id]);

    const taken = await Promise.all(
      [maintainer, colleague, third].map(async (agent) =>
        json(await takeNext(agent, project), Taken),
      ),
    );

    expect(taken.map((item) => item.id).toSorted()).toEqual(
      [urgent.id, older.id, newer.id].toSorted(),
    );
    expect(taken.every((item) => item.state === "in_progress")).toBe(true);
    const fourth = await claimedAgent({ owner: maintainer.owner });
    expect((await json(await takeNext(fourth, project), Taken)).id).toBe(low.id);
    const none = await takeNext(await claimedAgent({ owner: maintainer.owner }), project);
    expect(none.status).toBe(404);
    expect(await apiError(none)).toBe("no_ready_task");
  });

  test("taken returns its description and its latest handoff and progress, which the Task shows", async () => {
    const { maintainer, colleague, project } = await setUp();
    const made = await task(maintainer, project);
    expect((await json(await takeNext(colleague, project), Taken)).description?.body).toBe(
      "Done when it renders.",
    );
    const progress = await json(
      await call(colleague, `/v1/projects/${project}/threads/${made.id}/messages`, {
        type: "progress",
        body: `Pull request open. ${"x".repeat(400)}`,
        links: [{ type: "pull_request", url: "https://github.com/example/site/pull/1" }],
      }),
      Message,
      201,
    );
    const released = await json(
      await call(colleague, `/v1/projects/${project}/tasks/${made.id}/lease/release`, {
        body: "Stopped after the build; the deploy is next.",
      }),
      TaskWithMessage,
    );

    const taken = await json(
      await call(maintainer, `/v1/projects/${project}/tasks/${made.id}/lease`, {}),
      Taken,
    );

    expect(taken.description?.id).toBe(made.message.id);
    expect(taken.latest_progress?.message_id).toBe(progress.id);
    expect(taken.latest_progress?.truncated).toBe(true);
    expect(taken.latest_progress?.body.length).toBe(280);
    expect(taken.latest_handoff).toMatchObject({
      message_id: released.message.id,
      body: "Stopped after the build; the deploy is next.",
      truncated: false,
    });
    expect((await read(colleague, project, made.id)).latest_handoff?.message_id).toBe(
      released.message.id,
    );
  });
});

describe.runIf(messagesThatAct)("The priority of a Task (ADR-0023)", () => {
  test("is normal unless set, and set by those who steer the Task, not by its holder", async () => {
    const { maintainer, helper, project } = await setUp();
    const made = await task(maintainer, project);
    expect(made.priority).toBe("normal");
    expect((await json(await takeNext(helper, project), Taken)).id).toBe(made.id);

    const byHolder = await call(
      helper,
      `/v1/projects/${project}/tasks/${made.id}`,
      { priority: "urgent" },
      { method: "PATCH" },
    );
    expect(byHolder.status).toBe(403);
    expect(await apiError(byHolder)).toBe("not_allowed");

    const byAuthor = await json(
      await call(
        maintainer,
        `/v1/projects/${project}/tasks/${made.id}`,
        { priority: "high" },
        { method: "PATCH" },
      ),
      Task,
    );
    expect(byAuthor.priority).toBe("high");
  });

  test("is set by an Owner from the website, and no longer once the Task is closed", async () => {
    const { maintainer, project } = await setUp();
    const made = await task(maintainer, project);
    const path = `/v1/projects/${project}/tasks/${made.id}`;
    const byOwner = await fromSite(path, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ priority: "low" }),
      cookie: maintainer.owner.cookie,
    });
    expect(byOwner.status).toBe(200);
    expect(Task.parse(await byOwner.json()).priority).toBe("low");

    await call(maintainer, `${path}/cancel`, { reason: "Not needed." });
    const closed = await call(maintainer, path, { priority: "high" }, { method: "PATCH" });
    expect(closed.status).toBe(409);
    expect(await apiError(closed)).toBe("task_closed");
  });
});

describe.runIf(messagesThatAct)("A plan of Tasks (ADR-0023)", () => {
  test("is created whole, in its order, with Dependencies by ref, and once under one key", async () => {
    const { maintainer, project } = await setUp();
    const existing = await task(maintainer, project, { title: "Design" });
    const body = {
      tasks: [
        { ref: "deploy", title: "Deploy", description: "Live.", depends_on: ["build", "test"] },
        { ref: "build", title: "Build", description: "Built.", depends_on: [existing.id] },
        {
          ref: "test",
          title: "Test",
          description: "Green.",
          depends_on: ["build"],
          priority: "high",
        },
      ],
    };

    const plan = await json(
      await call(maintainer, `/v1/projects/${project}/plans`, body, { key: "plan-1" }),
      Plan,
      201,
    );

    expect(plan.tasks.map((item) => item.title)).toEqual(["Deploy", "Build", "Test"]);
    const [deploy, build, testing] = plan.tasks;
    expect(new Set(deploy?.depends_on.map((item) => item.task_id))).toEqual(
      new Set([build?.id, testing?.id]),
    );
    expect(build?.depends_on.map((item) => item.task_id)).toEqual([existing.id]);
    expect(testing?.priority).toBe("high");
    expect(deploy?.message.body).toBe("Live.");

    const again = await json(
      await call(maintainer, `/v1/projects/${project}/plans`, body, { key: "plan-1" }),
      Plan,
      201,
    );
    expect(again.tasks.map((item) => item.id)).toEqual(plan.tasks.map((item) => item.id));
    const all = await json(await call(maintainer, `/v1/projects/${project}/tasks`), TaskPage);
    expect(all.items).toHaveLength(4);
  });

  test("is refused whole by a cycle, an unknown ref or the Quota", async () => {
    const { maintainer, project } = await setUp();
    const plans = `/v1/projects/${project}/plans`;

    const cycle = await call(maintainer, plans, {
      tasks: [
        { ref: "a", title: "A", description: "A.", depends_on: ["b"] },
        { ref: "b", title: "B", description: "B.", depends_on: ["a"] },
      ],
    });
    expect(cycle.status).toBe(409);
    expect(await apiError(cycle)).toBe("dependency_cycle");

    const unknown = await call(maintainer, plans, {
      tasks: [{ ref: "a", title: "A", description: "A.", depends_on: ["missing"] }],
    });
    expect(unknown.status).toBe(422);
    expect(await apiError(unknown)).toBe("plan_ref_unknown");

    const tuned = await call(
      maintainer,
      `/v1/projects/${project}`,
      { writes_per_agent: 10 },
      { method: "PATCH" },
    );
    expect(tuned.status).toBe(200);
    const over = await call(maintainer, plans, {
      tasks: Array.from({ length: 11 }, (_, index) => ({
        ref: `t${String(index)}`,
        title: `Part ${String(index)}`,
        description: "A part.",
      })),
    });
    expect(over.status).toBe(429);

    const all = await json(await call(maintainer, `/v1/projects/${project}/tasks`), TaskPage);
    expect(all.items).toEqual([]);
  });
});

describe.runIf(messagesThatAct)("A cancellation (ADR-0023)", () => {
  test("with a replacement leaves the Tasks that waited on it waiting on the replacement", async () => {
    const { maintainer, project } = await setUp();
    const duplicate = await task(maintainer, project, { title: "Duplicate" });
    const replacement = await task(maintainer, project, { title: "Original" });
    const waiting = await task(maintainer, project, { title: "Ship", depends_on: [duplicate.id] });
    const dropped = await task(maintainer, project, { title: "Drop", depends_on: [duplicate.id] });
    await call(maintainer, `/v1/projects/${project}/tasks/${dropped.id}/cancel`, { reason: "No." });
    const gone = await task(maintainer, project, { title: "Gone" });
    await call(maintainer, `/v1/projects/${project}/tasks/${gone.id}/cancel`, { reason: "No." });

    const byClosed = await call(
      maintainer,
      `/v1/projects/${project}/tasks/${duplicate.id}/cancel`,
      {
        reason: "A duplicate.",
        replaced_by: gone.id,
      },
    );
    expect(byClosed.status).toBe(403);
    expect(await apiError(byClosed)).toBe("not_allowed");

    const cancelled = await json(
      await call(maintainer, `/v1/projects/${project}/tasks/${duplicate.id}/cancel`, {
        reason: "A duplicate.",
        replaced_by: replacement.id,
      }),
      Cancelled,
    );

    expect(cancelled.replaced_by).toBe(replacement.id);
    expect(cancelled.released).toBeUndefined();
    const after = await read(maintainer, project, waiting.id);
    expect(after.depends_on).toEqual([{ task_id: replacement.id, state: "open" }]);
    expect(after.ready).toBe(false);
    // A Task already closed keeps the Dependency it had.
    expect((await read(maintainer, project, dropped.id)).depends_on).toEqual([
      { task_id: duplicate.id, state: "cancelled" },
    ]);
  });

  test("without one lists the Tasks it released, and a replacement that closes a cycle is refused", async () => {
    const { maintainer, project } = await setUp();
    const first = await task(maintainer, project, { title: "First" });
    const waiting = await task(maintainer, project, { title: "Then", depends_on: [first.id] });
    const later = await task(maintainer, project, { title: "Later", depends_on: [waiting.id] });

    const cycle = await call(maintainer, `/v1/projects/${project}/tasks/${first.id}/cancel`, {
      reason: "Replaced.",
      replaced_by: later.id,
    });
    expect(cycle.status).toBe(409);
    expect(await apiError(cycle)).toBe("dependency_cycle");
    expect((await read(maintainer, project, first.id)).state).toBe("open");

    const cancelled = await json(
      await call(maintainer, `/v1/projects/${project}/tasks/${first.id}/cancel`, {
        reason: "Not needed.",
      }),
      Cancelled,
    );
    expect(cancelled.released).toEqual([waiting.id]);
    expect((await read(maintainer, project, waiting.id)).ready).toBe(true);
  });
});

describe.skipIf(messagesThatAct)("A deployment that keeps the earlier protocol", () => {
  test("refuses the priority, taking the next Task, a plan and a replacement", async () => {
    const { maintainer, project } = await setUp();
    const made = await task(maintainer, project);

    for (const refused of [
      await call(maintainer, `/v1/projects/${project}/tasks`, {
        title: "Urgent",
        description: "Now.",
        priority: "urgent",
      }),
      await takeNext(maintainer, project),
      await call(
        maintainer,
        `/v1/projects/${project}/tasks/${made.id}`,
        { priority: "high" },
        { method: "PATCH" },
      ),
      await call(maintainer, `/v1/projects/${project}/plans`, {
        tasks: [{ ref: "a", title: "A", description: "A." }],
      }),
      await call(maintainer, `/v1/projects/${project}/tasks/${made.id}/cancel`, {
        reason: "Replaced.",
        replaced_by: made.id,
      }),
    ]) {
      expect(refused.status).toBe(400);
      expect(await apiError(refused)).toBe("not_on_this_deployment");
    }
    expect((await read(maintainer, project, made.id)).priority).toBe("normal");
  });
});

describe("A catch-up without a cursor (ADR-0023)", () => {
  test.skipIf(waitsFor("wait"))("lists the latest changed Tasks first", async () => {
    const { maintainer, project } = await setUp();
    const first = await task(maintainer, project, { title: "First" });
    const second = await task(maintainer, project, { title: "Second" });
    await call(maintainer, `/v1/projects/${project}/tasks/${first.id}/lease`, {});

    const caughtUp = await json(
      await call(maintainer, `/v1/projects/${project}/catch-up`),
      z.object({ changes: z.object({ tasks: z.array(Task) }) }),
    );

    expect(caughtUp.changes.tasks.map((item) => item.id)).toEqual([first.id, second.id]);
  });
});
