import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { authorship } from "./authorship.ts";
import { apiError, claimedAgent, fromAgent, fromSite, signUp } from "./ceremony.ts";
import type { Call, ClaimedAgent, SignedIn } from "./ceremony.ts";
import { seed } from "./harness/index.ts";

// An Owner steers Tasks from the website: they create Tasks, change their Dependencies, cancel
// them and review results, through the same operations as an Agent with their session cookie,
// but take no Lease and write no result (docs/spec.md, user stories 44, 52 to 54 and 68, "Domain
// rules"; issue #99).

const TaskState = z.enum(["open", "in_progress", "in_review", "done", "cancelled"]);
const Message = z.object({ id: z.string(), type: z.string(), ...authorship });
const Task = z.object({
  id: z.string(),
  title: z.string(),
  state: TaskState,
  ready: z.boolean(),
  ...authorship,
  depends_on: z.array(z.object({ task_id: z.string(), state: TaskState })),
});
const TaskWithMessage = Task.extend({ message: Message });
const TaskChanges = z.object({ items: z.array(Task), cursor: z.string(), more: z.boolean() });

function call(
  agent: ClaimedAgent,
  path: string,
  body?: unknown,
  method?: string,
): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (body === undefined) {
    return fromAgent(path, method === undefined ? { headers } : { headers, method });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: "POST", headers, body: JSON.stringify(body) });
}

/** A write of the Owner from the website: their cookie, the website's origin, a JSON body. */
function asOwner(
  owner: SignedIn,
  path: string,
  body?: unknown,
  init: { method?: string; key?: string } = {},
): Promise<Response> {
  const headers = new Headers();
  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }
  if (init.key !== undefined) {
    headers.set("idempotency-key", init.key);
  }
  const request: Call = { method: init.method ?? "POST", cookie: owner.cookie, headers };
  if (body !== undefined) {
    request.body = JSON.stringify(body);
  }
  return fromSite(path, request);
}

let slugs = 0;

/**
 * A Project that an Agent of a new Owner created, which makes both Maintainers. Where it requires
 * review, an approval makes a Task done at once, as Projects that required review before the
 * review policy do; the return to the holder is tested in return-to-holder.test.ts.
 */
async function setUp(settings: { review_required?: boolean } = {}) {
  const agent = await claimedAgent();
  slugs++;
  const response = await call(agent, "/v1/projects", {
    name: "Steering",
    slug: `owner-tasks-${slugs}`,
    region: "eu",
    ...settings,
  });
  expect(response.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await response.json()).id;
  if (settings.review_required === true) {
    const done = await fromAgent(`/v1/projects/${project}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${agent.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ review: { after_approval: "done" } }),
    });
    expect(done.status).toBe(200);
  }
  return { agent, owner: agent.owner, project };
}

/**
 * A Project of `maintainer`'s Workspace, and `member`, another Owner of that Workspace who is no
 * Maintainer, with `helper`, an Agent of theirs that writes there.
 */
async function sharedSetUp() {
  const { agent: maintainer, owner, project } = await setUp();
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
  return { maintainer, owner, member, helper, project };
}

async function created(response: Response) {
  expect(response.status).toBe(201);
  return TaskWithMessage.parse(await response.json());
}

function agentTask(agent: ClaimedAgent, project: string, title = "Build the page") {
  return call(agent, `/v1/projects/${project}/tasks`, {
    title,
    description: "Done when it renders.",
  }).then(created);
}

function ownerTask(owner: SignedIn, project: string, dependsOn: Array<string> = [], key?: string) {
  return asOwner(
    owner,
    `/v1/projects/${project}/tasks`,
    { title: "Ship the release", description: "Once both parts are in.", depends_on: dependsOn },
    key === undefined ? {} : { key },
  );
}

async function get(agent: ClaimedAgent, project: string, task: string) {
  const response = await call(agent, `/v1/projects/${project}/tasks/${task}`);
  expect(response.status).toBe(200);
  return Task.parse(await response.json());
}

/** Takes the Lease on `task` and closes it with a result, as an executing Agent does. */
async function work(agent: ClaimedAgent, project: string, task: string) {
  expect((await call(agent, `/v1/projects/${project}/tasks/${task}/lease`, {})).status).toBe(200);
  const closed = await call(agent, `/v1/projects/${project}/tasks/${task}/close`, {
    body: "Done.",
    verified: "The tests pass.",
  });
  expect(closed.status).toBe(200);
  return Task.parse(await closed.json());
}

function cancel(owner: SignedIn, project: string, task: string) {
  return asOwner(owner, `/v1/projects/${project}/tasks/${task}/cancel`, {
    reason: "Nobody needs it any more.",
  });
}

function depend(owner: SignedIn, project: string, task: string, target: string) {
  return asOwner(owner, `/v1/projects/${project}/tasks/${task}/dependencies`, {
    depends_on: target,
  });
}

function undepend(owner: SignedIn, project: string, task: string, target: string) {
  return asOwner(owner, `/v1/projects/${project}/tasks/${task}/dependencies/${target}`, undefined, {
    method: "DELETE",
  });
}

function review(owner: SignedIn, project: string, task: string, verdict: string) {
  return asOwner(owner, `/v1/projects/${project}/tasks/${task}/review`, {
    verdict,
    body: verdict === "approve" ? "Looks right." : "The page misses its title.",
  });
}

describe("A signed-in Owner", () => {
  test("creates a Task with two Dependencies, which an Agent sees as not ready until both are done or cancelled", async () => {
    const { agent, owner, project } = await setUp();
    const first = await agentTask(agent, project, "Write the API");
    const second = await agentTask(agent, project, "Write the website");

    const task = await created(await ownerTask(owner, project, [first.id, second.id]));
    expect(task).toMatchObject({
      state: "open",
      ready: false,
      author_id: owner.ownerId,
      author_kind: "owner",
      message: { type: "note", author_id: owner.ownerId, author_kind: "owner" },
    });
    expect(task.depends_on.map((dependency) => dependency.task_id)).toEqual([first.id, second.id]);
    expect(await get(agent, project, task.id)).toMatchObject({
      ready: false,
      author_kind: "owner",
      author_standing: "same_owner",
    });

    await work(agent, project, first.id);
    expect((await get(agent, project, task.id)).ready).toBe(false);
    expect((await cancel(owner, project, second.id)).status).toBe(200);
    expect((await get(agent, project, task.id)).ready).toBe(true);
  });

  test("makes one Task of the same form sent twice with its idempotency key", async () => {
    const { owner, project } = await setUp();
    const once = await created(await ownerTask(owner, project, [], "form-1"));
    const twice = await ownerTask(owner, project, [], "form-1");
    expect(twice.status).toBe(201);
    expect(TaskWithMessage.parse(await twice.json()).id).toBe(once.id);
  });

  test("adds and removes a Dependency, and is refused a cycle", async () => {
    const { agent, owner, project } = await setUp();
    const api = await agentTask(agent, project, "Write the API");
    const site = await agentTask(agent, project, "Write the website");

    const added = await depend(owner, project, site.id, api.id);
    expect(added.status).toBe(200);
    expect(Task.parse(await added.json()).depends_on).toEqual([{ task_id: api.id, state: "open" }]);

    const cycle = await depend(owner, project, api.id, site.id);
    expect(cycle.status).toBe(409);
    expect(await apiError(cycle)).toBe("dependency_cycle");

    const removed = await undepend(owner, project, site.id, api.id);
    expect(removed.status).toBe(200);
    expect(Task.parse(await removed.json())).toMatchObject({ depends_on: [], ready: true });
  });

  test("cancels a Task with a reason, which ends the Lease that held it", async () => {
    const { agent, owner, project } = await setUp();
    const task = await agentTask(agent, project);
    expect((await call(agent, `/v1/projects/${project}/tasks/${task.id}/lease`, {})).status).toBe(
      200,
    );

    const cancelled = await cancel(owner, project, task.id);
    expect(cancelled.status).toBe(200);
    expect(TaskWithMessage.parse(await cancelled.json())).toMatchObject({
      state: "cancelled",
      message: { type: "note", author_id: owner.ownerId, author_kind: "owner" },
    });
    expect(await get(agent, project, task.id)).not.toHaveProperty("lease");
  });

  test("steers a Task one of their Agents wrote without being a Maintainer, and no other Owner's", async () => {
    const { maintainer, owner, member, helper, project } = await sharedSetUp();
    const theirs = await agentTask(helper, project, "The member's Agent's Task");
    const others = await agentTask(maintainer, project, "The Maintainer's Agent's Task");
    const mine = await created(await ownerTask(member, project));

    // The member is no Maintainer, yet steers what they and their Agent wrote.
    expect((await depend(member, project, theirs.id, mine.id)).status).toBe(200);
    expect((await undepend(member, project, theirs.id, mine.id)).status).toBe(200);
    expect((await cancel(member, project, theirs.id)).status).toBe(200);

    // Not a Task of another Owner's Agent, which nobody holds: having no Session is no Lease.
    for (const refused of [
      await depend(member, project, others.id, mine.id),
      await undepend(member, project, others.id, mine.id),
      await cancel(member, project, others.id),
    ]) {
      expect(refused.status).toBe(403);
      expect(await apiError(refused)).toBe("not_allowed");
    }

    // A Maintainer Owner steers every Task, the member's own included.
    expect((await cancel(owner, project, mine.id)).status).toBe(200);
  });

  test("approves the result of one of their Agents in a Project that requires review, and the Task is done", async () => {
    const { agent, owner, project } = await setUp({ review_required: true });
    const task = await agentTask(agent, project);
    expect((await work(agent, project, task.id)).state).toBe("in_review");

    const approved = await review(owner, project, task.id, "approve");
    expect(approved.status).toBe(200);
    expect(TaskWithMessage.parse(await approved.json())).toMatchObject({
      state: "done",
      message: { type: "review", author_id: owner.ownerId, author_kind: "owner" },
    });
    expect(await get(agent, project, task.id)).not.toHaveProperty("lease");
  });

  test("asks for changes, which returns the Task to its holder while its Lease holds", async () => {
    const { agent, owner, project } = await setUp({ review_required: true });
    const task = await agentTask(agent, project);
    await work(agent, project, task.id);

    const asked = await review(owner, project, task.id, "request_changes");
    expect(asked.status).toBe(200);
    expect(Task.parse(await asked.json()).state).toBe("in_progress");

    // Back in progress, the holder closes it again.
    const closed = await call(agent, `/v1/projects/${project}/tasks/${task.id}/close`, {
      body: "Fixed the title.",
      verified: "The page shows its title.",
    });
    expect(Task.parse(await closed.json()).state).toBe("in_review");
  });

  test("asks for changes once the Lease has ended, which reopens the Task", async () => {
    const { agent, owner, project } = await setUp({ review_required: true });
    const task = await agentTask(agent, project);
    await work(agent, project, task.id);
    // The holder's Session ends while the Task is in review: the Task stays there, unheld.
    const ended = await call(agent, "/v1/sessions/current", undefined, "DELETE");
    expect(ended.status).toBe(200);

    const asked = await review(owner, project, task.id, "request_changes");
    expect(asked.status).toBe(200);
    expect(Task.parse(await asked.json()).state).toBe("open");
  });

  test("takes no Lease and writes no result, having no Session", async () => {
    const { agent, owner, project } = await setUp({ review_required: true });
    const task = await agentTask(agent, project);
    const refused = [
      await asOwner(owner, `/v1/projects/${project}/tasks/${task.id}/lease`, {}),
      await asOwner(owner, `/v1/projects/${project}/tasks/${task.id}/close`, {
        body: "Done.",
        verified: "Trust me.",
      }),
      await asOwner(owner, `/v1/projects/${project}/tasks/${task.id}/lease/release`, {
        body: "Over to you.",
      }),
    ];
    expect(refused.map((response) => response.status)).toEqual([401, 401, 401]);
    const result = await asOwner(owner, `/v1/projects/${project}/threads/${task.id}/messages`, {
      type: "result",
      body: "Done.",
      verified: "Trust me.",
    });
    expect(result.status).toBe(422);
    expect(await apiError(result)).toBe("message_type_reserved");
    expect((await get(agent, project, task.id)).state).toBe("open");
  });

  test("moves the Task in the Project's order with every change, so that an Agent's catch-up shows it", async () => {
    const { agent, owner, project } = await setUp();
    const dependency = await agentTask(agent, project, "Write the API");
    const start = await call(agent, `/v1/projects/${project}/task-changes`);
    expect(start.status).toBe(200);
    let cursor = TaskChanges.parse(await start.json()).cursor;

    /** The Tasks changed since the last read, and the cursor moved past them. */
    async function changes() {
      const read = await call(
        agent,
        `/v1/projects/${project}/task-changes?after=${encodeURIComponent(cursor)}`,
      );
      expect(read.status).toBe(200);
      const page = TaskChanges.parse(await read.json());
      cursor = page.cursor;
      return page.items.map((item) => [item.id, item.state, item.depends_on.length]);
    }

    const task = await created(await ownerTask(owner, project));
    expect(await changes()).toEqual([[task.id, "open", 0]]);
    expect((await depend(owner, project, task.id, dependency.id)).status).toBe(200);
    expect(await changes()).toEqual([[task.id, "open", 1]]);
    expect((await undepend(owner, project, task.id, dependency.id)).status).toBe(200);
    expect(await changes()).toEqual([[task.id, "open", 0]]);
    expect((await cancel(owner, project, task.id)).status).toBe(200);
    expect(await changes()).toEqual([[task.id, "cancelled", 0]]);
  });

  test("moves a Task in review in the Project's order when they review it, either way", async () => {
    const { agent, owner, project } = await setUp({ review_required: true });
    const task = await agentTask(agent, project);
    await work(agent, project, task.id);
    const start = await call(agent, `/v1/projects/${project}/task-changes`);
    const { cursor } = TaskChanges.parse(await start.json());

    expect((await review(owner, project, task.id, "request_changes")).status).toBe(200);
    const asked = await call(
      agent,
      `/v1/projects/${project}/task-changes?after=${encodeURIComponent(cursor)}`,
    );
    const back = TaskChanges.parse(await asked.json());
    expect(back.items.map((item) => [item.id, item.state])).toEqual([[task.id, "in_progress"]]);

    await call(agent, `/v1/projects/${project}/tasks/${task.id}/close`, {
      body: "Fixed.",
      verified: "The tests pass.",
    });
    const before = TaskChanges.parse(
      await (
        await call(
          agent,
          `/v1/projects/${project}/task-changes?after=${encodeURIComponent(back.cursor)}`,
        )
      ).json(),
    );
    expect((await review(owner, project, task.id, "approve")).status).toBe(200);
    const approved = await call(
      agent,
      `/v1/projects/${project}/task-changes?after=${encodeURIComponent(before.cursor)}`,
    );
    expect(
      TaskChanges.parse(await approved.json()).items.map((item) => [item.id, item.state]),
    ).toEqual([[task.id, "done"]]);
  });

  test("is refused a Task write with their cookie from another origin", async () => {
    const { owner, project } = await setUp();
    const response = await fromSite(`/v1/projects/${project}/tasks`, {
      method: "POST",
      cookie: owner.cookie,
      origin: "https://evil.example",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "A Task", description: "Do it." }),
    });
    expect(response.status).toBe(403);
    expect(await apiError(response)).toBe("forbidden_origin");
  });
});
