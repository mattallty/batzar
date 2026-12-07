import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { Directory } from "../src/directory.ts";
import { newId } from "../src/ids.ts";
import { regional } from "../src/regions.ts";
import type { Region } from "../src/regions.ts";
import { apiError, claimedAgent, fromAgent, fromSite, postFromSite, signUp } from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";

// Team Workspaces (issue #93): a signed-in Owner creates a Workspace beside their personal one, in
// their Home Region, with a slug the Directory keeps unique across both Regions; lists their
// Workspaces with Members, roles and Projects; renames one or changes its slug if they are an
// `owner` or an `admin` of it; and lets their Agents work in it through the scope set at Claim.

const Made = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  region: z.enum(["eu", "us"]),
  role: z.literal("owner"),
});

const Listed = z.object({
  workspaces: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      personal: z.boolean(),
      created_at: z.string(),
      role: z.string(),
      members: z.array(
        z.object({
          owner_id: z.string(),
          name: z.string(),
          role: z.string(),
          joined_at: z.string(),
        }),
      ),
      projects: z.array(
        z.object({ id: z.string(), slug: z.string(), name: z.string(), region: z.string() }),
      ),
    }),
  ),
  created: z.number(),
  limit: z.number(),
});

let slugs = 0;

/** A slug that no other test uses. */
function freshSlug(): string {
  slugs++;
  return `team-${slugs}-${Date.now().toString(36)}`;
}

async function owner(region: Region = "eu"): Promise<SignedIn> {
  return { ...(await signUp(region)), region };
}

function create(by: SignedIn, body: unknown) {
  return postFromSite("/auth/workspaces", body, { cookie: by.cookie });
}

async function created(by: SignedIn, name = "Platform team", slug = freshSlug()) {
  const response = await create(by, { name, slug });
  expect(response.status).toBe(201);
  return Made.parse(await response.json());
}

async function list(by: SignedIn) {
  const response = await fromSite("/auth/workspaces", { cookie: by.cookie });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return Listed.parse(await response.json());
}

function change(by: SignedIn, workspaceId: string, body: unknown) {
  return postFromSite(`/auth/workspaces/${workspaceId}`, body, { cookie: by.cookie });
}

async function failureCode(response: Response): Promise<string> {
  return z.object({ code: z.string() }).parse(await response.json()).code;
}

/** Makes `member` a Member of a Workspace of `region` with `role`, as an invitation will. */
async function addMember(region: Region, workspaceId: string, member: SignedIn, role: string) {
  await regional(env, region)
    .accounts.prepare(
      "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
    .bind(`mem_${crypto.randomUUID()}`, workspaceId, member.ownerId, role, new Date().toISOString())
    .run();
}

function asAgent(agent: ClaimedAgent, path: string, body?: unknown) {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (body === undefined) {
    return fromAgent(path, { headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: "POST", headers, body: JSON.stringify(body) });
}

describe("creating a Workspace", () => {
  test("makes the signed-in Owner its first Member, as owner, in their Home Region", async () => {
    for (const region of ["eu", "us"] as const) {
      const ada = await owner(region);
      const made = await created(ada, "  Platform team  ");
      expect(made.name).toBe("Platform team");
      expect(made.region).toBe(region);
      const stored = await regional(env, region)
        .accounts.prepare("SELECT name, slug, created_by FROM workspaces WHERE id = ?1")
        .bind(made.id)
        .first();
      expect(stored).toEqual({ name: "Platform team", slug: made.slug, created_by: ada.ownerId });
      const other = region === "eu" ? "us" : "eu";
      const elsewhere = await regional(env, other)
        .accounts.prepare("SELECT 1 FROM workspaces WHERE id = ?1")
        .bind(made.id)
        .first();
      expect(elsewhere).toBeNull();
    }
  });

  test("records its identifier, Region and slug in the Directory, and nothing else", async () => {
    const ada = await owner("us");
    const made = await created(ada);
    const directory = new Directory(env);
    expect(await directory.locate(made.id)).toEqual({ id: made.id, region: "us" });
    expect(await directory.resolve({ kind: "workspace_slug", value: made.slug })).toEqual({
      id: made.id,
      region: "us",
    });
    const rows = await env.DIRECTORY.prepare(
      "SELECT kind, within, value FROM published_identifiers WHERE id = ?1",
    )
      .bind(made.id)
      .all();
    expect(rows.results).toEqual([{ kind: "workspace_slug", within: "", value: made.slug }]);
  });

  test("refuses a slug another Workspace holds, in either Region, with workspace_slug_taken", async () => {
    const slug = freshSlug();
    await created(await owner("eu"), "First", slug);
    for (const region of ["eu", "us"] as const) {
      const late = await owner(region);
      const refused = await create(late, { name: "Second", slug });
      expect(refused.status).toBe(409);
      expect(await failureCode(refused)).toBe("workspace_slug_taken");
      expect((await list(late)).workspaces).toHaveLength(1);
    }
  });

  test("refuses the slug of a personal Workspace", async () => {
    const ada = await owner();
    const [personal] = (await list(ada)).workspaces;
    const refused = await create(await owner("us"), { name: "Mine", slug: personal?.slug });
    expect(await failureCode(refused)).toBe("workspace_slug_taken");
  });

  test("refuses a slug a Workspace of the Region bears although the Directory does not hold it", async () => {
    const slug = freshSlug();
    // As a personal Workspace whose first sign-in stopped before publishing its slug.
    await regional(env, "eu")
      .accounts.prepare(
        "INSERT INTO workspaces (id, name, slug, created_at) VALUES (?1, 'Unpublished', ?2, ?3)",
      )
      .bind(newId("ws"), slug, new Date().toISOString())
      .run();
    const ada = await owner();
    const refused = await create(ada, { name: "Late", slug });
    expect(refused.status).toBe(409);
    expect(await failureCode(refused)).toBe("workspace_slug_taken");
    expect(await new Directory(env).resolve({ kind: "workspace_slug", value: slug })).toBe(
      undefined,
    );
    const team = await created(ada);
    const changed = await change(ada, team.id, { slug });
    expect(changed.status).toBe(409);
    expect(await failureCode(changed)).toBe("workspace_slug_taken");
    expect(await new Directory(env).resolve({ kind: "workspace_slug", value: slug })).toBe(
      undefined,
    );
  });

  test("refuses a name or a slug that is not valid, and a request from elsewhere or signed out", async () => {
    const ada = await owner();
    for (const body of [
      { name: "", slug: freshSlug() },
      { name: "x".repeat(101), slug: freshSlug() },
      { name: "Team", slug: "Not A Slug" },
      { name: "Team", slug: "a".repeat(31) },
      { name: "Team" },
    ]) {
      const refused = await create(ada, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(await failureCode(refused)).toBe("invalid_request");
    }
    const elsewhere = await postFromSite(
      "/auth/workspaces",
      { name: "Team", slug: freshSlug() },
      { cookie: ada.cookie, origin: "https://elsewhere.test" },
    );
    expect(elsewhere.status).toBe(403);
    const signedOut = await postFromSite("/auth/workspaces", { name: "Team", slug: freshSlug() });
    expect(signedOut.status).toBe(401);
    expect((await fromSite("/auth/workspaces")).status).toBe(401);
  });

  test("stops at the ceiling of Workspaces per Owner, with an error that states it", async () => {
    const ada = await owner();
    const { limit } = await list(ada);
    expect(limit).toBe(5);
    for (let made = 0; made < limit; made++) {
      await created(ada);
    }
    const slug = freshSlug();
    const refused = await create(ada, { name: "One too many", slug });
    expect(refused.status).toBe(403);
    const body = z.object({ code: z.string(), message: z.string() }).parse(await refused.json());
    expect(body.code).toBe("workspace_limit_reached");
    expect(body.message).toContain("5 Workspaces");
    // The slug stays free for someone else.
    expect(await new Directory(env).resolve({ kind: "workspace_slug", value: slug })).toBe(
      undefined,
    );
    const listed = await list(ada);
    expect(listed.created).toBe(limit);
    expect(listed.workspaces).toHaveLength(limit + 1);
  });

  test("lets creations made at once pass the ceiling none of them", async () => {
    const ada = await owner();
    const answers = await Promise.all(
      Array.from({ length: 8 }, () => create(ada, { name: "Rush", slug: freshSlug() })),
    );
    expect(answers.filter((answer) => answer.status === 201)).toHaveLength(5);
    expect((await list(ada)).created).toBe(5);
  });
});

describe("the list of an Owner's Workspaces", () => {
  test("gives each one with its Members, their roles and its Projects", async () => {
    const agent = await claimedAgent();
    const ada = agent.owner;
    const team = await created(ada, "Platform team");
    const bob = await owner();
    await addMember("eu", team.id, bob, "member");
    const project = await asAgent(agent, "/v1/projects", {
      name: "Website",
      slug: freshSlug(),
      region: "us",
    });
    expect(project.status).toBe(201);
    const listed = await list(ada);
    expect(listed.created).toBe(1);
    const [personal, mine] = listed.workspaces;
    expect(personal).toMatchObject({ id: agent.workspace.id, personal: true, role: "owner" });
    expect(personal?.projects.map(({ name, region }) => ({ name, region }))).toEqual([
      { name: "Website", region: "us" },
    ]);
    expect(mine).toMatchObject({
      id: team.id,
      slug: team.slug,
      name: "Platform team",
      personal: false,
      role: "owner",
      projects: [],
    });
    expect(mine?.members.map(({ owner_id, role }) => ({ owner_id, role }))).toEqual([
      { owner_id: ada.ownerId, role: "owner" },
      { owner_id: bob.ownerId, role: "member" },
    ]);
    // Bob sees it too, as a member, beside his own personal Workspace; no email address shows.
    const seen = await list(bob);
    expect(seen.workspaces.map(({ id, role }) => ({ id, role }))).toContainEqual({
      id: team.id,
      role: "member",
    });
    expect(seen.created).toBe(0);
    expect(JSON.stringify(seen)).not.toContain("@");
  });
});

describe("renaming a Workspace and changing its slug", () => {
  test("lets its owner rename it and change its slug, which moves in the Directory", async () => {
    const ada = await owner();
    const team = await created(ada);
    const slug = freshSlug();
    const changed = await change(ada, team.id, { name: "Core team", slug });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ id: team.id, slug, name: "Core team" });
    const directory = new Directory(env);
    expect((await directory.resolve({ kind: "workspace_slug", value: slug }))?.id).toBe(team.id);
    expect(await directory.resolve({ kind: "workspace_slug", value: team.slug })).toBe(undefined);
    // The old slug is free again.
    await created(await owner("us"), "Taker", team.slug);
    const [, listed] = (await list(ada)).workspaces;
    expect(listed).toMatchObject({ slug, name: "Core team" });
  });

  test("lets an admin rename it and refuses a member with workspace_role_required", async () => {
    const ada = await owner();
    const team = await created(ada);
    const admin = await owner();
    const member = await owner();
    await addMember("eu", team.id, admin, "admin");
    await addMember("eu", team.id, member, "member");
    expect((await change(admin, team.id, { name: "Renamed by an admin" })).status).toBe(200);
    const refused = await change(member, team.id, { name: "Renamed by a member" });
    expect(refused.status).toBe(403);
    expect(await failureCode(refused)).toBe("workspace_role_required");
    const [, listed] = (await list(ada)).workspaces;
    expect(listed?.name).toBe("Renamed by an admin");
  });

  test("changes the slug of a personal Workspace too, and keeps it at the next sign-in", async () => {
    const email = `personal-${Date.now().toString(36)}@example.com`;
    const ada = { ...(await signUp("eu", email)), region: "eu" as const };
    const [personal] = (await list(ada)).workspaces;
    const slug = freshSlug();
    expect((await change(ada, personal?.id ?? "", { slug })).status).toBe(200);
    const again = { ...(await signUp("eu", email)), region: "eu" as const };
    const [kept] = (await list(again)).workspaces;
    expect(kept?.slug).toBe(slug);
  });

  test("refuses a slug taken elsewhere, a Workspace of others, and an empty change", async () => {
    const ada = await owner();
    const team = await created(ada);
    const other = await created(await owner("us"));
    const taken = await change(ada, team.id, { slug: other.slug });
    expect(taken.status).toBe(409);
    expect(await failureCode(taken)).toBe("workspace_slug_taken");
    const foreign = await change(ada, other.id, { name: "Mine now" });
    expect(foreign.status).toBe(404);
    expect(await failureCode(foreign)).toBe("workspace_not_found");
    const empty = await change(ada, team.id, {});
    expect(empty.status).toBe(400);
    const [, listed] = (await list(ada)).workspaces;
    expect(listed).toMatchObject({ slug: team.slug, name: team.name });
  });
});

describe("an Agent in a team Workspace", () => {
  test("creates, lists and reads a Project there once its Owner grants it write", async () => {
    const agent = await claimedAgent();
    const team = await created(agent.owner);
    // Not granted yet: the Project cannot be made there.
    const early = await asAgent(agent, "/v1/projects", {
      name: "Team site",
      slug: freshSlug(),
      region: "eu",
      workspace_id: team.id,
    });
    expect(early.status).toBe(403);
    const granted = await postFromSite(
      `/auth/agents/${agent.agentId}/scope`,
      {
        workspaces: [
          { id: agent.workspace.id, access: "write" },
          { id: team.id, access: "write" },
        ],
        projects: [],
        public_write: false,
      },
      { cookie: agent.owner.cookie },
    );
    expect(granted.status).toBe(200);
    const made = await asAgent(agent, "/v1/projects", {
      name: "Team site",
      slug: freshSlug(),
      region: "eu",
      workspace_id: team.id,
    });
    expect(made.status).toBe(201);
    const project = z.object({ id: z.string(), workspace_id: z.string() }).parse(await made.json());
    expect(project.workspace_id).toBe(team.id);
    const listed = z
      .object({ items: z.array(z.object({ id: z.string() })) })
      .parse(await (await asAgent(agent, "/v1/projects")).json());
    expect(listed.items.map(({ id }) => id)).toContain(project.id);
    expect((await asAgent(agent, `/v1/projects/${project.id}`)).status).toBe(200);
    // The Owner sees it among the Projects of the Workspace.
    const [, mine] = (await list(agent.owner)).workspaces;
    expect(mine?.projects.map(({ id }) => id)).toEqual([project.id]);

    // whoami names the Workspaces the Agent may reach, with its access in each.
    const who = z
      .object({
        grants: z.object({
          workspaces: z.array(
            z.object({
              id: z.string(),
              slug: z.string().nullable(),
              name: z.string().nullable(),
              access: z.string(),
            }),
          ),
        }),
      })
      .parse(await (await asAgent(agent, "/v1/whoami")).json());
    expect(who.grants.workspaces).toContainEqual({
      id: team.id,
      slug: team.slug,
      name: team.name,
      access: "write",
    });

    // Another Owner's Agent, without a grant, reaches neither the Workspace nor the Project.
    const stranger = await claimedAgent();
    const refused = await asAgent(stranger, "/v1/projects", {
      name: "Intruder",
      slug: freshSlug(),
      region: "eu",
      workspace_id: team.id,
    });
    expect(refused.status).toBe(404);
    expect(await apiError(refused)).toBe("workspace_not_found");
    const unseen = await asAgent(stranger, `/v1/projects/${project.id}`);
    expect(unseen.status).toBe(404);
    expect(await apiError(unseen)).toBe("project_not_found");
  });

  test("is offered at Claim and on the Agents page, so that an Owner grants an Agent the Workspace", async () => {
    const ada = await owner();
    const team = await created(ada);
    const offered = z
      .object({ workspaces: z.array(z.object({ id: z.string() })) })
      .parse(await (await fromSite("/auth/agents", { cookie: ada.cookie })).json());
    expect(offered.workspaces.map(({ id }) => id)).toContain(team.id);
    const agent = await claimedAgent({
      owner: ada,
      scope: () => ({
        workspaces: [{ id: team.id, access: "write" }],
        projects: [],
        public_write: false,
      }),
    });
    const made = await asAgent(agent, "/v1/projects", {
      name: "Claimed into it",
      slug: freshSlug(),
      region: "eu",
      workspace_id: team.id,
    });
    expect(made.status).toBe(201);
  });
});
