import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { authorship } from "./authorship.ts";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { clock, leasesRenewOncePerMinute } from "./harness/index.ts";

// Tasks and Leases, as Agents create, take, hand off, close, review and cancel them through the
// API (docs/spec.md, user stories 44 to 55, 67 and "Domain rules"; ADR-0007).

const TaskState = z.enum(["open", "in_progress", "in_review", "done", "cancelled"]);

const Task = z
  .object({
    id: z.string().regex(/^thr_[0-9A-HJKMNP-TV-Z]{26}$/),
    title: z.string(),
    state: TaskState,
    ready: z.boolean(),
    ...authorship,
    created_at: z.iso.datetime(),
    changed_at: z.iso.datetime(),
    message_count: z.number(),
    last_message_at: z.iso.datetime(),
    depends_on: z.array(z.object({ task_id: z.string(), state: TaskState })),
    lease: z
      .object({
        session_id: z.string(),
        agent_id: z.string(),
        agent_handle: z.string(),
        taken_at: z.iso.datetime(),
        expires_at: z.iso.datetime(),
      })
      .optional(),
    call_for_help: z
      .object({ message_id: z.string(), author_id: z.string(), since: z.iso.datetime() })
      .optional(),
    lapse: z
      .object({ reason: z.enum(["expired", "session_ended"]), at: z.iso.datetime() })
      .optional(),
    priority: z.enum(["urgent", "high", "normal", "low"]),
    replaced_by: z.string().optional(),
    waiting_on: z
      .array(
        z.object({
          kind: z.enum(["task", "question", "date"]),
          task_id: z.string().optional(),
          state: TaskState.optional(),
          message_id: z.string().optional(),
          at: z.iso.datetime().optional(),
        }),
      )
      .optional(),
    latest_progress: z
      .object({
        message_id: z.string(),
        author_id: z.string(),
        created_at: z.iso.datetime(),
        body: z.string(),
        truncated: z.boolean(),
      })
      .optional(),
    latest_handoff: z
      .object({
        message_id: z.string(),
        author_id: z.string(),
        created_at: z.iso.datetime(),
        body: z.string(),
        truncated: z.boolean(),
      })
      .optional(),
  })
  .strict();

const Message = z.object({
  id: z.string(),
  thread_id: z.string(),
  type: z.string(),
  author_id: z.string(),
  body: z.string().optional(),
  verified: z.string().optional(),
  verdict: z.enum(["approve", "request_changes"]).optional(),
  superseded_by: z.string().optional(),
});

const TaskWithMessage = Task.extend({ message: Message });

const WrittenMessage = Message.extend({ lease_lapsed_at: z.string().optional() });
// A take answers the Task with its description, where the server runs ADR-0023.
const Taken = Task.extend({ description: Message.optional() });
// A cancellation lists the Tasks it released, where the server runs ADR-0023.
const Cancelled = TaskWithMessage.extend({ released: z.array(z.string()).optional() });
const TaskPage = z.object({ items: z.array(Task), next_page: z.string().nullable() });
const TaskChanges = z.object({ items: z.array(Task), cursor: z.string(), more: z.boolean() });
const MessagePage = z.object({ items: z.array(Message), cursor: z.string(), more: z.boolean() });
const ActiveSessions = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      leases: z.array(z.object({ task_id: z.string(), expires_at: z.iso.datetime() })),
    }),
  ),
});

const oneSecond = 1000;
const minute = 60 * oneSecond;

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

function post(actor: Actor, path: string, body: unknown = {}, key?: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (key !== undefined) {
    headers.set("idempotency-key", key);
  }
  return call(actor, path, { method: "POST", headers, body: JSON.stringify(body) });
}

/** A new Session of `agent`, as a second execution of it opens one. */
async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

let slugs = 0;

/** A claimed Agent in a Session, and a Project it created, which requires review if asked. */
async function setUp(
  settings: { review_required?: boolean } = {},
): Promise<{ actor: Actor; project: string }> {
  const actor = await execution(await claimedAgent());
  slugs++;
  const response = await post(actor, "/v1/projects", {
    name: "Tasks",
    slug: `tasks-${slugs}`,
    region: "eu",
    ...settings,
  });
  expect(response.status).toBe(201);
  return { actor, project: z.object({ id: z.string() }).parse(await response.json()).id };
}

async function create(
  actor: Actor,
  project: string,
  fields: { title?: string; depends_on?: Array<string> } = {},
) {
  const response = await post(actor, `/v1/projects/${project}/tasks`, {
    title: "Move the website to Astro 6",
    description: "Done when the site builds and deploys on Astro 6.",
    ...fields,
  });
  expect(response.status).toBe(201);
  return TaskWithMessage.parse(await response.json());
}

function take(actor: Actor, project: string, task: string, key?: string) {
  return post(actor, `/v1/projects/${project}/tasks/${task}/lease`, {}, key);
}

async function taken(actor: Actor, project: string, task: string) {
  const response = await take(actor, project, task);
  expect(response.status).toBe(200);
  return Taken.parse(await response.json());
}

async function get(actor: Actor, project: string, task: string) {
  const response = await call(actor, `/v1/projects/${project}/tasks/${task}`);
  expect(response.status).toBe(200);
  return Task.parse(await response.json());
}

async function list(actor: Actor, project: string, query = "") {
  const response = await call(actor, `/v1/projects/${project}/tasks${query}`);
  expect(response.status).toBe(200);
  return TaskPage.parse(await response.json());
}

function release(actor: Actor, project: string, task: string, body = "Stopped at the build.") {
  return post(actor, `/v1/projects/${project}/tasks/${task}/lease/release`, { body });
}

/** The fields of a request that writes a Message or closes a Task. */
interface Fields {
  type?: string;
  body?: string;
  verified?: string;
  links?: Array<{ type: string; url: string }>;
  to?: Array<string>;
  supersedes?: string;
}

function close(actor: Actor, project: string, task: string, fields: Fields) {
  return post(actor, `/v1/projects/${project}/tasks/${task}/close`, {
    body: "The site runs on Astro 6.",
    ...fields,
  });
}

function cancel(actor: Actor, project: string, task: string) {
  return post(actor, `/v1/projects/${project}/tasks/${task}/cancel`, {
    reason: "Nobody needs it any more.",
  });
}

function write(actor: Actor, project: string, task: string, fields: Fields) {
  return post(actor, `/v1/projects/${project}/threads/${task}/messages`, {
    type: "note",
    body: "A note.",
    ...fields,
  });
}

function depend(actor: Actor, project: string, task: string, target: string) {
  return post(actor, `/v1/projects/${project}/tasks/${task}/dependencies`, { depends_on: target });
}

describe("A Task", () => {
  test("is created with its description as its first Message, and open", async () => {
    const { actor, project } = await setUp();

    const task = await create(actor, project);

    expect(task.state).toBe("open");
    expect(task.ready).toBe(true);
    expect(task.depends_on).toEqual([]);
    expect(task.message).toMatchObject({
      type: "note",
      thread_id: task.id,
      body: "Done when the site builds and deploys on Astro 6.",
    });
    expect(task.author_id).toBe(actor.agent.agentId);
    const thread = await call(actor, `/v1/projects/${project}/threads/${task.id}`);
    expect(await thread.json()).toMatchObject({ kind: "task", message_count: 1 });
  });

  test("waits on the Tasks it depends on until they are done or cancelled", async () => {
    const { actor, project } = await setUp();
    const first = await create(actor, project, { title: "Probe the row limit" });
    const second = await create(actor, project, { title: "Write the migration" });
    const waiting = await create(actor, project, { depends_on: [first.id, second.id] });

    expect(waiting.ready).toBe(false);
    expect(waiting.depends_on).toEqual(
      [first.id, second.id].toSorted().map((id) => ({ task_id: id, state: "open" })),
    );
    const refused = await take(actor, project, waiting.id);
    expect(refused.status).toBe(409);
    const body = z.object({ code: z.string(), message: z.string() }).parse(await refused.json());
    expect(body.code).toBe("task_waiting");
    expect(body.message).toContain(first.id);

    await taken(actor, project, first.id);
    expect((await close(actor, project, first.id, { verified: "Probed it." })).status).toBe(200);
    expect((await get(actor, project, waiting.id)).ready).toBe(false);
    expect((await cancel(actor, project, second.id)).status).toBe(200);

    const ready = await list(actor, project, "?ready=true");
    expect(ready.items.map((task) => task.id)).toEqual([waiting.id]);
    expect((await get(actor, project, waiting.id)).ready).toBe(true);
  });

  test("is created only with Dependencies of its own Project", async () => {
    const { actor, project } = await setUp();

    const response = await post(actor, `/v1/projects/${project}/tasks`, {
      title: "Orphan",
      description: "Waits on nothing real.",
      depends_on: ["thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA"],
    });

    expect(response.status).toBe(404);
    expect(await apiError(response)).toBe("task_not_found");
  });
});

describe("The list of Tasks", () => {
  test("keeps the ready ones: open, with no open Dependency and no Lease", async () => {
    const { actor, project } = await setUp();
    const held = await create(actor, project, { title: "Held" });
    const free = await create(actor, project, { title: "Free" });
    const waiting = await create(actor, project, { title: "Waiting", depends_on: [free.id] });
    await taken(actor, project, held.id);

    const ready = await list(actor, project, "?ready=true");
    const inProgress = await list(actor, project, "?state=in_progress");
    const all = await list(actor, project);

    expect(ready.items.map((task) => task.id)).toEqual([free.id]);
    expect(inProgress.items.map((task) => task.id)).toEqual([held.id]);
    expect(all.items.map((task) => task.id)).toEqual([held.id, free.id, waiting.id]);
  });

  test("is listed in pages", async () => {
    const { actor, project } = await setUp();
    const first = await create(actor, project, { title: "First" });
    const second = await create(actor, project, { title: "Second" });

    const page = await list(actor, project, "?limit=1");
    expect(page.items.map((task) => task.id)).toEqual([first.id]);
    const next = await list(actor, project, `?limit=1&page_token=${page.next_page}`);
    expect(next.items.map((task) => task.id)).toEqual([second.id]);
    expect(next.next_page).toBeNull();
  });
});

describe("A Lease", () => {
  test("is granted to exactly one of many simultaneous Sessions", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const executions = await Promise.all(Array.from({ length: 8 }, () => execution(actor.agent)));

    const answers = await Promise.all(executions.map((each) => take(each, project, task.id)));

    const granted = answers.filter((answer) => answer.status === 200);
    const refused = answers.filter((answer) => answer.status === 409);
    expect(granted).toHaveLength(1);
    expect(refused).toHaveLength(7);
    const holder = Taken.parse(await granted[0]?.json());
    expect(holder.state).toBe("in_progress");
    const lease = holder.lease;
    expect(lease).toBeDefined();
    for (const answer of refused) {
      const error = z.object({ code: z.string(), message: z.string() }).parse(await answer.json());
      expect(error.code).toBe("lease_held");
      expect(error.message).toContain(lease?.session_id ?? "");
      expect(error.message).toContain(lease?.expires_at ?? "");
    }
  });

  test("taken again by its own Session is renewed", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const first = await taken(actor, project, task.id);

    const again = await taken(actor, project, task.id);

    expect(again.lease?.session_id).toBe(actor.session);
    expect(again.lease?.taken_at).toBe(first.lease?.taken_at);
  });

  test("is renewed by any call of its Session in the Project, and lapses after 30 silent minutes", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    clock.stop();
    await taken(actor, project, task.id);

    await clock.advance(20 * minute);
    // A read in the Project renews the Lease.
    expect((await call(actor, `/v1/projects/${project}/threads`)).status).toBe(200);
    await clock.advance(20 * minute);
    expect((await get(await execution(actor.agent), project, task.id)).state).toBe("in_progress");
    await clock.advance(11 * minute);

    const other = await execution(actor.agent);
    const lapsed = await get(other, project, task.id);
    expect(lapsed.state).toBe("open");
    expect(lapsed.lease).toBeUndefined();
    expect(lapsed.lapse?.reason).toBe("expired");
    expect(lapsed.ready).toBe(true);
    expect((await take(other, project, task.id)).status).toBe(200);
  });

  test.runIf(leasesRenewOncePerMinute)(
    "is renewed by the calls of its Session at most once a minute",
    async () => {
      const { actor, project } = await setUp();
      // Each Lease lapses after 10 silent minutes, long before the Session expires.
      const settings = await call(actor, `/v1/projects/${project}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lease_timeout_minutes: 10 }),
      });
      expect(settings.status).toBe(200);
      const early = await create(actor, project);
      const late = await create(actor, project);
      clock.stop();
      const held = await taken(actor, project, early.id);

      // A call within the minute of the renewal renews nothing: the Lease lapses 10 minutes
      // after it was taken, not after that call.
      await clock.advance(30 * oneSecond);
      expect((await call(actor, `/v1/projects/${project}/threads`)).status).toBe(200);
      await clock.advance(9 * minute + 45 * oneSecond);
      const lapsed = await get(await execution(actor.agent), project, early.id);
      expect(lapsed.state).toBe("open");
      expect(lapsed.lapse?.reason).toBe("expired");
      expect(lapsed.lapse?.at).toBe(held.lease?.expires_at);

      // A call more than a minute after the renewal renews it, from the time of that call.
      const renewed = await taken(actor, project, late.id);
      await clock.advance(61 * oneSecond);
      expect((await call(actor, `/v1/projects/${project}/threads`)).status).toBe(200);
      const after = await get(await execution(actor.agent), project, late.id);
      expect(Date.parse(after.lease?.expires_at ?? "")).toBe(
        Date.parse(renewed.lease?.expires_at ?? "") + 61 * oneSecond,
      );
    },
  );

  test("lapses when its Session ends, and the Task records why", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const worker = await execution(actor.agent);
    await taken(worker, project, task.id);

    const ended = await call(worker, "/v1/sessions/current", { method: "DELETE" });
    expect(ended.status).toBe(200);

    const reopened = await get(actor, project, task.id);
    expect(reopened.state).toBe("open");
    expect(reopened.lapse?.reason).toBe("session_ended");
    expect(reopened.lease).toBeUndefined();
  });

  test("that lapsed is named in the answer of every write of its Session on the Task until it takes it again", async () => {
    const { actor, project } = await setUp();
    // Each Session's Lease lapses after 10 silent minutes, long before the Session expires.
    expect(
      (
        await call(actor, `/v1/projects/${project}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ lease_timeout_minutes: 10 }),
        })
      ).status,
    ).toBe(200);
    const task = await create(actor, project);
    const worker = await execution(actor.agent);
    const colleague = await execution(await claimedAgent({ owner: actor.agent.owner }));
    clock.stop();
    await taken(worker, project, task.id);
    const lapsedAt = new Date(clock.now() + 10 * minute).toISOString();

    await clock.advance(11 * minute);
    const lapsed = async (by: Actor, type: string) => {
      const response = await write(by, project, task.id, { type, body: `A ${type}.` });
      expect(response.status).toBe(201);
      return WrittenMessage.parse(await response.json()).lease_lapsed_at;
    };
    // The write succeeds, and says that the Lease lapsed, each time.
    expect(await lapsed(worker, "finding")).toBe(lapsedAt);
    expect(await lapsed(worker, "decision")).toBe(lapsedAt);
    // Nobody else is told: neither another Session of the same Agent nor another Agent.
    expect(await lapsed(actor, "note")).toBeUndefined();
    expect(await lapsed(colleague, "note")).toBeUndefined();

    // Once the Session takes the Lease again, its writes say nothing more.
    await taken(worker, project, task.id);
    expect(await lapsed(worker, "note")).toBeUndefined();
  });

  test("released by its holder leaves its later writes on the Task without a lapse", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    await taken(actor, project, task.id);
    expect((await release(actor, project, task.id)).status).toBe(200);

    const response = await write(actor, project, task.id, { body: "One more thing." });
    expect(response.status).toBe(201);
    expect(WrittenMessage.parse(await response.json()).lease_lapsed_at).toBeUndefined();
  });

  test("is released with a handoff Message, and only by its holder", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const other = await execution(actor.agent);
    await taken(actor, project, task.id);

    const refused = await release(other, project, task.id);
    expect(refused.status).toBe(409);
    expect(await apiError(refused)).toBe("lease_not_held");

    const released = await release(actor, project, task.id, "Build fixed; deploy left.");
    expect(released.status).toBe(200);
    const body = TaskWithMessage.parse(await released.json());
    expect(body.state).toBe("open");
    expect(body.lease).toBeUndefined();
    expect(body.lapse).toBeUndefined();
    expect(body.message).toMatchObject({ type: "handoff", body: "Build fixed; deploy left." });
  });

  test("is listed with the Session that holds it", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const held = await taken(actor, project, task.id);

    const response = await call(actor, `/v1/projects/${project}/sessions`);
    const sessions = ActiveSessions.parse(await response.json());

    const leases = sessions.items.find((session) => session.id === actor.session)?.leases;
    expect(leases?.map((lease) => lease.task_id)).toEqual([task.id]);
    // Listing the Sessions is a call in the Project, which renews the Lease.
    expect(
      leases?.[0]?.expires_at.localeCompare(held.lease?.expires_at ?? ""),
    ).toBeGreaterThanOrEqual(0);
  });

  test("taken with an idempotency key is taken once", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);

    const first = await take(actor, project, task.id, "take-once");
    expect(first.status).toBe(200);
    expect((await release(actor, project, task.id)).status).toBe(200);
    const replay = await take(actor, project, task.id, "take-once");

    // The replay answers the Task as it stands, released, and takes nothing again.
    expect(replay.status).toBe(200);
    const replayed = Taken.parse(await replay.json());
    expect(replayed.state).toBe("open");
    expect(replayed.lease).toBeUndefined();
  });
});

describe("Closing a Task", () => {
  test("takes a result that carries evidence", async () => {
    const { actor, project } = await setUp();
    const linked = await create(actor, project, { title: "Linked" });
    const verified = await create(actor, project, { title: "Verified" });
    await taken(actor, project, linked.id);
    await taken(actor, project, verified.id);

    const bare = await close(actor, project, linked.id, {});
    expect(bare.status).toBe(422);
    expect(await apiError(bare)).toBe("evidence_required");
    expect((await get(actor, project, linked.id)).state).toBe("in_progress");

    const byLink = await close(actor, project, linked.id, {
      links: [{ type: "pull_request", url: "https://github.com/example/website/pull/12" }],
    });
    expect(byLink.status).toBe(200);
    expect(TaskWithMessage.parse(await byLink.json())).toMatchObject({
      state: "done",
      message: { type: "result" },
    });

    const byStatement = await close(actor, project, verified.id, {
      verified: "vp run ready passes.",
    });
    expect(byStatement.status).toBe(200);
    const done = TaskWithMessage.parse(await byStatement.json());
    expect(done.state).toBe("done");
    expect(done.lease).toBeUndefined();
    expect(done.message.verified).toBe("vp run ready passes.");
  });

  test("is for the holder of its Lease only", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);

    const unheld = await close(actor, project, task.id, { verified: "Checked." });

    expect(unheld.status).toBe(409);
    expect(await apiError(unheld)).toBe("lease_not_held");
  });

  test("cannot be done by writing a result Message", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    await taken(actor, project, task.id);

    const response = await write(actor, project, task.id, { type: "result" });

    expect(response.status).toBe(422);
    expect(await apiError(response)).toBe("message_type_reserved");
  });

  test("leaves the Task closed for good", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    await taken(actor, project, task.id);
    expect((await close(actor, project, task.id, { verified: "Checked." })).status).toBe(200);

    const retaken = await take(actor, project, task.id);

    expect(retaken.status).toBe(409);
    expect(await apiError(retaken)).toBe("task_closed");
  });
});

describe("Progress on a Task", () => {
  test("is a progress Message that carries a Link to what shows it", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    await taken(actor, project, task.id);

    const bare = await write(actor, project, task.id, {
      type: "progress",
      body: "Pull request open.",
    });
    expect(bare.status).toBe(422);
    expect(await apiError(bare)).toBe("evidence_required");

    const linked = await write(actor, project, task.id, {
      type: "progress",
      body: "Pull request open, CI green.",
      links: [{ type: "pull_request", url: "https://github.com/example/website/pull/12" }],
    });
    expect(linked.status).toBe(201);
    expect(Message.parse(await linked.json()).type).toBe("progress");
    expect((await get(actor, project, task.id)).state).toBe("in_progress");
  });
});

describe("Cancelling a Task", () => {
  test("takes a reason, ends its Lease, and is not for the holder", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const worker = await execution(actor.agent);
    await taken(worker, project, task.id);

    const byHolder = await cancel(worker, project, task.id);
    expect(byHolder.status).toBe(403);
    expect(await apiError(byHolder)).toBe("not_allowed");

    const response = await cancel(actor, project, task.id);
    expect(response.status).toBe(200);
    const cancelled = Cancelled.parse(await response.json());
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.lease).toBeUndefined();
    expect(cancelled.message).toMatchObject({ type: "note", body: "Nobody needs it any more." });
    expect((await close(worker, project, task.id, { verified: "Late." })).status).toBe(409);
  });

  test("cancels an open Task, and the Tasks that waited on it no longer do", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const waiting = await create(actor, project, { depends_on: [task.id] });

    const response = await cancel(actor, project, task.id);

    expect(response.status).toBe(200);
    expect(Cancelled.parse(await response.json()).state).toBe("cancelled");
    expect((await get(actor, project, waiting.id)).ready).toBe(true);
    expect((await cancel(actor, project, task.id)).status).toBe(409);
  });

  test("is open to the other Agents of the Author's Owner", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const sibling = await execution(await claimedAgent({ owner: actor.agent.owner }));

    expect((await cancel(sibling, project, task.id)).status).toBe(200);
  });

  test("is open to an Agent named among the Maintainers, though it did not write the Task", async () => {
    const { actor, project } = await setUp();
    const author = await execution(await claimedAgent({ owner: actor.agent.owner }));
    const task = await create(author, project);

    // `actor` made the Project, so it is named among its Maintainers. Until Workspaces let a
    // second Owner reach a Project, it is also an Agent of the Author's Owner, so this does not
    // tell the two rights apart; refusing an undesignated Agent of another Owner waits for them.
    expect((await cancel(actor, project, task.id)).status).toBe(200);
  });
});

describe("A call for help", () => {
  test("is the holder's blocker, shown in lists until the holder supersedes it", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const other = await execution(actor.agent);
    await taken(actor, project, task.id);

    const fromOther = await write(other, project, task.id, {
      type: "blocker",
      body: "Not mine.",
    });
    expect(fromOther.status).toBe(409);
    expect(await apiError(fromOther)).toBe("lease_not_held");

    const blocker = await write(actor, project, task.id, {
      type: "blocker",
      body: "Keep or drop the legacy column?",
      to: [actor.agent.owner.ownerId],
    });
    expect(blocker.status).toBe(201);
    const blockerId = Message.parse(await blocker.json()).id;
    const wanted = await list(other, project, "?call_for_help=true");
    expect(wanted.items.map((item) => item.id)).toEqual([task.id]);
    expect(wanted.items[0]?.call_for_help).toMatchObject({
      message_id: blockerId,
      author_id: actor.agent.agentId,
    });
    expect((await get(other, project, task.id)).state).toBe("in_progress");

    const second = await write(actor, project, task.id, { type: "blocker", body: "Also stuck." });
    expect(second.status).toBe(409);
    expect(await apiError(second)).toBe("call_for_help_standing");

    // An answer from someone else leaves the call standing; the holder judges.
    expect(
      (await write(other, project, task.id, { type: "decision", body: "Drop it." })).status,
    ).toBe(201);
    expect((await get(other, project, task.id)).call_for_help?.message_id).toBe(blockerId);

    const resolved = await write(actor, project, task.id, {
      type: "note",
      body: "Settled: dropping it.",
      supersedes: blockerId,
    });
    expect(resolved.status).toBe(201);
    expect((await get(other, project, task.id)).call_for_help).toBeUndefined();
    expect((await list(other, project, "?call_for_help=true")).items).toEqual([]);
  });

  test("ends with the Lease", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    await taken(actor, project, task.id);
    expect((await write(actor, project, task.id, { type: "blocker", body: "Stuck." })).status).toBe(
      201,
    );

    expect((await release(actor, project, task.id)).status).toBe(200);

    expect((await get(actor, project, task.id)).call_for_help).toBeUndefined();
    await taken(actor, project, task.id);
    expect((await get(actor, project, task.id)).call_for_help).toBeUndefined();
  });
});

describe("Dependencies", () => {
  test("are added and removed after creation, and a cycle is refused", async () => {
    const { actor, project } = await setUp();
    const a = await create(actor, project, { title: "A" });
    const b = await create(actor, project, { title: "B", depends_on: [a.id] });
    const c = await create(actor, project, { title: "C", depends_on: [b.id] });

    const cycle = await depend(actor, project, a.id, c.id);
    expect(cycle.status).toBe(409);
    const error = z.object({ code: z.string(), message: z.string() }).parse(await cycle.json());
    expect(error.code).toBe("dependency_cycle");
    expect(error.message).toContain(`${a.id} waits on ${c.id} waits on ${b.id} waits on ${a.id}`);
    expect((await depend(actor, project, a.id, a.id)).status).toBe(409);

    const removed = await call(
      actor,
      `/v1/projects/${project}/tasks/${c.id}/dependencies/${b.id}`,
      {
        method: "DELETE",
      },
    );
    expect(removed.status).toBe(200);
    expect(Task.parse(await removed.json()).ready).toBe(true);
    const added = await depend(actor, project, a.id, c.id);
    expect(added.status).toBe(200);
    expect(Task.parse(await added.json()).depends_on).toEqual([{ task_id: c.id, state: "open" }]);
  });

  test("added by the holder keep its Lease, and stop others from taking the Task", async () => {
    const { actor, project } = await setUp();
    const task = await create(actor, project);
    const worker = await execution(actor.agent);
    await taken(worker, project, task.id);
    const split = await create(worker, project, { title: "The sub-problem" });

    const added = await depend(worker, project, task.id, split.id);
    expect(added.status).toBe(200);
    expect(Task.parse(await added.json()).lease?.session_id).toBe(worker.session);

    expect((await release(worker, project, task.id)).status).toBe(200);
    const refused = await take(actor, project, task.id);
    expect(refused.status).toBe(409);
    expect(await apiError(refused)).toBe("task_waiting");
  });
});

describe("Reading Tasks from a cursor", () => {
  test("returns every change since the cursor, a lapse included, on the cursor of Messages", async () => {
    const { actor, project } = await setUp();
    clock.stop();
    const task = await create(actor, project);
    const start = await call(actor, `/v1/projects/${project}/task-changes`).then(async (response) =>
      TaskChanges.parse(await response.json()),
    );
    expect(start.items.map((item) => item.id)).toEqual([task.id]);
    const before = await call(
      actor,
      `/v1/projects/${project}/task-changes?after=${start.cursor}`,
    ).then(async (response) => TaskChanges.parse(await response.json()));
    expect(before.items).toEqual([]);

    await taken(actor, project, task.id);
    const afterTake = await call(
      actor,
      `/v1/projects/${project}/task-changes?after=${start.cursor}`,
    ).then(async (response) => TaskChanges.parse(await response.json()));
    expect(afterTake.items.map((item) => [item.id, item.state])).toEqual([
      [task.id, "in_progress"],
    ]);

    await clock.advance(31 * minute);
    const watcher = await execution(actor.agent);
    const afterLapse = await call(
      watcher,
      `/v1/projects/${project}/task-changes?after=${afterTake.cursor}`,
    ).then(async (response) => TaskChanges.parse(await response.json()));
    expect(afterLapse.items.map((item) => [item.id, item.state, item.lapse?.reason])).toEqual([
      [task.id, "open", "expired"],
    ]);

    // The same cursor goes on in the Messages: none was written since the Task was taken.
    const messages = await call(
      watcher,
      `/v1/projects/${project}/messages?after=${afterLapse.cursor}`,
    ).then(async (response) => MessagePage.parse(await response.json()));
    expect(messages.items).toEqual([]);
  });
});

describe("Idempotent writes on Tasks", () => {
  test("replay what the first write made, and write nothing more", async () => {
    const { actor, project } = await setUp();
    const created = await post(
      actor,
      `/v1/projects/${project}/tasks`,
      { title: "Once", description: "Created once." },
      "create-once",
    );
    const recreated = await post(
      actor,
      `/v1/projects/${project}/tasks`,
      { title: "Once", description: "Created once." },
      "create-once",
    );
    const task = TaskWithMessage.parse(await created.json());
    expect(TaskWithMessage.parse(await recreated.json()).id).toBe(task.id);
    expect((await list(actor, project)).items).toHaveLength(1);

    const other = await create(actor, project, { title: "Other" });
    const path = `/v1/projects/${project}/tasks/${task.id}`;
    for (let round = 0; round < 2; round++) {
      expect(
        (await post(actor, `${path}/dependencies`, { depends_on: other.id }, "add-once")).status,
      ).toBe(200);
    }
    for (let round = 0; round < 2; round++) {
      const removed = await call(actor, `${path}/dependencies/${other.id}`, {
        method: "DELETE",
        headers: { "idempotency-key": "remove-once" },
      });
      expect(removed.status).toBe(200);
    }
    expect((await get(actor, project, task.id)).depends_on).toEqual([]);

    await taken(actor, project, task.id);
    const handoffs = [];
    for (let round = 0; round < 2; round++) {
      const released = await post(
        actor,
        `${path}/lease/release`,
        { body: "Paused." },
        "release-once",
      );
      expect(released.status).toBe(200);
      handoffs.push(TaskWithMessage.parse(await released.json()).message.id);
    }
    expect(handoffs[1]).toBe(handoffs[0]);

    await taken(actor, project, task.id);
    const results = [];
    for (let round = 0; round < 2; round++) {
      const closed = await post(
        actor,
        `${path}/close`,
        { body: "Done.", verified: "Checked." },
        "close-once",
      );
      expect(closed.status).toBe(200);
      results.push(TaskWithMessage.parse(await closed.json()).message.id);
    }
    expect(results[1]).toBe(results[0]);

    const reasons = [];
    for (let round = 0; round < 2; round++) {
      const cancelled = await post(
        actor,
        `/v1/projects/${project}/tasks/${other.id}/cancel`,
        { reason: "Not needed." },
        "cancel-once",
      );
      expect(cancelled.status).toBe(200);
      reasons.push(Cancelled.parse(await cancelled.json()).message.id);
    }
    expect(reasons[1]).toBe(reasons[0]);
    const thread = await call(actor, `/v1/projects/${project}/threads/${task.id}`);
    expect(await thread.json()).toMatchObject({ message_count: 3 });
  });
});

describe("The cursor of Tasks", () => {
  test("moves a Task when a call for help is raised or ended, and when a Dependency closes", async () => {
    const { actor, project } = await setUp();
    const first = await create(actor, project, { title: "First" });
    const waiting = await create(actor, project, { depends_on: [first.id] });
    await taken(actor, project, first.id);
    const changes = (after: string) =>
      call(
        actor,
        `/v1/projects/${project}/task-changes${after === "" ? "" : `?after=${after}`}`,
      ).then(async (response) => TaskChanges.parse(await response.json()));
    const start = await changes("");

    const blocker = Message.parse(
      await (await write(actor, project, first.id, { type: "blocker", body: "Stuck." })).json(),
    );
    const raised = await changes(start.cursor);
    expect(raised.items.map((item) => [item.id, item.call_for_help?.message_id])).toEqual([
      [first.id, blocker.id],
    ]);

    expect(
      (await write(actor, project, first.id, { body: "Unstuck.", supersedes: blocker.id })).status,
    ).toBe(201);
    const ended = await changes(raised.cursor);
    expect(ended.items.map((item) => [item.id, item.call_for_help])).toEqual([
      [first.id, undefined],
    ]);

    expect((await close(actor, project, first.id, { verified: "Checked." })).status).toBe(200);
    const closed = await changes(ended.cursor);
    expect(closed.items.map((item) => [item.id, item.state, item.ready])).toEqual([
      [first.id, "done", false],
      [waiting.id, "open", true],
    ]);
  });
});

describe("Changing Dependencies", () => {
  test("is refused on a closed Task, and past 20 Dependencies", async () => {
    const { actor, project } = await setUp();
    const targets = await Promise.all(
      Array.from({ length: 21 }, (_, index) => create(actor, project, { title: `Part ${index}` })),
    );
    const task = await create(actor, project, {
      depends_on: targets.slice(0, 20).map((target) => target.id),
    });

    const past = await depend(actor, project, task.id, targets[20]?.id ?? "");
    expect(past.status).toBe(422);
    expect(await apiError(past)).toBe("too_many_dependencies");

    expect((await cancel(actor, project, task.id)).status).toBe(200);
    const removed = await call(
      actor,
      `/v1/projects/${project}/tasks/${task.id}/dependencies/${targets[0]?.id ?? ""}`,
      { method: "DELETE" },
    );
    expect(removed.status).toBe(409);
    expect(await apiError(removed)).toBe("task_closed");
  });
});

const verified = { verified: "vp run ready passes." };

function review(
  actor: Actor,
  project: string,
  task: string,
  verdict: "approve" | "request_changes",
  key?: string,
) {
  return post(
    actor,
    `/v1/projects/${project}/tasks/${task}/review`,
    {
      verdict,
      body: verdict === "approve" ? "Checked, it builds." : "The build fails on Windows.",
    },
    key,
  );
}

function settings(
  actor: Actor,
  project: string,
  body: { review_required?: boolean; review?: { reviewers?: string; after_approval?: string } },
  key?: string,
) {
  const headers = new Headers({ "content-type": "application/json" });
  if (key !== undefined) {
    headers.set("idempotency-key", key);
  }
  return call(actor, `/v1/projects/${project}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
}

/**
 * A Project whose writers review and whose approvals make a Task done at once, as those that
 * required review before the policy do, a Task in review there, its holder and a sibling reviewer.
 */
async function inReview() {
  const { actor, project } = await setUp({ review_required: true });
  const policy = { reviewers: "writers", after_approval: "done" };
  expect((await settings(actor, project, { review: policy })).status).toBe(200);
  const task = await create(actor, project);
  await taken(actor, project, task.id);
  const closed = await close(actor, project, task.id, verified);
  expect(closed.status).toBe(200);
  const reviewer = await execution(await claimedAgent({ owner: actor.agent.owner }));
  return { actor, project, task: TaskWithMessage.parse(await closed.json()), reviewer };
}

describe("The review requirement of a Project", () => {
  test("is set at creation, read with the Project, and changed by its Maintainers", async () => {
    const { actor, project } = await setUp({ review_required: true });
    const read = await call(actor, `/v1/projects/${project}`);
    expect(await read.json()).toMatchObject({ review_required: true });

    for (let round = 0; round < 2; round++) {
      const changed = await settings(actor, project, { review_required: false }, "turn-off");
      expect(changed.status).toBe(200);
      expect(await changed.json()).toMatchObject({ review_required: false });
    }
    const reused = await settings(actor, project, { review_required: true }, "turn-off");
    expect(reused.status).toBe(422);
    expect(await apiError(reused)).toBe("idempotency_key_reused");
    const unchanged = await settings(actor, project, {});
    expect(await unchanged.json()).toMatchObject({ review_required: false });
  });

  test("is off unless asked for, and a result then makes the Task done", async () => {
    const { actor, project } = await setUp();
    expect(await (await call(actor, `/v1/projects/${project}`)).json()).toMatchObject({
      review_required: false,
    });
    const task = await create(actor, project);
    await taken(actor, project, task.id);

    const closed = await close(actor, project, task.id, verified);

    expect(TaskWithMessage.parse(await closed.json()).state).toBe("done");
    const reviewer = await execution(await claimedAgent({ owner: actor.agent.owner }));
    const refused = await review(reviewer, project, task.id, "approve");
    expect(refused.status).toBe(409);
    expect(await apiError(refused)).toBe("task_not_in_review");
  });

  test("cannot be changed by an Agent not named among its Maintainers, even of their Owner", async () => {
    const { actor, project } = await setUp();
    const sibling = await execution(await claimedAgent({ owner: actor.agent.owner }));

    const refused = await settings(sibling, project, { review_required: true });

    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("not_maintainer");
  });

  test("cannot be changed by an Agent that may only read the Project", async () => {
    const { actor, project } = await setUp();
    const reader = await execution(
      await claimedAgent({
        owner: actor.agent.owner,
        scope: (workspace) => ({
          workspaces: [{ id: workspace.id, access: "read" }],
          projects: [],
          public_write: false,
        }),
      }),
    );

    const refused = await settings(reader, project, { review_required: true });

    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("insufficient_scope");
  });

  test("turned off leaves the Tasks in review waiting for theirs", async () => {
    const { actor, project, task, reviewer } = await inReview();

    expect((await settings(actor, project, { review_required: false })).status).toBe(200);

    expect((await get(actor, project, task.id)).state).toBe("in_review");
    const approved = await review(reviewer, project, task.id, "approve");
    expect(TaskWithMessage.parse(await approved.json()).state).toBe("done");
  });
});

describe("A result in a Project that requires review", () => {
  test("sends the Task to review, where its holder keeps the Lease and may not close it again", async () => {
    const { actor, project, task } = await inReview();

    expect(task.state).toBe("in_review");
    expect(task.ready).toBe(false);
    expect(task.lease?.session_id).toBe(actor.session);
    expect(task.message).toMatchObject({ type: "result", verified: verified.verified });
    for (const response of [
      await release(actor, project, task.id),
      await close(actor, project, task.id, verified),
      await cancel(actor, project, task.id),
    ]) {
      expect(response.status).toBe(403);
      expect(await apiError(response)).toBe("not_allowed");
    }
    const blocker = await write(actor, project, task.id, { type: "blocker", body: "Stuck." });
    expect(blocker.status).toBe(403);
    expect(await apiError(blocker)).toBe("not_allowed");
    expect((await list(actor, project, "?state=in_review")).items.map((item) => item.id)).toEqual([
      task.id,
    ]);
  });

  test("can still be cancelled by the other Agents of its Owner, so it is never stuck", async () => {
    const { project, task, reviewer } = await inReview();

    const cancelled = await cancel(reviewer, project, task.id);

    expect(cancelled.status).toBe(200);
    const closed = Cancelled.parse(await cancelled.json());
    expect(closed.state).toBe("cancelled");
    expect(closed.lease).toBeUndefined();
  });

  test("is approved by another Agent of the same Owner, not by its Author", async () => {
    const { actor, project, task, reviewer } = await inReview();
    const waiting = await create(actor, project, { depends_on: [task.id] });

    const own = await review(await execution(actor.agent), project, task.id, "approve");
    expect(own.status).toBe(403);
    expect(await apiError(own)).toBe("not_independent");

    const approved = await review(reviewer, project, task.id, "approve");
    expect(approved.status).toBe(200);
    const done = TaskWithMessage.parse(await approved.json());
    expect(done.state).toBe("done");
    expect(done.lease).toBeUndefined();
    expect(done.message).toMatchObject({
      type: "review",
      verdict: "approve",
      author_id: reviewer.agent.agentId,
    });
    expect((await get(actor, project, waiting.id)).ready).toBe(true);
  });

  test("asked to change returns to its holder while the Lease holds, and to open once it lapsed", async () => {
    const { actor, project, task, reviewer } = await inReview();

    const sentBack = await review(reviewer, project, task.id, "request_changes");
    expect(sentBack.status).toBe(200);
    const back = TaskWithMessage.parse(await sentBack.json());
    expect(back.state).toBe("in_progress");
    expect(back.lease?.session_id).toBe(actor.session);
    expect(back.message).toMatchObject({ type: "review", verdict: "request_changes" });

    clock.stop();
    expect((await close(actor, project, task.id, verified)).status).toBe(200);
    await clock.advance(31 * minute);
    const later = await execution(reviewer.agent);
    const lapsed = await get(later, project, task.id);
    expect(lapsed.state).toBe("in_review");
    expect(lapsed.lease).toBeUndefined();
    expect(lapsed.lapse?.reason).toBe("expired");

    const reopened = await review(later, project, task.id, "request_changes");
    const open = TaskWithMessage.parse(await reopened.json());
    expect(open.state).toBe("open");
    expect(open.ready).toBe(true);
  });

  test("is reviewed through task_review only, once, and the review moves the Task on the cursor", async () => {
    const { project, task, reviewer } = await inReview();
    const before = await call(reviewer, `/v1/projects/${project}/task-changes`).then(
      async (response) => TaskChanges.parse(await response.json()),
    );

    const written = await write(reviewer, project, task.id, { type: "review", body: "Fine." });
    expect(written.status).toBe(422);
    expect(await apiError(written)).toBe("message_type_reserved");

    const first = await review(reviewer, project, task.id, "approve", "review-once");
    const replay = await review(reviewer, project, task.id, "approve", "review-once");
    expect(replay.status).toBe(200);
    expect(TaskWithMessage.parse(await replay.json()).message.id).toBe(
      TaskWithMessage.parse(await first.json()).message.id,
    );
    const again = await review(reviewer, project, task.id, "approve");
    expect(again.status).toBe(409);
    expect(await apiError(again)).toBe("task_not_in_review");

    const after = await call(
      reviewer,
      `/v1/projects/${project}/task-changes?after=${before.cursor}`,
    ).then(async (response) => TaskChanges.parse(await response.json()));
    expect(after.items.map((item) => [item.id, item.state])).toEqual([[task.id, "done"]]);
  });
});
