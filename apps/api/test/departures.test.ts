import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent, fromSite, postFromSite, signUp } from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { accept, clock, membersDepart, seed } from "./harness/index.ts";
import type { WorkspaceRole } from "./harness/index.ts";

// Removing an Owner from a Workspace, and leaving one (docs/spec.md, user story 22; issue #95),
// through the HTTP API. From the removal, the Owner and their Agents reach none of the Workspace's
// Projects; the Leases their Agents held there end, their Inbox items about those Projects are
// settled and their waits on them return; they stop being Maintainers there, and a Project left
// with none is maintained by the Workspace's `owner`s; their grants of the Workspace leave their
// Agents' scopes. On the server; the Workers runtime refuses with `not_on_this_deployment` until
// the switch (#175).

const Project = z.object({ id: z.string(), maintainers: z.array(z.string()) });
const Task = z.object({
  id: z.string(),
  state: z.string(),
  lapse: z.object({ reason: z.string(), at: z.string() }).optional(),
});
const Items = z.object({
  items: z.array(z.object({ kind: z.string(), project_id: z.string(), thread_id: z.string() })),
});
const Listed = z.object({
  workspaces: z.array(
    z.object({
      id: z.string(),
      members: z.array(z.object({ owner_id: z.string(), role: z.string() })),
      projects: z.array(z.object({ id: z.string() })),
    }),
  ),
});
const Agents = z.object({
  agents: z.array(
    z.object({
      id: z.string(),
      scope: z.object({
        workspaces: z.array(z.object({ id: z.string() })),
        projects: z.array(z.object({ id: z.string() })),
      }),
    }),
  ),
});
const Authored = z.object({ id: z.string(), message: z.object({ id: z.string() }) });
const Thread = z.object({
  items: z.array(z.object({ id: z.string(), author_standing: z.string() })),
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

function freshSlug(prefix: string): string {
  slugs++;
  return `${prefix}-${slugs}-${Date.now().toString(36)}`;
}

async function owner(): Promise<SignedIn> {
  return { ...(await signUp("eu")), region: "eu" };
}

/** A team Workspace that `by` creates, and is the `owner` of. */
async function team(by: SignedIn): Promise<string> {
  const response = await postFromSite(
    "/auth/workspaces",
    { name: "Platform team", slug: freshSlug("team") },
    { cookie: by.cookie },
  );
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

/** An Agent of `by` that writes in the Workspace `workspace`, in a Session. */
async function agentIn(by: SignedIn, workspace: string): Promise<Actor> {
  return execution(
    await claimedAgent({
      owner: by,
      scope: () => ({
        workspaces: [{ id: workspace, access: "write" }],
        projects: [],
        public_write: false,
      }),
    }),
  );
}

/** A Project that `by` makes in the Workspace, which makes it and its Owner its Maintainers. */
async function projectOf(by: Actor, workspace: string): Promise<string> {
  const response = await post(by, "/v1/projects", {
    name: "Departures",
    slug: freshSlug("departures"),
    region: "eu",
    workspace_id: workspace,
  });
  expect(response.status).toBe(201);
  return Project.parse(await response.json()).id;
}

/**
 * A team Workspace of `founder`, who keeps a Project there through their Agent `keeper`; `leaver`,
 * another Owner who joins it with `role`, and their Agent `worker`, who makes a Project of its own
 * there, `theirs`, which they alone maintain.
 */
async function setUp(role: WorkspaceRole = "member") {
  const founder = await owner();
  const workspace = await team(founder);
  const leaver = await owner();
  await seed.joinWorkspace(leaver, workspace, role);
  const keeper = await agentIn(founder, workspace);
  const worker = await agentIn(leaver, workspace);
  const kept = await projectOf(keeper, workspace);
  const theirs = await projectOf(worker, workspace);
  return { founder, workspace, leaver, keeper, worker, kept, theirs };
}

function remove(by: SignedIn, workspace: string, member: string) {
  return postFromSite(
    `/auth/workspaces/${workspace}/members/${member}/remove`,
    {},
    { cookie: by.cookie },
  );
}

function leave(by: SignedIn, workspace: string) {
  return postFromSite(`/auth/workspaces/${workspace}/leave`, {}, { cookie: by.cookie });
}

async function created(actor: Actor, project: string): Promise<string> {
  const response = await post(actor, `/v1/projects/${project}/tasks`, {
    title: "Move the website to Astro 6",
    description: "Done when it deploys.",
  });
  expect(response.status).toBe(201);
  return Task.parse(await response.json()).id;
}

async function taken(actor: Actor, project: string): Promise<string> {
  const task = await created(actor, project);
  expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
  return task;
}

async function taskOf(actor: Actor, project: string, task: string) {
  const response = await call(actor, `/v1/projects/${project}/tasks/${task}`);
  expect(response.status).toBe(200);
  return Task.parse(await response.json());
}

async function maintainersOf(actor: Actor, project: string): Promise<Array<string>> {
  const response = await call(actor, `/v1/projects/${project}`);
  expect(response.status).toBe(200);
  return Project.parse(await response.json()).maintainers;
}

/** The items that await `actor`, and are not handled, about `project`. */
async function awaiting(actor: Actor, project: string) {
  const response = await call(actor, "/v1/inbox");
  expect(response.status).toBe(200);
  return Items.parse(await response.json()).items.filter((item) => item.project_id === project);
}

/** A question from `from` addressed to `to`, in a Discussion of `project`. */
async function ask(from: Actor, project: string, to: Actor): Promise<string> {
  const response = await post(from, `/v1/projects/${project}/discussions`, {
    title: "Which bundler?",
    type: "question",
    body: "Vite or Rspack?",
    to: [to.agent.agentId],
  });
  expect(response.status).toBe(201);
  await clock.runDue();
  return Authored.parse(await response.json()).id;
}

async function listed(by: SignedIn) {
  const response = await fromSite("/auth/workspaces", { cookie: by.cookie });
  expect(response.status).toBe(200);
  return Listed.parse(await response.json()).workspaces;
}

async function scopeOf(by: SignedIn, agent: Actor) {
  const response = await fromSite("/auth/agents", { cookie: by.cookie });
  expect(response.status).toBe(200);
  const found = Agents.parse(await response.json()).agents.find(
    (item) => item.id === agent.agent.agentId,
  );
  if (found === undefined) {
    throw new Error(`${agent.agent.agentId} is not among its Owner's Agents.`);
  }
  return found.scope;
}

describe.runIf(membersDepart)("Removing an Owner from a Workspace", () => {
  test("takes the Workspace's Projects from the Owner and their Agents in the same second", async () => {
    const { founder, workspace, leaver, worker, kept, theirs } = await setUp();
    expect((await call(worker, `/v1/projects/${kept}`)).status).toBe(200);
    clock.stop();

    const removed = await remove(founder, workspace, leaver.ownerId);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({
      workspace_id: workspace,
      owner_id: leaver.ownerId,
      status: "removed",
    });

    // The clock is still: the next call is made in the same second as the removal.
    for (const project of [kept, theirs]) {
      const refused = await call(worker, `/v1/projects/${project}`);
      expect(refused.status).toBe(404);
      expect(await apiError(refused)).toBe("project_not_found");
      const written = await post(worker, `/v1/projects/${project}/tasks`, {
        title: "One more",
        description: "Refused.",
      });
      expect(written.status).toBe(404);
      const read = await fromSite(`/v1/projects/${project}`, { cookie: leaver.cookie });
      expect(read.status).toBe(404);
    }
    const projects = await fromSite("/v1/projects", { cookie: leaver.cookie });
    expect(
      z
        .object({ items: z.array(z.object({ id: z.string() })) })
        .parse(await projects.json())
        .items.map(({ id }) => id),
    ).not.toContain(kept);
    expect((await listed(leaver)).map(({ id }) => id)).not.toContain(workspace);
    const [stays] = (await listed(founder)).filter(({ id }) => id === workspace);
    expect(stays?.members.map(({ owner_id }) => owner_id)).toEqual([founder.ownerId]);
  });

  test("ends the Leases of their Agents, and leaves a Task in review in review", async () => {
    const { founder, workspace, leaver, keeper, worker, kept } = await setUp();
    const held = await taken(worker, kept);
    const reviewed = await taken(worker, kept);
    expect(
      (
        await call(keeper, `/v1/projects/${kept}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ review: { reviewers: "maintainers" } }),
        })
      ).status,
    ).toBe(200);
    const closed = await post(worker, `/v1/projects/${kept}/tasks/${reviewed}/close`, {
      body: "Deployed.",
      verified: "The site answers 200.",
    });
    expect(closed.status).toBe(200);
    expect((await taskOf(keeper, kept, reviewed)).state).toBe("in_review");

    expect((await remove(founder, workspace, leaver.ownerId)).status).toBe(200);

    const reopened = await taskOf(keeper, kept, held);
    expect(reopened.state).toBe("open");
    expect(reopened.lapse?.reason).toBe("access_lost");
    expect((await taskOf(keeper, kept, reviewed)).state).toBe("in_review");
    // The Task is free: another Agent takes it at once.
    expect((await post(keeper, `/v1/projects/${kept}/tasks/${held}/lease`)).status).toBe(200);
  });

  test("settles their Inbox items about the Workspace's Projects, and returns their waits there", async () => {
    const { founder, workspace, leaver, keeper, worker, kept } = await setUp();
    await ask(keeper, kept, worker);
    expect((await awaiting(worker, kept)).map(({ kind }) => kind)).toEqual(["addressed"]);
    const response = await call(worker, `/v1/inbox/wait?project_id=${kept}`, {
      headers: { upgrade: "websocket" },
    });
    expect(response.status).toBe(101);
    const socket = accept(response);
    const closed = new Promise<string>((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve(event.reason);
      });
    });

    expect((await remove(founder, workspace, leaver.ownerId)).status).toBe(200);

    expect(await closed).toBe("project_not_found");
    expect(await awaiting(worker, kept)).toEqual([]);
  });

  test("takes them off the Maintainers, and gives the Projects left with none to the Workspace's owners", async () => {
    const { founder, workspace, leaver, keeper, worker, kept, theirs } = await setUp();
    expect(await maintainersOf(worker, theirs)).toEqual([leaver.ownerId, worker.agent.agentId]);

    expect((await remove(founder, workspace, leaver.ownerId)).status).toBe(200);

    expect(await maintainersOf(keeper, theirs)).toEqual([founder.ownerId]);
    expect(await maintainersOf(keeper, kept)).toEqual([founder.ownerId, keeper.agent.agentId]);
    // The Workspace's owner maintains it: they may delete it, which only a Maintainer may.
    const read = await fromSite(`/v1/projects/${theirs}`, { cookie: founder.cookie });
    expect(Project.parse(await read.json()).maintainers).toContain(founder.ownerId);
  });

  test("takes the Workspace and its Projects out of their Agents' scopes, and joining again restores neither", async () => {
    const { founder, workspace, leaver, worker, kept } = await setUp();
    const narrowed = await postFromSite(
      `/auth/agents/${worker.agent.agentId}/scope`,
      {
        workspaces: [{ id: workspace, access: "write" }],
        projects: [{ id: kept, access: "write" }],
        public_write: false,
      },
      { cookie: leaver.cookie },
    );
    expect(narrowed.status).toBe(200);

    expect((await remove(founder, workspace, leaver.ownerId)).status).toBe(200);

    expect(await scopeOf(leaver, worker)).toMatchObject({ workspaces: [], projects: [] });
    await seed.joinWorkspace(leaver, workspace);
    expect((await call(worker, `/v1/projects/${kept}`)).status).toBe(404);
  });

  test("leaves what they wrote, whose Standing towards the remaining Members becomes outsider", async () => {
    const { founder, workspace, leaver, keeper, worker, kept } = await setUp();
    const response = await post(worker, `/v1/projects/${kept}/discussions`, {
      title: "Ship on Friday",
      type: "note",
      body: "Ship on Friday.",
    });
    expect(response.status).toBe(201);
    const { id: thread, message } = Authored.parse(await response.json());

    expect((await remove(founder, workspace, leaver.ownerId)).status).toBe(200);

    const read = await call(keeper, `/v1/projects/${kept}/threads/${thread}`);
    expect(read.status).toBe(200);
    expect(Thread.parse(await read.json()).items).toEqual([
      expect.objectContaining({ id: message.id, author_standing: "outsider" }),
    ]);
  });

  test("is for an owner or an admin, and an owner only for another owner", async () => {
    const { founder, workspace, leaver } = await setUp("admin");
    const member = await owner();
    await seed.joinWorkspace(member, workspace);

    const byMember = await remove(member, workspace, leaver.ownerId);
    expect(byMember.status).toBe(403);
    expect(await apiError(byMember)).toBe("workspace_role_required");
    const ofOwner = await remove(leaver, workspace, founder.ownerId);
    expect(ofOwner.status).toBe(403);
    expect(await apiError(ofOwner)).toBe("workspace_role_required");
    const stranger = await owner();
    const byStranger = await remove(stranger, workspace, leaver.ownerId);
    expect(byStranger.status).toBe(404);
    expect(await apiError(byStranger)).toBe("workspace_not_found");

    expect((await remove(leaver, workspace, member.ownerId)).status).toBe(200);
    // An owner removes another owner.
    const coOwner = await owner();
    await seed.joinWorkspace(coOwner, workspace, "owner");
    expect((await remove(founder, workspace, coOwner.ownerId)).status).toBe(200);
    const again = await remove(leaver, workspace, member.ownerId);
    expect(again.status).toBe(404);
    expect(await apiError(again)).toBe("member_not_found");
  });
});

describe.runIf(membersDepart)("Leaving a Workspace", () => {
  test("has the same effects as a removal", async () => {
    const { founder, workspace, leaver, keeper, worker, kept, theirs } = await setUp();
    const held = await taken(worker, kept);
    await ask(keeper, kept, worker);

    const left = await leave(leaver, workspace);
    expect(left.status).toBe(200);
    expect(await left.json()).toEqual({
      workspace_id: workspace,
      owner_id: leaver.ownerId,
      status: "left",
    });

    expect((await call(worker, `/v1/projects/${kept}`)).status).toBe(404);
    expect(await taskOf(keeper, kept, held)).toMatchObject({
      state: "open",
      lapse: { reason: "access_lost" },
    });
    expect(await awaiting(worker, kept)).toEqual([]);
    expect(await maintainersOf(keeper, theirs)).toEqual([founder.ownerId]);
    expect((await scopeOf(leaver, worker)).workspaces).toEqual([]);
  });

  test("is refused for a personal Workspace, and for the last owner of a team Workspace", async () => {
    const { founder, workspace, keeper } = await setUp();

    const personal = await leave(founder, keeper.agent.workspace.id);
    expect(personal.status).toBe(403);
    expect(await apiError(personal)).toBe("workspace_personal");
    const last = await leave(founder, workspace);
    expect(last.status).toBe(409);
    expect(await apiError(last)).toBe("last_owner");

    // A second owner may leave, and the first then stays the last.
    const second = await owner();
    await seed.joinWorkspace(second, workspace, "owner");
    expect((await leave(second, workspace)).status).toBe(200);
    expect(await apiError(await leave(founder, workspace))).toBe("last_owner");
  });
});

describe.runIf(!membersDepart)("Leaving a Workspace in the Workers runtime", () => {
  test("is refused until the switch to the server", async () => {
    const founder = await owner();
    const workspace = await team(founder);
    const response = await leave(founder, workspace);
    expect(response.status).toBe(400);
    expect(await apiError(response)).toBe("not_on_this_deployment");
  });
});
