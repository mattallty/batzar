import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import type { Region } from "../src/regions.ts";
import { apiError, claimedAgent, fromAgent, fromSite, postFromSite, signUp } from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import {
  clock,
  expiredSessionsEndLeases,
  openRegions,
  secondRegion,
  seed,
} from "./harness/index.ts";

/** The ceiling of the Lease timeout on this deployment (issue #127). */
const leaseCeiling = expiredSessionsEndLeases ? 240 : 30;

// Workspace brakes (issue #105): an `owner` or an `admin` of a Workspace sets the limits its
// Projects start from, between the same floors and platform ceilings as a Project's. A Project
// with no value of its own follows its Workspace's, and one whose Workspace set none the
// platform's; `project_get` says where each limit in force comes from. The values are defaults,
// not caps, and reach each Project object, in its own Region, from the next write.

const Limit = z.object({
  value: z.number(),
  source: z.enum(["platform", "workspace", "project"]),
  default: z.number(),
  floor: z.number(),
  ceiling: z.number(),
});
const Project = z.object({
  id: z.string(),
  limits: z.object({
    writes_per_agent: Limit,
    writes_per_owner: Limit,
    lease_timeout_minutes: Limit,
  }),
});
const WorkspaceLimit = z.object({
  value: z.number().nullable(),
  default: z.number(),
  floor: z.number(),
  ceiling: z.number(),
});
const Tuned = z.object({
  limits: z.object({
    writes_per_agent: WorkspaceLimit,
    writes_per_owner: WorkspaceLimit,
    lease_timeout_minutes: WorkspaceLimit,
  }),
});
const Listed = z.object({
  workspaces: z.array(z.object({ id: z.string(), limits: Tuned.shape.limits })),
});
const ApiError = z.object({ code: z.string(), message: z.string(), hint: z.string() });
const Created = z.object({ id: z.string() });
const Task = z.object({ lease: z.object({ expires_at: z.iso.datetime() }).optional() });

const minute = 60 * 1000;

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

function send(actor: Actor, method: string, path: string, body: unknown = {}): Promise<Response> {
  return call(actor, path, {
    method,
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
  return { agent, session: Created.parse(await response.json()).id };
}

let slugs = 0;

/** A Project the Agent creates in its Owner's personal Workspace, in `region`. */
async function project(actor: Actor, region: Region = "eu"): Promise<string> {
  slugs++;
  const response = await send(actor, "POST", "/v1/projects", {
    name: "Brakes",
    slug: `brakes-${String(slugs)}`,
    region,
  });
  expect(response.status).toBe(201);
  return Created.parse(await response.json()).id;
}

/** An Agent in a Session, whose Owner is the `owner` of its personal Workspace. */
async function setUp() {
  const actor = await execution(await claimedAgent());
  return { actor, owner: actor.agent.owner, workspace: actor.agent.workspace.id };
}

function tuneWorkspace(by: SignedIn, workspace: string, body: unknown): Promise<Response> {
  return postFromSite(`/auth/workspaces/${workspace}/limits`, body, { cookie: by.cookie });
}

async function tuned(by: SignedIn, workspace: string, body: unknown) {
  const response = await tuneWorkspace(by, workspace, body);
  expect(response.status).toBe(200);
  return Tuned.parse(await response.json()).limits;
}

async function limitsOf(actor: Actor, id: string) {
  const response = await call(actor, `/v1/projects/${id}`);
  expect(response.status).toBe(200);
  return Project.parse(await response.json()).limits;
}

async function discussion(actor: Actor, id: string): Promise<string> {
  const response = await send(actor, "POST", `/v1/projects/${id}/discussions`, {
    title: "Which bundler?",
    type: "question",
    body: "Vite or esbuild alone?",
  });
  expect(response.status).toBe(201);
  return Created.parse(await response.json()).id;
}

function note(actor: Actor, id: string, thread: string) {
  return send(actor, "POST", `/v1/projects/${id}/threads/${thread}/messages`, {
    type: "note",
    body: "A note.",
  });
}

// Each test writes to a Project, which waits for Projects on the server.
describe("The brakes of a Workspace", () => {
  test("are those of the platform until it sets its own, and a Project says so", async () => {
    const { actor } = await setUp();
    const id = await project(actor);

    expect(await limitsOf(actor, id)).toEqual({
      writes_per_agent: { value: 120, source: "platform", default: 120, floor: 10, ceiling: 1200 },
      writes_per_owner: { value: 600, source: "platform", default: 600, floor: 10, ceiling: 6000 },
      lease_timeout_minutes: {
        value: 30,
        source: "platform",
        default: 30,
        floor: 10,
        ceiling: leaseCeiling,
      },
    });
  });

  test("set by its owner, reach its Projects in each Region, made before or after", async () => {
    const { actor, owner, workspace } = await setUp();
    const made = async () => Promise.all(openRegions.map(async (region) => project(actor, region)));
    const before = await made();

    const limits = await tuned(owner, workspace, { writes_per_agent: 300, writes_per_owner: 900 });

    expect(limits.writes_per_agent).toEqual({ value: 300, default: 120, floor: 10, ceiling: 1200 });
    expect(limits.lease_timeout_minutes.value).toBeNull();
    const after = await made();
    for (const id of [...before, ...after]) {
      const inForce = await limitsOf(actor, id);
      expect(inForce.writes_per_agent).toMatchObject({
        value: 300,
        source: "workspace",
        default: 300,
      });
      expect(inForce.writes_per_owner).toMatchObject({ value: 900, source: "workspace" });
      expect(inForce.lease_timeout_minutes).toMatchObject({ value: 30, source: "platform" });
    }
    const listed = await fromSite("/auth/workspaces", { cookie: owner.cookie });
    const mine = Listed.parse(await listed.json()).workspaces.find((one) => one.id === workspace);
    expect(mine?.limits.writes_per_agent.value).toBe(300);
  });

  test("apply to a Project without its own value from its next write", async () => {
    const { actor, owner, workspace } = await setUp();
    const id = await project(actor, secondRegion);
    const thread = await discussion(actor, id);
    for (let written = 1; written < 10; written++) {
      expect((await note(actor, id, thread)).status).toBe(201);
    }

    // 10 writes made under the platform's 120; the Workspace lowers it to 10.
    await tuned(owner, workspace, { writes_per_agent: 10 });
    const refused = await note(actor, id, thread);

    expect(refused.status).toBe(429);
    expect(await apiError(refused)).toBe("quota_exceeded");
  });

  test("leave a Project's own value as it is, and its Maintainers may still raise it past them", async () => {
    const { actor, owner, workspace } = await setUp();
    const id = await project(actor);
    await tuned(owner, workspace, { writes_per_agent: 50 });

    const own = await send(actor, "PATCH", `/v1/projects/${id}`, { writes_per_agent: 1200 });
    expect(own.status).toBe(200);
    await tuned(owner, workspace, { writes_per_agent: 40 });
    expect((await limitsOf(actor, id)).writes_per_agent).toMatchObject({
      value: 1200,
      source: "project",
      default: 40,
    });

    // Unset, it returns to the Workspace's value.
    expect(
      (await send(actor, "PATCH", `/v1/projects/${id}`, { writes_per_agent: null })).status,
    ).toBe(200);
    expect((await limitsOf(actor, id)).writes_per_agent).toMatchObject({
      value: 40,
      source: "workspace",
    });
  });

  test("return to the platform's with null", async () => {
    const { actor, owner, workspace } = await setUp();
    const id = await project(actor);
    await tuned(owner, workspace, { writes_per_agent: 300, lease_timeout_minutes: 20 });

    const reset = await tuned(owner, workspace, { writes_per_agent: null });

    expect(reset.writes_per_agent.value).toBeNull();
    expect(reset.lease_timeout_minutes.value).toBe(20);
    const inForce = await limitsOf(actor, id);
    expect(inForce.writes_per_agent).toMatchObject({ value: 120, source: "platform" });
    expect(inForce.lease_timeout_minutes).toMatchObject({ value: 20, source: "workspace" });
  });

  test("give a Lease of its Projects the Workspace's timeout from its next renewal", async () => {
    const { actor, owner, workspace } = await setUp();
    const id = await project(actor, secondRegion);
    clock.stop();
    await tuned(owner, workspace, { lease_timeout_minutes: 10 });
    const task = await send(actor, "POST", `/v1/projects/${id}/tasks`, {
      title: "Move the website to Astro 6",
      description: "Done when it deploys.",
    });
    const taskId = Created.parse(await task.json()).id;

    expect((await send(actor, "POST", `/v1/projects/${id}/tasks/${taskId}/lease`)).status).toBe(
      200,
    );

    const taken = clock.now();
    const read = await call(actor, `/v1/projects/${id}/tasks/${taskId}`);
    const lease = Task.parse(await read.json()).lease;
    expect(Date.parse(lease?.expires_at ?? "")).toBe(taken + 10 * minute);
  });

  test("are set by an admin, and refused to a member and to an Owner outside it", async () => {
    const { actor, owner, workspace } = await setUp();
    const id = await project(actor);
    const admin = { ...(await signUp("eu")), region: "eu" as const };
    const member = { ...(await signUp("eu")), region: "eu" as const };
    const outsider = { ...(await signUp("eu")), region: "eu" as const };
    await seed.joinWorkspace(admin, workspace, "admin");
    await seed.joinWorkspace(member, workspace, "member");

    expect((await tuneWorkspace(admin, workspace, { writes_per_owner: 700 })).status).toBe(200);
    const refused = await tuneWorkspace(member, workspace, { writes_per_owner: 6000 });
    expect(refused.status).toBe(403);
    expect(ApiError.parse(await refused.json()).code).toBe("workspace_role_required");
    const unknown = await tuneWorkspace(outsider, workspace, { writes_per_owner: 6000 });
    expect(unknown.status).toBe(404);
    expect(ApiError.parse(await unknown.json()).code).toBe("workspace_not_found");
    const signedOut = await postFromSite(`/auth/workspaces/${workspace}/limits`, {
      writes_per_owner: 6000,
    });
    expect(signedOut.status).toBe(401);
    const elsewhere = await postFromSite(
      `/auth/workspaces/${workspace}/limits`,
      { writes_per_owner: 6000 },
      { cookie: owner.cookie, origin: "https://elsewhere.test" },
    );
    expect(elsewhere.status).toBe(403);

    expect((await limitsOf(actor, id)).writes_per_owner.value).toBe(700);
  });

  test("refuse a value outside the floor and the platform ceiling, stating both", async () => {
    const { actor, owner, workspace } = await setUp();
    const id = await project(actor);

    for (const [limits, bounds] of [
      [{ writes_per_agent: 5000 }, "writes_per_agent between 10 and 1200 writes an hour"],
      [{ writes_per_owner: 2 }, "writes_per_owner between 10 and 6000 writes an hour"],
      [{ lease_timeout_minutes: 241 }, "lease_timeout_minutes between 10 and 240 minutes"],
      [{ writes_per_agent: "lots" }, "writes_per_agent between 10 and 1200 writes an hour"],
      [{ writes_per_agent: 12.5 }, "writes_per_agent between 10 and 1200 writes an hour"],
    ] as const) {
      const refused = await tuneWorkspace(owner, workspace, limits);
      expect(refused.status).toBe(400);
      const error = ApiError.parse(await refused.json());
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(bounds);
    }
    // Where an expired Session does not end its Leases, the ceiling of the Lease timeout is the
    // Session inactivity timeout (issue #127).
    const longer = await tuneWorkspace(owner, workspace, { lease_timeout_minutes: 45 });
    if (expiredSessionsEndLeases) {
      expect(longer.status).toBe(200);
      expect((await limitsOf(actor, id)).lease_timeout_minutes).toMatchObject({
        value: 45,
        source: "workspace",
      });
    } else {
      expect(longer.status).toBe(400);
      expect(ApiError.parse(await longer.json()).message).toContain(
        "lease_timeout_minutes between 10 and 30 minutes on this deployment",
      );
    }
    const empty = await tuneWorkspace(owner, workspace, {});
    expect(empty.status).toBe(400);
    expect((await limitsOf(actor, id)).writes_per_agent.value).toBe(120);
  });
});
