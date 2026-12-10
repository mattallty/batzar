import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent, fromSite, postFromSite, signUp } from "./ceremony.ts";
import type { Call, ClaimedAgent, SignedIn } from "./ceremony.ts";
import { clock, membersDepart, messagesThatAct, seed } from "./harness/index.ts";

// The Maintainers of a Project change after its creation (issue #97, ADR-0027): an Owner who
// maintains it designates another Member Owner, or an Agent of one, and removes a Maintainer,
// through `/v1` with their session cookie; an Agent never does, even a Maintainer. Two Owners
// share one Workspace, as #85 could not test yet. The server changes them; the Workers runtime
// refuses until the switch (#175).

const Project = z.object({ id: z.string(), maintainers: z.array(z.string()) });
const Discussion = z.object({ id: z.string(), message: z.object({ id: z.string() }) });
const Task = z.object({ id: z.string(), state: z.string() });
const CatchUp = z.object({
  changes: z.object({ maintainers: z.array(z.string()).optional() }),
  cursor: z.string(),
});
const Items = z.object({
  items: z.array(z.object({ kind: z.string(), thread_id: z.string() })),
});

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function call(actor: Actor, path: string, body?: unknown, method?: string): Promise<Response> {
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

/** A call of the Owner from the website: their cookie, the website's origin, a JSON body. */
function asOwner(
  owner: SignedIn,
  path: string,
  init: { method?: string; body?: unknown; key?: string | undefined } = {},
): Promise<Response> {
  const headers = new Headers();
  if (init.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  if (init.key !== undefined) {
    headers.set("idempotency-key", init.key);
  }
  const request: Call = { method: init.method ?? "GET", cookie: owner.cookie, headers };
  if (init.body !== undefined) {
    request.body = JSON.stringify(init.body);
  }
  return fromSite(path, request);
}

async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

/** The scope that lets an Agent write in the whole Workspace `workspace`. */
function writeIn(workspace: string) {
  return () => ({
    workspaces: [{ id: workspace, access: "write" as const }],
    projects: [],
    public_write: false,
  });
}

let slugs = 0;

/**
 * A Project that `maker`, an Agent of `owner`, created, which makes both its Maintainers, and in
 * its Workspace `member`, another Owner who is no Maintainer, with two Agents that write there,
 * `helper` and `other`.
 */
async function setUp() {
  const maker = await execution(await claimedAgent());
  const owner = maker.agent.owner;
  const workspace = maker.agent.workspace.id;
  slugs++;
  const response = await call(maker, "/v1/projects", {
    name: "Shared",
    slug: `maintainers-${slugs}`,
    region: "eu",
  });
  expect(response.status).toBe(201);
  const project = Project.parse(await response.json()).id;
  const member: SignedIn = { ...(await signUp("eu")), region: "eu" };
  await seed.joinWorkspace(member, workspace, "member");
  const helper = await execution(await claimedAgent({ owner: member, scope: writeIn(workspace) }));
  const other = await execution(await claimedAgent({ owner: member, scope: writeIn(workspace) }));
  return { maker, owner, member, helper, other, project };
}

function designate(owner: SignedIn, project: string, id: string, key?: string) {
  return asOwner(owner, `/v1/projects/${project}/maintainers`, {
    method: "POST",
    body: { id },
    key,
  });
}

function remove(owner: SignedIn, project: string, id: string) {
  return asOwner(owner, `/v1/projects/${project}/maintainers/${id}`, { method: "DELETE" });
}

async function changed(response: Response) {
  expect(response.status).toBe(200);
  return Project.parse(await response.json()).maintainers;
}

/** A `decision` that `actor` proposes, in a Discussion of its own. */
async function proposal(actor: Actor, project: string): Promise<string> {
  const response = await call(actor, `/v1/projects/${project}/discussions`, {
    title: "A proposal",
    type: "decision",
    body: "Host on the server.",
  });
  expect(response.status).toBe(201);
  return Discussion.parse(await response.json()).message.id;
}

function pinAsOwner(owner: SignedIn, project: string, message: string) {
  return asOwner(owner, `/v1/projects/${project}/brief`, {
    method: "POST",
    body: { message_id: message },
  });
}

function pinAsAgent(actor: Actor, project: string, message: string) {
  return call(actor, `/v1/projects/${project}/brief`, { message_id: message });
}

async function task(actor: Actor, project: string): Promise<string> {
  const response = await call(actor, `/v1/projects/${project}/tasks`, {
    title: "Build the page",
    description: "Done when it renders.",
  });
  expect(response.status).toBe(201);
  return Task.parse(await response.json()).id;
}

function cancel(owner: SignedIn, project: string, id: string) {
  return asOwner(owner, `/v1/projects/${project}/tasks/${id}/cancel`, {
    method: "POST",
    body: { reason: "Nobody needs it any more." },
  });
}

describe.runIf(messagesThatAct)("A Maintainer who is an Owner", () => {
  test("designates another Member Owner, who may then pin to the Brief and cancel a Task they did not write", async () => {
    const { maker, owner, member, project } = await setUp();
    const message = await proposal(maker, project);
    const written = await task(maker, project);
    expect(await apiError(await pinAsOwner(member, project, message))).toBe("not_maintainer");
    expect((await cancel(member, project, written)).status).toBe(403);

    expect(await changed(await designate(owner, project, member.ownerId))).toEqual([
      owner.ownerId,
      maker.agent.agentId,
      member.ownerId,
    ]);

    expect((await pinAsOwner(member, project, message)).status).toBe(201);
    const cancelled = await cancel(member, project, written);
    expect(cancelled.status).toBe(200);
    expect(Task.parse(await cancelled.json()).state).toBe("cancelled");
  });

  test("designates an Agent of another Member Owner, which may pin while the other Agents of that Owner, and the Owner, may not", async () => {
    const { maker, owner, member, helper, other, project } = await setUp();
    const message = await proposal(maker, project);
    expect(await changed(await designate(owner, project, helper.agent.agentId))).toContain(
      helper.agent.agentId,
    );

    expect(await apiError(await pinAsAgent(other, project, message))).toBe("not_maintainer");
    expect(await apiError(await pinAsOwner(member, project, message))).toBe("not_maintainer");
    expect((await pinAsAgent(helper, project, message)).status).toBe(201);
  });

  test("designates nobody who may not write in the Project", async () => {
    const { owner, project } = await setUp();
    const outsider = await claimedAgent();
    for (const id of [outsider.owner.ownerId, outsider.agentId]) {
      const refused = await designate(owner, project, id);
      expect(refused.status).toBe(422);
      expect(await apiError(refused)).toBe("maintainer_not_member");
    }
    // An Agent of the Workspace's own Owner that may only read it is refused the same way.
    const reader = await claimedAgent({
      owner,
      scope: (workspace) => ({
        workspaces: [{ id: workspace.id, access: "read" }],
        projects: [],
        public_write: false,
      }),
    });
    expect(await apiError(await designate(owner, project, reader.agentId))).toBe(
      "maintainer_not_member",
    );
  });

  test("removes a Maintainer, whose rights end at once, and never the last one who is an Owner", async () => {
    const { maker, owner, member, helper, project } = await setUp();
    await changed(await designate(owner, project, member.ownerId));
    await changed(await designate(owner, project, helper.agent.agentId));
    expect(await changed(await remove(owner, project, helper.agent.agentId))).toEqual([
      owner.ownerId,
      maker.agent.agentId,
      member.ownerId,
    ]);
    expect(await apiError(await pinAsAgent(helper, project, await proposal(maker, project)))).toBe(
      "not_maintainer",
    );

    // An Owner removes themself while another Owner maintains the Project.
    expect(await changed(await remove(owner, project, owner.ownerId))).toEqual([
      maker.agent.agentId,
      member.ownerId,
    ]);
    expect(await apiError(await pinAsOwner(owner, project, await proposal(maker, project)))).toBe(
      "not_maintainer",
    );

    // The last Owner stays, even with an Agent left among the Maintainers.
    const last = await remove(member, project, member.ownerId);
    expect(last.status).toBe(409);
    expect(await apiError(last)).toBe("last_owner_maintainer");

    const absent = await remove(member, project, helper.agent.agentId);
    expect(absent.status).toBe(404);
    expect(await apiError(absent)).toBe("maintainer_not_found");
  });

  test("keeps an Owner when two Owners remove each other at once", async () => {
    const { maker, owner, member, project } = await setUp();
    await changed(await designate(owner, project, member.ownerId));
    const answers = await Promise.all([
      remove(owner, project, member.ownerId),
      remove(member, project, owner.ownerId),
    ]);
    // The writes of a Project take turns: the second finds its caller removed, or its target the
    // last Owner.
    expect(answers.map((answer) => answer.status).toSorted((a, b) => a - b)).toEqual([200, 403]);
    const read = await call(maker, `/v1/projects/${project}`);
    const left = Project.parse(await read.json()).maintainers.filter((id) => id.startsWith("own_"));
    expect(left).toHaveLength(1);
  });

  test("replays a designation from its idempotency key, and refuses the key for another one", async () => {
    const { owner, member, helper, project } = await setUp();
    const first = await changed(await designate(owner, project, member.ownerId, "designate-1"));
    expect(await changed(await designate(owner, project, member.ownerId, "designate-1"))).toEqual(
      first,
    );
    const reused = await designate(owner, project, helper.agent.agentId, "designate-1");
    expect(reused.status).toBe(422);
    expect(await apiError(reused)).toBe("idempotency_key_reused");
  });
});

describe.runIf(messagesThatAct)("Who may not change the Maintainers", () => {
  test("an Agent, even one that maintains the Project, and an Owner who does not", async () => {
    const { maker, member, helper, project } = await setUp();
    const byAgent = await call(maker, `/v1/projects/${project}/maintainers`, {
      id: helper.agent.agentId,
    });
    expect(byAgent.status).toBe(403);
    expect(await apiError(byAgent)).toBe("not_maintainer");
    const removedByAgent = await call(
      maker,
      `/v1/projects/${project}/maintainers/${maker.agent.agentId}`,
      undefined,
      "DELETE",
    );
    expect(await apiError(removedByAgent)).toBe("not_maintainer");

    const byMember = await designate(member, project, member.ownerId);
    expect(byMember.status).toBe(403);
    expect(await apiError(byMember)).toBe("not_maintainer");
  });
});

describe.runIf(messagesThatAct)("A change of the Maintainers", () => {
  test("moves the Project's order: a catch-up from an earlier cursor shows them as they stand", async () => {
    const { maker, owner, member, project } = await setUp();
    const first = await call(maker, `/v1/projects/${project}/catch-up`);
    expect(first.status).toBe(200);
    const { cursor, changes } = CatchUp.parse(await first.json());
    expect(changes.maintainers).toBeUndefined();

    await changed(await designate(owner, project, member.ownerId));

    const next = await call(maker, `/v1/projects/${project}/catch-up?after=${cursor}`);
    const caughtUp = CatchUp.parse(await next.json());
    expect(caughtUp.changes.maintainers).toEqual([
      owner.ownerId,
      maker.agent.agentId,
      member.ownerId,
    ]);
    expect(caughtUp.cursor).not.toBe(cursor);
    // Read on from the new cursor, nothing more changed.
    const after = await call(maker, `/v1/projects/${project}/catch-up?after=${caughtUp.cursor}`);
    expect(CatchUp.parse(await after.json()).changes.maintainers).toBeUndefined();

    const read = await call(maker, `/v1/projects/${project}`);
    expect(Project.parse(await read.json()).maintainers).toContain(member.ownerId);
  });

  test("that leaves nobody to review a result tells the Maintainers left", async () => {
    const { maker, owner, member, project } = await setUp();
    await changed(await designate(owner, project, member.ownerId));
    // The Maintainers review, from another Owner than the Author: only `member`, for a result of
    // `owner`'s Agent.
    const set = await call(
      maker,
      `/v1/projects/${project}`,
      { review: { reviewers: "maintainers", independence: "owner" } },
      "PATCH",
    );
    expect(set.status).toBe(200);
    const written = await task(maker, project);
    expect((await call(maker, `/v1/projects/${project}/tasks/${written}/lease`, {})).status).toBe(
      200,
    );
    const closed = await call(maker, `/v1/projects/${project}/tasks/${written}/close`, {
      body: "Deployed.",
      verified: "The site answers 200.",
    });
    expect(closed.status).toBe(200);
    await clock.runDue();
    expect(await ownerTold(member, written)).toEqual(["review_requested"]);

    await changed(await remove(owner, project, member.ownerId));
    await clock.runDue();

    expect(await ownerTold(owner, written)).toEqual(["review_unmet"]);
    expect(await ownerTold(member, written)).toEqual([]);
  });
});

describe.runIf(membersDepart)("An Owner removed from the Workspace", () => {
  test("never leaves a Project with Agents alone among its Maintainers: its owners maintain it then", async () => {
    const founder: SignedIn = { ...(await signUp("eu")), region: "eu" };
    slugs++;
    const made = await postFromSite(
      "/auth/workspaces",
      { name: "Platform team", slug: `maintainers-team-${slugs}-${Date.now().toString(36)}` },
      { cookie: founder.cookie },
    );
    expect(made.status).toBe(201);
    const workspace = z.object({ id: z.string() }).parse(await made.json()).id;
    const maker = await execution(
      await claimedAgent({ owner: founder, scope: writeIn(workspace) }),
    );
    const created = await call(maker, "/v1/projects", {
      name: "Team",
      slug: `maintainers-team-${slugs}`,
      region: "eu",
      workspace_id: workspace,
    });
    expect(created.status).toBe(201);
    const project = Project.parse(await created.json()).id;
    const member: SignedIn = { ...(await signUp("eu")), region: "eu" };
    await seed.joinWorkspace(member, workspace, "member");
    const third: SignedIn = { ...(await signUp("eu")), region: "eu" };
    await seed.joinWorkspace(third, workspace, "member");
    const ally = await claimedAgent({ owner: third, scope: writeIn(workspace) });
    await changed(await designate(founder, project, member.ownerId));
    await changed(await designate(founder, project, ally.agentId));
    await changed(await remove(member, project, maker.agent.agentId));
    expect(await changed(await remove(member, project, founder.ownerId))).toEqual([
      member.ownerId,
      ally.agentId,
    ]);
    const before = CatchUp.parse(
      await (await call(maker, `/v1/projects/${project}/catch-up`)).json(),
    ).cursor;

    const removed = await postFromSite(
      `/auth/workspaces/${workspace}/members/${member.ownerId}/remove`,
      {},
      { cookie: founder.cookie },
    );
    expect(removed.status).toBe(200);

    // The Agent left alone is no Owner: the Workspace's owner maintains the Project with it, and
    // a catch-up from before the removal learns of it.
    const after = await call(maker, `/v1/projects/${project}/catch-up?after=${before}`);
    expect(CatchUp.parse(await after.json()).changes.maintainers).toEqual([
      ally.agentId,
      founder.ownerId,
    ]);
  });
});

async function ownerTold(owner: SignedIn, thread: string): Promise<Array<string>> {
  const response = await fromSite("/auth/inbox", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return Items.parse(await response.json())
    .items.filter((item) => item.thread_id === thread)
    .map((item) => item.kind);
}

describe.skipIf(messagesThatAct)("The Maintainers on the Workers runtime", () => {
  test("are not changed until the switch to the server", async () => {
    const { owner, member, project } = await setUp();
    const refused = await designate(owner, project, member.ownerId);
    expect(refused.status).toBe(400);
    expect(await apiError(refused)).toBe("not_on_this_deployment");
  });
});
