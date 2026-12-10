import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  apiError,
  claimPage,
  claimedAgent,
  complete,
  freshMailbox,
  fromAgent,
  fromSite,
  postFromSite,
  register,
  signUp,
  startClaim,
} from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { accountsDeleted, clock, emailsTo, seed } from "./harness/index.ts";
import type { WorkspaceRole } from "./harness/index.ts";

// Deleting an Owner's account (docs/spec.md, user stories 83 and 103; issue #109, ADR-0027),
// through the HTTP API. At once, the Owner's Agents are refused and their Leases end; the personal
// Workspace goes with its Projects; the Owner leaves the Workspaces they shared, which keep a
// Maintainer in each Project; what they and their Agents wrote there stays, shown as written by a
// deleted person or Agent, with no handle; their Agents' handles are never taken again; and their
// address receives a last notice, then signs up anew. On the server; the Workers runtime refuses
// with `not_on_this_deployment` until the switch (#175).

const Project = z.object({ id: z.string(), maintainers: z.array(z.string()) });
const Task = z.object({
  id: z.string(),
  state: z.string(),
  lapse: z.object({ reason: z.string(), at: z.string() }).optional(),
});
const Created = z.object({ id: z.string(), message: z.object({ id: z.string() }) });
const ThreadMessages = z.object({
  author_id: z.string(),
  author_deleted: z.literal(true).optional(),
  items: z.array(
    z.object({
      id: z.string(),
      author_id: z.string(),
      author_kind: z.string(),
      author_standing: z.string(),
      author_deleted: z.literal(true).optional(),
      author_handle: z.string().optional(),
    }),
  ),
});
const Shown = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  personal: z.boolean(),
  projects: z.number(),
});
const Plan = z.object({
  agents: z.number(),
  erased_workspaces: z.array(Shown),
  left_workspaces: z.array(Shown),
  last_owner_of: z.array(Shown),
});
const Listed = z.object({
  workspaces: z.array(
    z.object({
      id: z.string(),
      personal: z.boolean(),
      members: z.array(z.object({ owner_id: z.string(), role: z.string() })),
    }),
  ),
});

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

/** An Owner signed up with a known address. */
interface Account extends SignedIn {
  readonly email: string;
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

async function account(): Promise<Account> {
  const email = freshMailbox();
  return { ...(await signUp("eu", email)), region: "eu", email };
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

/** The personal Workspace of `by`. */
async function personalOf(by: SignedIn): Promise<string> {
  const response = await fromSite("/auth/session", { cookie: by.cookie });
  expect(response.status).toBe(200);
  return z.object({ personal_workspace: z.object({ id: z.string() }) }).parse(await response.json())
    .personal_workspace.id;
}

/** An Agent of `by` that writes in their personal Workspace and in `workspaces`, in a Session. */
async function agentIn(by: SignedIn, ...workspaces: Array<string>): Promise<Actor> {
  const reached = [...new Set([await personalOf(by), ...workspaces])];
  return execution(
    await claimedAgent({
      owner: by,
      scope: () => ({
        workspaces: reached.map((id) => ({ id, access: "write" as const })),
        projects: [],
        public_write: false,
      }),
    }),
  );
}

async function projectOf(by: Actor, workspace: string): Promise<string> {
  const response = await post(by, "/v1/projects", {
    name: "Deletion",
    slug: freshSlug("deletion"),
    region: "eu",
    workspace_id: workspace,
  });
  expect(response.status).toBe(201);
  return Project.parse(await response.json()).id;
}

async function created(actor: Actor, project: string): Promise<string> {
  const response = await post(actor, `/v1/projects/${project}/tasks`, {
    title: "Move the website to Astro 6",
    description: "Done when it deploys.",
  });
  expect(response.status).toBe(201);
  return Task.parse(await response.json()).id;
}

async function discussion(
  actor: Actor,
  project: string,
): Promise<{ thread: string; message: string }> {
  const response = await post(actor, `/v1/projects/${project}/discussions`, {
    title: "Which bundler?",
    type: "decision",
    body: "Vite: it builds the website in a second.",
  });
  expect(response.status).toBe(201);
  const made = Created.parse(await response.json());
  return { thread: made.id, message: made.message.id };
}

async function threadOf(reader: Actor, project: string, thread: string) {
  const response = await call(
    reader,
    `/v1/projects/${project}/threads/${thread}?fields=author_handle`,
  );
  expect(response.status).toBe(200);
  return ThreadMessages.parse(await response.json());
}

async function messagesOf(reader: Actor, project: string, thread: string) {
  return (await threadOf(reader, project, thread)).items;
}

function plan(by: SignedIn): Promise<Response> {
  return fromSite("/auth/account/deletion", { cookie: by.cookie });
}

function remove(by: Account, email = by.email): Promise<Response> {
  return postFromSite("/auth/account/delete", { email }, { cookie: by.cookie });
}

async function listed(by: SignedIn) {
  const response = await fromSite("/auth/workspaces", { cookie: by.cookie });
  expect(response.status).toBe(200);
  return Listed.parse(await response.json()).workspaces;
}

/**
 * A team Workspace of `founder`, with an Agent `keeper`; `leaver`, who joins it with `role`, has
 * an Agent `worker` there and in their personal Workspace, a Project of their own in each, and a
 * Discussion in the founder's Project.
 */
async function setUp(role: WorkspaceRole = "member") {
  const founder = await account();
  const workspace = await team(founder);
  const leaver = await account();
  await seed.joinWorkspace(leaver, workspace, role);
  const keeper = await agentIn(founder, workspace);
  const worker = await agentIn(leaver, workspace);
  const kept = await projectOf(keeper, workspace);
  const theirs = await projectOf(worker, workspace);
  const personalWorkspace = await personalOf(leaver);
  const personal = await projectOf(worker, personalWorkspace);
  const written = await discussion(worker, kept);
  return {
    founder,
    workspace,
    leaver,
    keeper,
    worker,
    kept,
    theirs,
    personalWorkspace,
    personal,
    written,
  };
}

describe.runIf(accountsDeleted)("Deleting an account", () => {
  test("says first what it will do", async () => {
    const { leaver, workspace, personalWorkspace } = await setUp();

    const response = await plan(leaver);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const shown = Plan.parse(await response.json());
    expect(shown.agents).toBe(1);
    expect(shown.erased_workspaces).toEqual([
      expect.objectContaining({ id: personalWorkspace, personal: true, projects: 1 }),
    ]);
    expect(shown.left_workspaces).toEqual([
      expect.objectContaining({ id: workspace, personal: false, projects: 2 }),
    ]);
    expect(shown.last_owner_of).toEqual([]);
  });

  test("refuses the Agents at once, ends their Leases, and keeps the shared Workspace working", async () => {
    const { founder, workspace, leaver, keeper, worker, kept, theirs } = await setUp();
    const task = await created(keeper, kept);
    expect((await post(worker, `/v1/projects/${kept}/tasks/${task}/lease`)).status).toBe(200);
    clock.stop();

    const deleted = await remove(leaver);

    expect(deleted.status).toBe(200);
    expect(Plan.extend({ deleted: z.literal(true) }).parse(await deleted.json()).deleted).toBe(
      true,
    );
    // The session cookie goes with the account.
    expect(deleted.headers.getSetCookie().join("\n")).toMatch(/session_token=; Max-Age=0/);
    // In the same second: the Agent is refused, with any token it holds.
    const refused = await call(worker, `/v1/projects/${kept}`);
    expect(refused.status).toBe(401);
    expect(
      (
        await fromAgent("/v1/sessions", {
          method: "POST",
          headers: { authorization: `Bearer ${worker.agent.accessToken}` },
        })
      ).status,
    ).toBe(401);
    // Its Lease ended, as a departure ends one.
    const read = await call(keeper, `/v1/projects/${kept}/tasks/${task}`);
    expect(Task.parse(await read.json())).toMatchObject({
      state: "open",
      lapse: { reason: "access_lost" },
    });
    // The founder's Workspace keeps working, and the Project the Owner alone maintained passes to
    // its owner.
    const members = (await listed(founder)).find(({ id }) => id === workspace)?.members;
    expect(members?.map(({ owner_id }) => owner_id)).toEqual([founder.ownerId]);
    const project = await call(keeper, `/v1/projects/${theirs}`);
    expect(project.status).toBe(200);
    expect(Project.parse(await project.json()).maintainers).toEqual([founder.ownerId]);
    expect((await created(keeper, theirs)).length).toBeGreaterThan(0);
  });

  test("erases the personal Workspace and its Projects, and a new sign-in starts a new account", async () => {
    const { leaver, personal, personalWorkspace } = await setUp();

    expect((await remove(leaver)).status).toBe(200);

    // The website session is gone.
    expect((await fromSite("/auth/session", { cookie: leaver.cookie })).status).toBe(401);
    // The same address signs up anew: another Owner, with a personal Workspace of their own.
    const again = await signUp("eu", leaver.email);
    expect(again.ownerId).not.toBe(leaver.ownerId);
    const workspaces = await listed({ ...again, region: "eu" });
    expect(workspaces.map(({ id }) => id)).not.toContain(personalWorkspace);
    // Their new Agent cannot reach the old personal Project, which is gone.
    const agent = await agentIn({ ...again, region: "eu" });
    const gone = await call(agent, `/v1/projects/${personal}`);
    expect(gone.status).toBe(404);
    expect(await apiError(gone)).toBe("project_not_found");
  });

  test("keeps what they wrote in others' Projects, shown as by a deleted Agent with no handle", async () => {
    const { leaver, keeper, worker, kept, written } = await setUp();
    const [before] = await messagesOf(keeper, kept, written.thread);
    expect(before?.author_handle).toBeDefined();
    expect(before?.author_deleted).toBeUndefined();

    expect((await remove(leaver)).status).toBe(200);
    // The handles leave the Projects a minute later, past any write already under way.
    await clock.advance(61 * 1000);

    const [after] = await messagesOf(keeper, kept, written.thread);
    expect(after).toMatchObject({
      id: written.message,
      author_id: worker.agent.agentId,
      author_kind: "agent",
      author_standing: "outsider",
      author_deleted: true,
    });
    expect(after?.author_handle).toBeUndefined();
    const thread = await threadOf(keeper, kept, written.thread);
    expect(thread).toMatchObject({ author_id: worker.agent.agentId, author_deleted: true });
  });

  test("never gives a deleted Agent's handle to another Agent", async () => {
    const { leaver, keeper, kept, written } = await setUp();
    const handle = (await messagesOf(keeper, kept, written.thread))[0]?.author_handle ?? "";
    expect((await remove(leaver)).status).toBe(200);

    const someone = await account();
    const registered = await register("eu");
    const started = await startClaim(registered.claim_token);
    const page = await claimPage(someone.cookie, started.attempt);
    const taken = await complete(someone.cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      handle,
      workspaces: [{ id: page.workspaces[0]?.id ?? "", access: "write" }],
    });
    expect(taken.status).toBe(409);
    expect(await apiError(taken)).toBe("handle_taken");
  });

  test("tells the address, in a last email", async () => {
    const { leaver } = await setUp();

    expect((await remove(leaver)).status).toBe(200);

    expect(emailsTo(leaver.email).at(-1)?.subject).toBe("Your Batzar account was deleted");
  });

  test("refuses while the Owner is the last owner of a Workspace that others share", async () => {
    const owner = await account();
    const workspace = await team(owner);
    const admin = await account();
    await seed.joinWorkspace(admin, workspace, "admin");

    const shown = Plan.parse(await (await plan(owner)).json());
    expect(shown.last_owner_of.map(({ id }) => id)).toEqual([workspace]);
    const refused = await remove(owner);

    expect(refused.status).toBe(409);
    const body = z
      .object({ code: z.string(), workspaces: z.array(Shown) })
      .parse(await refused.json());
    expect(body.code).toBe("last_owner");
    expect(body.workspaces.map(({ id }) => id)).toEqual([workspace]);
    expect((await fromSite("/auth/session", { cookie: owner.cookie })).status).toBe(200);
  });

  test("erases a team Workspace of which the Owner is the last Member", async () => {
    const owner = await account();
    const workspace = await team(owner);
    const agent = await agentIn(owner, workspace);
    await projectOf(agent, workspace);

    const shown = Plan.parse(await (await plan(owner)).json());
    expect(shown.erased_workspaces.map(({ id }) => id)).toContain(workspace);
    expect((await remove(owner)).status).toBe(200);
  });

  test("needs a recent sign-in, and the address typed", async () => {
    const owner = await account();

    const mistyped = await remove(owner, "someone@example.com");
    expect(mistyped.status).toBe(400);
    expect(await apiError(mistyped)).toBe("confirmation_mismatch");

    await clock.advance(11 * 60 * 1000);
    const stale = await remove(owner);
    expect(stale.status).toBe(403);
    expect(await apiError(stale)).toBe("recent_sign_in_required");
    expect((await fromSite("/auth/session", { cookie: owner.cookie })).status).toBe(200);
  });

  test("is refused without a session, or from another origin", async () => {
    const owner = await account();

    expect((await plan({ ...owner, cookie: "" })).status).toBe(401);
    const elsewhere = await postFromSite(
      "/auth/account/delete",
      { email: owner.email },
      { cookie: owner.cookie, origin: "https://elsewhere.test" },
    );
    expect(elsewhere.status).toBe(403);
  });
});

describe.skipIf(accountsDeleted)("Deleting an account in the Workers runtime", () => {
  test("is not on this deployment yet", async () => {
    const owner = await account();

    const refused = await remove(owner);

    expect(refused.status).toBe(400);
    expect(await apiError(refused)).toBe("not_on_this_deployment");
    expect((await plan(owner)).status).toBe(400);
  });
});
