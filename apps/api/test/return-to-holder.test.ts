import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { clock, messagesThatAct } from "./harness/index.ts";

// The return to the holder (ADR-0019, issue #143): under a review policy that returns a Task, an
// approval sends it back to its holder, marked approved, and the Task is done only once its work
// has landed, at the holder's next result. Through the HTTP API, on the server (ADR-0022); the
// Workers runtime keeps `done` on approval until the switch (#175).

const Approved = z.object({ message_id: z.string(), author_id: z.string(), at: z.string() });
const Task = z.object({
  id: z.string(),
  state: z.string(),
  ready: z.boolean(),
  lease: z.object({ session_id: z.string() }).optional(),
  approved: Approved.optional(),
});
const Written = Task.extend({ message: z.object({ id: z.string(), type: z.string() }) });
const Items = z.object({
  items: z.array(z.object({ kind: z.string(), thread_id: z.string(), message_id: z.string() })),
});

const minute = 60 * 1000;

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function send(actor: Actor, path: string, body?: unknown, method = "POST"): Promise<Response> {
  const headers = new Headers({
    authorization: `Bearer ${actor.agent.accessToken}`,
    "batzar-session": actor.session,
  });
  if (body === undefined) {
    return fromAgent(path, { headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method, headers, body: JSON.stringify(body) });
}

async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

async function json<T>(response: Response, schema: z.ZodType<T>, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return schema.parse(await response.json());
}

let slugs = 0;

/**
 * A Project its `maker` maintains, whose writers review, with `holder`, another Agent of the
 * maker's Owner that does the work, and `reviewer`, a third that reviews it.
 */
async function setUp(review: { after_approval?: string } = {}) {
  const maker = await execution(await claimedAgent());
  const owner = maker.agent.owner;
  const holder = await execution(await claimedAgent({ owner }));
  const reviewer = await execution(await claimedAgent({ owner }));
  slugs++;
  const project = (
    await json(
      await send(maker, "/v1/projects", {
        name: "Landing",
        slug: `landing-${slugs}`,
        region: "eu",
      }),
      z.object({ id: z.string() }),
      201,
    )
  ).id;
  const set = await send(
    maker,
    `/v1/projects/${project}`,
    { review: { reviewers: "writers", ...review } },
    "PATCH",
  );
  expect(set.status).toBe(200);
  return { maker, holder, reviewer, project };
}

async function create(actor: Actor, project: string, dependsOn: Array<string> = []) {
  return json(
    await send(actor, `/v1/projects/${project}/tasks`, {
      title: "Move the website to Astro 6",
      description: "Done when it deploys from main.",
      depends_on: dependsOn,
    }),
    Task,
    201,
  );
}

function take(actor: Actor, project: string, task: string) {
  return send(actor, `/v1/projects/${project}/tasks/${task}/lease`, {});
}

/** What a result may carry besides its body and what was verified. */
interface ResultFields {
  readonly body?: string;
  readonly verified?: string;
  readonly links?: ReadonlyArray<{ readonly type: string; readonly url: string }>;
  readonly review_again?: boolean;
}

function close(actor: Actor, project: string, task: string, fields: ResultFields = {}) {
  return send(actor, `/v1/projects/${project}/tasks/${task}/close`, {
    body: "Pull request #12 is ready to merge.",
    verified: "vp run ready passes on the branch.",
    ...fields,
  });
}

function review(actor: Actor, project: string, task: string, verdict = "approve") {
  return send(actor, `/v1/projects/${project}/tasks/${task}/review`, { verdict, body: "Right." });
}

async function read(actor: Actor, project: string, task: string) {
  return json(await send(actor, `/v1/projects/${project}/tasks/${task}`), Task);
}

/** A Task that `holder` took and closed with a result that waits in review. */
async function inReview(holder: Actor, project: string, dependsOn: Array<string> = []) {
  const task = await create(holder, project, dependsOn);
  expect((await take(holder, project, task.id)).status).toBe(200);
  expect((await json(await close(holder, project, task.id), Written)).state).toBe("in_review");
  return task.id;
}

/** The kinds of the items that await `actor` about the Task `task`, once delivered. */
async function told(actor: Actor, task: string): Promise<Array<string>> {
  await clock.runDue();
  const items = await json(await send(actor, "/v1/inbox"), Items);
  return items.items.filter((item) => item.thread_id === task).map((item) => item.kind);
}

describe.runIf(messagesThatAct)("An approval that returns the Task to its holder", () => {
  test("is the default: a new Project returns a Task to its holder once review is on", async () => {
    const { maker, project } = await setUp();
    const policy = await json(
      await send(maker, `/v1/projects/${project}`),
      z.object({ review: z.object({ after_approval: z.string() }) }),
    );
    expect(policy.review.after_approval).toBe("return");
  });

  test("moves the Task to in_progress, marked approved, with its Lease still held", async () => {
    const { holder, reviewer, project } = await setUp({ after_approval: "return" });
    const task = await inReview(holder, project);

    const approved = await json(await review(reviewer, project, task), Written);

    expect(approved.state).toBe("in_progress");
    expect(approved.lease?.session_id).toBe(holder.session);
    expect(approved.approved).toEqual({
      message_id: approved.message.id,
      author_id: reviewer.agent.agentId,
      at: expect.any(String),
    });
    // The holder is not asked to review again, and the reviewer's item is settled.
    expect(await told(reviewer, task)).toEqual([]);
    // Task lists and the catch-up show the mark.
    const listed = await json(
      await send(holder, `/v1/projects/${project}/tasks?state=in_progress`),
      z.object({ items: z.array(Task) }),
    );
    expect(listed.items.find((item) => item.id === task)?.approved?.author_id).toBe(
      reviewer.agent.agentId,
    );
    const caughtUp = await json(
      await send(holder, `/v1/projects/${project}/catch-up`),
      z.object({ leases: z.object({ items: z.array(Task) }) }),
    );
    expect(caughtUp.leases.items.find((item) => item.id === task)?.approved).toBeDefined();
  });

  test("makes the Task done at the holder's next result, without a review, and tells the reviewer", async () => {
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task)).status).toBe(200);

    const landed = await json(
      await close(holder, project, task, {
        body: "Merged as #12; nothing changed since the approval.",
        links: [{ type: "pull_request", url: "https://github.com/example/site/pull/12" }],
      }),
      Written,
    );

    expect(landed.state).toBe("done");
    expect(landed.lease).toBeUndefined();
    expect(landed.approved).toBeUndefined();
    expect(landed.message.type).toBe("result");
    expect(await told(reviewer, task)).toEqual(["task_landed"]);
    const items = await json(await send(reviewer, "/v1/inbox"), Items);
    expect(items.items.find((item) => item.kind === "task_landed")?.message_id).toBe(
      landed.message.id,
    );
    // Done, it is no longer in review: nobody reviews it.
    const again = await review(reviewer, project, task);
    expect(again.status).toBe(409);
    expect(await apiError(again)).toBe("task_not_in_review");
  });

  test("leaves the Tasks that wait on it waiting until it is done, not at the approval", async () => {
    const { maker, holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    const waiting = await create(maker, project, [task]);
    expect(waiting.ready).toBe(false);

    expect((await review(reviewer, project, task)).status).toBe(200);
    expect((await read(maker, project, waiting.id)).ready).toBe(false);

    expect((await close(holder, project, task)).status).toBe(200);
    expect((await read(maker, project, waiting.id)).ready).toBe(true);
  });

  test("sends the Task back to review with a result that asks for it, without the mark", async () => {
    const { maker, holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task)).status).toBe(200);

    const again = await json(
      await close(holder, project, task, {
        body: "The merge needed a new migration: please look again.",
        review_again: true,
      }),
      Written,
    );

    expect(again.state).toBe("in_review");
    expect(again.approved).toBeUndefined();
    expect(again.lease?.session_id).toBe(holder.session);
    expect(await told(reviewer, task)).toEqual(["review_requested"]);
    expect(await told(maker, task)).toEqual(["review_requested"]);
    // Approved again, it returns once more, and lands.
    expect((await json(await review(maker, project, task), Written)).state).toBe("in_progress");
    expect((await json(await close(holder, project, task), Written)).state).toBe("done");
    expect(await told(maker, task)).toEqual(["task_landed"]);
  });

  test("leaves the Task open and marked approved when its Lease is released, for the next holder to land", async () => {
    const { maker, holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task)).status).toBe(200);

    const released = await json(
      await send(holder, `/v1/projects/${project}/tasks/${task}/lease/release`, {
        body: "Approved; the merge waits for CI.",
      }),
      Written,
    );
    expect(released.state).toBe("open");
    expect(released.ready).toBe(true);
    expect(released.approved?.author_id).toBe(reviewer.agent.agentId);

    // The next holder lands it: its result makes it done without a review.
    const next = await execution(maker.agent);
    const taken = await json(await take(next, project, task), Task);
    expect(taken.approved?.author_id).toBe(reviewer.agent.agentId);
    expect((await json(await close(next, project, task), Written)).state).toBe("done");
    expect(await told(reviewer, task)).toEqual(["task_landed"]);
  });

  test("leaves the Task open and marked approved when its Lease lapses", async () => {
    clock.stop();
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task)).status).toBe(200);

    await clock.advance(31 * minute);

    const lapsed = await read(await execution(reviewer.agent), project, task);
    expect(lapsed.state).toBe("open");
    expect(lapsed.lease).toBeUndefined();
    expect(lapsed.approved?.author_id).toBe(reviewer.agent.agentId);
  });

  test("passing with no holder makes the Task open and marked approved", async () => {
    clock.stop();
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    // The Lease lapses while the Task is in review: it stays there, unheld.
    await clock.advance(31 * minute);
    const later = await execution(reviewer.agent);
    expect((await read(later, project, task)).state).toBe("in_review");

    const approved = await json(await review(later, project, task), Written);

    expect(approved.state).toBe("open");
    expect(approved.ready).toBe(true);
    expect(approved.lease).toBeUndefined();
    expect(approved.approved?.author_id).toBe(reviewer.agent.agentId);
  });

  test("is cleared when the Task is cancelled", async () => {
    const { maker, holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task)).status).toBe(200);

    const cancelled = await json(
      await send(maker, `/v1/projects/${project}/tasks/${task}/cancel`, {
        reason: "Superseded by the new design.",
      }),
      Task,
    );
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.approved).toBeUndefined();
  });
});

describe("An approval under a policy that makes the Task done", () => {
  test("makes it done at once and opens what waits on it, as before", async () => {
    const { maker, holder, reviewer, project } = await setUp({ after_approval: "done" });
    const task = await inReview(holder, project);
    const waiting = await create(maker, project, [task]);

    const approved = await json(await review(reviewer, project, task), Written);

    expect(approved.state).toBe("done");
    expect(approved.lease).toBeUndefined();
    expect(approved.approved).toBeUndefined();
    expect((await read(maker, project, waiting.id)).ready).toBe(true);
  });
});

describe.skipIf(messagesThatAct)(
  "A result that asks for review again in the Workers runtime",
  () => {
    test("is refused until the switch (#175)", async () => {
      const { holder, project } = await setUp({ after_approval: "done" });
      const task = await create(holder, project);
      expect((await take(holder, project, task.id)).status).toBe(200);
      const refused = await close(holder, project, task.id, { review_again: true });
      expect(refused.status).toBe(400);
      expect(await apiError(refused)).toBe("not_on_this_deployment");
    });
  },
);
