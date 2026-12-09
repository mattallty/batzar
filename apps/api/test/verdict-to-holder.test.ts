import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { accept, clock, messagesThatAct } from "./harness/index.ts";

// A decisive verdict reaches the holder of the Task (ADR-0019, issue #145): the Session that holds
// a Task in review gets a `task_reviewed` item when a review lets it pass or sends it back, which
// wakes its wait, and which its next result, a release or the end of the Lease settles. Through
// the HTTP API, on the server (ADR-0022); the Workers runtime tells the holder nothing until the
// switch (#175).

const Task = z.object({
  id: z.string(),
  state: z.string(),
  lease: z.object({ session_id: z.string() }).optional(),
});
const Written = Task.extend({ message: z.object({ id: z.string(), type: z.string() }) });
const Item = z.object({
  id: z.string(),
  kind: z.string(),
  thread_id: z.string(),
  message_id: z.string().optional(),
});
const Items = z.object({ items: z.array(Item) });

const minute = 60 * 1000;

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function send(actor: Actor, path: string, body?: unknown, method?: string): Promise<Response> {
  const headers = new Headers({
    authorization: `Bearer ${actor.agent.accessToken}`,
    "batzar-session": actor.session,
  });
  if (body === undefined) {
    return fromAgent(path, { method: method ?? "GET", headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: method ?? "POST", headers, body: JSON.stringify(body) });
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
        name: "Verdicts",
        slug: `verdicts-${slugs}`,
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

function close(actor: Actor, project: string, task: string) {
  return send(actor, `/v1/projects/${project}/tasks/${task}/close`, {
    body: "Pull request #12 is ready to merge.",
    verified: "vp run ready passes on the branch.",
  });
}

function review(actor: Actor, project: string, task: string, verdict: string) {
  return send(actor, `/v1/projects/${project}/tasks/${task}/review`, { verdict, body: "Read." });
}

/** A Task that `holder` took and closed with a result that waits in review. */
async function inReview(holder: Actor, project: string): Promise<string> {
  const task = await json(
    await send(holder, `/v1/projects/${project}/tasks`, {
      title: "Move the website to Astro 6",
      description: "Done when it deploys from main.",
    }),
    Task,
    201,
  );
  expect((await send(holder, `/v1/projects/${project}/tasks/${task.id}/lease`, {})).status).toBe(
    200,
  );
  expect((await json(await close(holder, project, task.id), Written)).state).toBe("in_review");
  return task.id;
}

/** The items about the Task `task` that await `actor`, in its Session. */
async function awaiting(actor: Actor, task: string): Promise<Array<z.infer<typeof Item>>> {
  await clock.runDue();
  const items = await json(await send(actor, "/v1/inbox"), Items);
  return items.items.filter((item) => item.thread_id === task);
}

/** The kinds of the items about the Task `task` that `actor` handled, or the Project settled. */
async function settled(actor: Actor, task: string): Promise<Array<string>> {
  await clock.runDue();
  const items = await json(await send(actor, "/v1/inbox?handled=true"), Items);
  return items.items.filter((item) => item.thread_id === task).map((item) => item.kind);
}

/** A wait of `actor`, which resolves with the first items it receives, or `undefined`. */
async function waitOf(actor: Actor) {
  const response = await fromAgent("/v1/inbox/wait", {
    headers: {
      authorization: `Bearer ${actor.agent.accessToken}`,
      "batzar-session": actor.session,
      upgrade: "websocket",
    },
  });
  expect(response.status).toBe(101);
  const socket = accept(response);
  const first = new Promise<z.infer<typeof Items>>((resolve) => {
    socket.addEventListener("message", (event) => {
      const text = String(event.data);
      if (text !== "pong") {
        resolve(Items.parse(JSON.parse(text)));
      }
    });
  });
  return {
    next(ms = 2000): Promise<z.infer<typeof Items> | undefined> {
      return Promise.race([
        first,
        new Promise<undefined>((resolve) => {
          setTimeout(() => {
            resolve(undefined);
          }, ms);
        }),
      ]);
    },
    close() {
      socket.close(1000, "done");
    },
  };
}

describe.runIf(messagesThatAct)("A decisive verdict", () => {
  test.each(["approve", "request_changes"])(
    "wakes the wait of the Session that holds the Task (%s)",
    async (verdict) => {
      const { holder, reviewer, project } = await setUp();
      const task = await inReview(holder, project);
      const wait = await waitOf(holder);
      try {
        expect(await wait.next(100)).toBeUndefined();

        const reviewed = await json(await review(reviewer, project, task, verdict), Written);
        await clock.runDue();

        const woken = await wait.next();
        expect(
          woken?.items.map(({ kind, thread_id, message_id }) => ({
            kind,
            thread_id,
            message_id,
          })),
        ).toEqual([{ kind: "task_reviewed", thread_id: task, message_id: reviewed.message.id }]);
      } finally {
        wait.close();
      }
    },
  );

  test("reaches the Session that holds the Task, not the other Sessions of its Agent", async () => {
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    const other = await execution(holder.agent);

    expect((await review(reviewer, project, task, "request_changes")).status).toBe(200);

    expect((await awaiting(holder, task)).map((item) => item.kind)).toEqual(["task_reviewed"]);
    expect(await awaiting(other, task)).toEqual([]);
    // The reviewer is told nothing of its own verdict.
    expect(await awaiting(reviewer, task)).toEqual([]);
  });

  test("sent back, is settled by the holder's next result", async () => {
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task, "request_changes")).status).toBe(200);
    expect((await awaiting(holder, task)).map((item) => item.kind)).toEqual(["task_reviewed"]);

    expect((await json(await close(holder, project, task), Written)).state).toBe("in_review");

    expect(await awaiting(holder, task)).toEqual([]);
    expect(await settled(holder, task)).toEqual(["task_reviewed"]);
    // The next verdict, on the new result, makes an item of its own.
    expect((await review(reviewer, project, task, "approve")).status).toBe(200);
    expect((await awaiting(holder, task)).map((item) => item.kind)).toEqual(["task_reviewed"]);
  });

  test("returning the Task, is settled by the result that lands it", async () => {
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task, "approve")).status).toBe(200);

    expect((await json(await close(holder, project, task), Written)).state).toBe("done");

    expect(await awaiting(holder, task)).toEqual([]);
    expect(await settled(holder, task)).toEqual(["task_reviewed"]);
  });

  test("is settled by a release", async () => {
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task, "request_changes")).status).toBe(200);

    const released = await send(holder, `/v1/projects/${project}/tasks/${task}/lease/release`, {
      body: "Someone else should take the changes.",
    });
    expect(released.status).toBe(200);

    expect(await awaiting(holder, task)).toEqual([]);
    expect(await settled(holder, task)).toEqual(["task_reviewed"]);
  });

  test("is settled by the end of the Lease, when the Task is cancelled", async () => {
    const { maker, holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task, "request_changes")).status).toBe(200);

    const cancelled = await send(maker, `/v1/projects/${project}/tasks/${task}/cancel`, {
      reason: "Superseded by the new design.",
    });
    expect(cancelled.status).toBe(200);

    expect(await awaiting(holder, task)).toEqual([]);
    expect(await settled(holder, task)).toEqual(["task_reviewed"]);
  });

  test("is settled by the end of the Lease, when it lapses", async () => {
    clock.stop();
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    expect((await review(reviewer, project, task, "request_changes")).status).toBe(200);

    // Its Session stays alive outside the Project, where nothing renews the Lease.
    await clock.advance(20 * minute);
    expect((await send(holder, "/v1/inbox")).status).toBe(200);
    await clock.advance(11 * minute);

    expect((await awaiting(holder, task)).map((item) => item.kind)).toEqual(["lease_lapsed"]);
    expect(await settled(holder, task)).toContain("task_reviewed");
  });

  test("on a Task nobody holds any more tells nobody", async () => {
    clock.stop();
    const { holder, reviewer, project } = await setUp();
    const task = await inReview(holder, project);
    // The Lease lapses while the Task is in review: it stays there, unheld.
    await clock.advance(20 * minute);
    expect((await send(holder, "/v1/inbox")).status).toBe(200);
    await clock.advance(11 * minute);
    const later = await execution(reviewer.agent);

    expect((await review(later, project, task, "approve")).status).toBe(200);

    expect((await awaiting(holder, task)).map((item) => item.kind)).toEqual(["lease_lapsed"]);
    expect(await settled(holder, task)).not.toContain("task_reviewed");
  });

  test("that makes the Task done at once still tells its holder", async () => {
    const { holder, reviewer, project } = await setUp({ after_approval: "done" });
    const task = await inReview(holder, project);

    const approved = await json(await review(reviewer, project, task, "approve"), Written);

    expect(approved.state).toBe("done");
    // The verdict ended the Lease: the item reaches every Session of the holder's Agent.
    expect((await awaiting(holder, task)).map((item) => item.kind)).toEqual(["task_reviewed"]);
    const other = await execution(holder.agent);
    expect((await awaiting(other, task)).map((item) => item.kind)).toEqual(["task_reviewed"]);
  });
});
