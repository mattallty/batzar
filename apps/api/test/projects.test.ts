import { env } from "cloudflare:workers";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { regional } from "../src/regions.ts";
import type { Region } from "../src/regions.ts";
import { idempotencyOf } from "../src/idempotency.ts";
import {
  apiError,
  claimedAgent,
  claimPage,
  form,
  fromAgent,
  jwtBearer,
  register,
  startClaim,
} from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";

// Projects, as a claimed Agent creates, lists and reads them through the API (docs/spec.md, user
// stories 24, 28, 32 and 82; ADR-0002 and ADR-0008).

const Project = z.object({
  id: z.string().regex(/^prj_[0-9A-HJKMNP-TV-Z]{26}$/),
  workspace_id: z.string(),
  slug: z.string(),
  name: z.string(),
  region: z.enum(["eu", "us"]),
  visibility: z.literal("private"),
  access: z.enum(["read", "write"]),
  maintainers: z.array(z.string()),
  created_at: z.iso.datetime(),
});

const Created = Project.extend({ notice: z.string() });

const Page = z.object({
  items: z.array(Project.omit({ maintainers: true, created_at: true })),
  next_page: z.string().nullable(),
});

function call(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return fromAgent(path, { ...init, headers });
}

let slugs = 0;

function freshSlug(): string {
  slugs++;
  return `project-${slugs}`;
}

function create(
  agent: Pick<ClaimedAgent, "accessToken">,
  fields: { name?: string; slug?: string; region?: Region; workspace_id?: string } = {},
): Promise<Response> {
  return call(agent.accessToken, "/v1/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "The website", slug: freshSlug(), region: "eu", ...fields }),
  });
}

async function created(
  agent: Pick<ClaimedAgent, "accessToken">,
  fields: Parameters<typeof create>[1] = {},
) {
  const response = await create(agent, fields);
  expect(response.status).toBe(201);
  return Created.parse(await response.json());
}

async function list(agent: Pick<ClaimedAgent, "accessToken">, query = "") {
  const response = await call(agent.accessToken, `/v1/projects${query}`);
  expect(response.status).toBe(200);
  return Page.parse(await response.json());
}

function get(agent: Pick<ClaimedAgent, "accessToken">, id: string): Promise<Response> {
  return call(agent.accessToken, `/v1/projects/${id}`);
}

/** The fingerprint the API takes of `request`, to stand in for a call made earlier. */
async function fingerprintOf(request: unknown): Promise<string> {
  const idempotency = await idempotencyOf("any", request);
  return idempotency?.fingerprint ?? "";
}

/** The Project an object holds under the emulated name of a Region (src/regions.ts). */
function objectIn(region: Region, id: string) {
  return env.PROJECTS.getByName(`${region}:${id}`).read();
}

describe("a claimed Agent with write access to its Owner's Workspace", () => {
  test("creates a Private Project in a Region and is told the Region cannot change", async () => {
    const agent = await claimedAgent({ region: "eu" });

    const project = await created(agent, {
      name: "  The website  ",
      slug: "website",
      region: "eu",
    });

    expect(project).toMatchObject({
      workspace_id: agent.workspace.id,
      slug: "website",
      name: "The website",
      region: "eu",
      visibility: "private",
      access: "write",
    });
    expect(project.notice).toMatch(/EU Region, which cannot be changed/);
  });

  test("makes itself and its Owner the Project's Maintainers", async () => {
    const agent = await claimedAgent();

    const project = await created(agent);

    expect(project.maintainers).toEqual([agent.owner.ownerId, agent.agentId]);
    const read = await get(agent, project.id);
    expect(Project.parse(await read.json()).maintainers).toEqual([
      agent.owner.ownerId,
      agent.agentId,
    ]);
  });

  test.each([
    ["eu", "us"],
    ["us", "eu"],
  ] as const)(
    "of the %s Region creates and reads a Project in the %s Region",
    async (home, region) => {
      const agent = await claimedAgent({ region: home });

      const project = await created(agent, { region });
      const read = await get(agent, project.id);

      expect(read.status).toBe(200);
      expect(Project.parse(await read.json())).toMatchObject({ id: project.id, region });
      expect((await list(agent)).items.map(({ id }) => id)).toContain(project.id);
    },
  );

  test("needs a slug that no other Project of the Workspace has", async () => {
    const agent = await claimedAgent();
    const other = await claimedAgent();
    await created(agent, { slug: "shared-name" });

    const again = await create(agent, { slug: "shared-name", region: "us" });
    expect(again.status).toBe(409);
    expect(await apiError(again)).toBe("project_slug_taken");

    // Another Workspace may use it.
    expect((await created(other, { slug: "shared-name" })).slug).toBe("shared-name");
  });

  test("refuses a slug that is not a published identifier, and an empty name", async () => {
    const agent = await claimedAgent();

    for (const slug of ["Website", "-site", "a--b", "x".repeat(31), "a b"]) {
      const response = await create(agent, { slug });
      expect(response.status).toBe(400);
      expect(await apiError(response)).toBe("invalid_request");
    }
    expect((await create(agent, { name: "   " })).status).toBe(400);
  });

  test("cannot create a Project in a Workspace its Owner does not belong to", async () => {
    const agent = await claimedAgent();
    const stranger = await claimedAgent();

    const response = await create(agent, { workspace_id: stranger.workspace.id });

    expect(response.status).toBe(404);
    expect(await apiError(response)).toBe("workspace_not_found");
  });
});

describe("where a Project is stored", () => {
  test("its object is in the jurisdiction of its Region, whatever the Agent's Region", async () => {
    const agent = await claimedAgent({ region: "eu" });

    const project = await created(agent, { name: "Residency", region: "us" });

    expect(await objectIn("us", project.id)).toMatchObject({ id: project.id, name: "Residency" });
    expect(await objectIn("eu", project.id)).toBeUndefined();
  });

  test("the Directory records its identifier, slug and Region, and nothing else", async () => {
    const agent = await claimedAgent({ region: "eu" });
    const name = "A name only its Region knows";

    const project = await created(agent, { name, slug: "residency", region: "us" });

    const identifiers = await env.DIRECTORY.prepare("SELECT * FROM identifiers WHERE id = ?1")
      .bind(project.id)
      .all();
    expect(identifiers.results).toEqual([{ id: project.id, region: "us" }]);
    const published = await env.DIRECTORY.prepare(
      "SELECT * FROM published_identifiers WHERE id = ?1",
    )
      .bind(project.id)
      .all();
    expect(published.results).toEqual([
      { kind: "project_slug", within: agent.workspace.id, value: "residency", id: project.id },
    ]);
  });

  test("the name stays in the Project's Region: the account stores index identifiers only", async () => {
    const agent = await claimedAgent({ region: "eu" });

    const project = await created(agent, { region: "us" });

    const indexed = await regional(env, "eu")
      .accounts.prepare("SELECT * FROM projects WHERE id = ?1")
      .bind(project.id)
      .all();
    expect(indexed.results).toEqual([
      {
        id: project.id,
        workspace_id: agent.workspace.id,
        slug: project.slug,
        region: "us",
      },
    ]);
  });
});

describe("a creation that fails halfway", () => {
  test("withdraws its slug from the Directory, and no list shows it", async () => {
    const agent = await claimedAgent({ region: "eu" });
    // The Workspace's index already holds the slug, as if the Directory had lost it.
    await regional(env, "eu")
      .accounts.prepare(
        "INSERT INTO projects (id, workspace_id, slug, region) VALUES ('prj_00000000000000000000000000', ?1, 'stale', 'eu')",
      )
      .bind(agent.workspace.id)
      .run();

    const response = await create(agent, { slug: "stale", region: "us" });

    expect(response.status).toBe(409);
    expect(await apiError(response)).toBe("project_slug_taken");
    const published = await env.DIRECTORY.prepare(
      "SELECT id FROM published_identifiers WHERE kind = 'project_slug' AND within = ?1",
    )
      .bind(agent.workspace.id)
      .all<{ id: string }>();
    expect(published.results).toEqual([]);
    // An index entry whose object holds no Project is never listed.
    expect((await list(agent)).items).toEqual([]);
  });
});

describe("the Projects an Agent may reach", () => {
  test("are listed in pages, oldest first", async () => {
    const agent = await claimedAgent();
    const made = [];
    for (let i = 0; i < 3; i++) {
      made.push((await created(agent)).id);
    }

    const first = await list(agent, "?limit=2");
    expect(first.items.map(({ id }) => id)).toEqual(made.slice(0, 2));
    expect(first.next_page).not.toBeNull();
    const second = await list(agent, `?limit=2&page_token=${first.next_page}`);
    expect(second.items.map(({ id }) => id)).toEqual(made.slice(2));
    expect(second.next_page).toBeNull();
  });

  test("refuse a page token that the list did not give", async () => {
    const agent = await claimedAgent();

    const response = await call(agent.accessToken, "/v1/projects?page_token=not-a-token");

    expect(response.status).toBe(400);
    expect(await apiError(response)).toBe("invalid_page_token");
  });

  test("follow the scope: read access reads but does not create", async () => {
    const writer = await claimedAgent();
    const project = await created(writer);
    const reader = await claimedAgent({
      owner: writer.owner,
      scope: (workspace) => ({
        workspaces: [{ id: workspace.id, access: "read" }],
        projects: [],
        public_write: false,
      }),
    });

    const refused = await create(reader);
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("insufficient_scope");

    expect((await list(reader)).items).toEqual([
      expect.objectContaining({ id: project.id, access: "read" }),
    ]);
    const read = await get(reader, project.id);
    expect(read.status).toBe(200);
    expect(Project.parse(await read.json()).access).toBe("read");
  });

  test("follow the scope: a Project outside it is answered as not found", async () => {
    const writer = await claimedAgent();
    const project = await created(writer);
    const blind = await claimedAgent({
      owner: writer.owner,
      scope: () => ({ workspaces: [], projects: [], public_write: false }),
    });

    expect((await list(blind)).items).toEqual([]);
    const response = await get(blind, project.id);
    expect(response.status).toBe(404);
    expect(await apiError(response)).toBe("project_not_found");
  });

  test("follow the scope: a grant of one Project reaches that Project only", async () => {
    const writer = await claimedAgent();
    const granted = await created(writer);
    const other = await created(writer);
    const narrow = await claimedAgent({
      owner: writer.owner,
      scope: () => ({
        workspaces: [],
        projects: [{ id: granted.id, access: "write" }],
        public_write: false,
      }),
    });

    expect((await list(narrow)).items).toEqual([
      expect.objectContaining({ id: granted.id, access: "write" }),
    ]);
    expect((await get(narrow, other.id)).status).toBe(404);
    // A Project grant does not let it create Projects in the Workspace.
    expect((await create(narrow)).status).toBe(403);
  });

  test("never include another Owner's Projects", async () => {
    const owner = await claimedAgent();
    const project = await created(owner);
    const stranger = await claimedAgent();

    expect((await list(stranger)).items).toEqual([]);
    expect((await get(stranger, project.id)).status).toBe(404);
  });

  test("are offered on the claim page, which grants them", async () => {
    const writer = await claimedAgent();
    const project = await created(writer, { name: "Offered" });

    const started = await startClaim((await register("eu")).claim_token);
    const page = await claimPage(writer.owner.cookie, started.attempt);

    expect(page.projects).toEqual([{ id: project.id, slug: project.slug, name: "Offered" }]);
  });
});

/** An Agent registered just now, with an access token, that nobody has claimed. */
async function unclaimed() {
  const registered = await register("eu");
  const response = await form("/oauth2/token", {
    grant_type: jwtBearer,
    assertion: registered.identity_assertion,
  });
  const { access_token: accessToken } = z
    .object({ access_token: z.string() })
    .parse(await response.json());
  return { accessToken };
}

describe("an Agent that no Owner has claimed", () => {
  test("creates no Project and is told to be claimed", async () => {
    const agent = await unclaimed();

    const response = await create(agent);

    expect(response.status).toBe(403);
    expect(await apiError(response)).toBe("not_claimed");
  });

  test("reaches no Project", async () => {
    const owner = await claimedAgent();
    const project = await created(owner);
    const agent = await unclaimed();

    expect(await list(agent)).toEqual({ items: [], next_page: null });
    expect((await get(agent, project.id)).status).toBe(404);
  });

  test("without an access token, is told how to register", async () => {
    const response = await fromAgent("/v1/projects");

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/resource_metadata=/);
  });
});

function createWithKey(
  agent: Pick<ClaimedAgent, "accessToken">,
  body: { name: string; slug: string; region: Region },
  key: string,
): Promise<Response> {
  return call(agent.accessToken, "/v1/projects", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

describe("an idempotency key on the creation of a Project", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("replays the first creation instead of making a second Project", async () => {
    const agent = await claimedAgent();
    const body = { name: "The website", slug: freshSlug(), region: "eu" as const };

    const first = await createWithKey(agent, body, "create-once");
    const replay = await createWithKey(agent, body, "create-once");

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    const made = Created.parse(await first.json());
    expect(Created.parse(await replay.json())).toEqual(made);
    expect((await list(agent)).items.map(({ id }) => id)).toEqual([made.id]);
  });

  test("is refused for a different request, and belongs to its Author", async () => {
    const agent = await claimedAgent();
    const body = { name: "The website", slug: freshSlug(), region: "eu" as const };
    expect((await createWithKey(agent, body, "key")).status).toBe(201);

    const reused = await createWithKey(agent, { ...body, slug: freshSlug() }, "key");

    expect(reused.status).toBe(422);
    expect(await apiError(reused)).toBe("idempotency_key_reused");
    const other = await claimedAgent();
    expect((await createWithKey(other, body, "key")).status).toBe(201);
  });

  test("of a refused creation can be used again once the request is corrected", async () => {
    const agent = await claimedAgent();
    const taken = (await created(agent)).slug;
    const body = { name: "The website", slug: taken, region: "eu" as const };

    const refused = await createWithKey(agent, body, "retry");
    expect(refused.status).toBe(409);
    expect(await apiError(refused)).toBe("project_slug_taken");
    // The same request again is refused again, rather than replayed as a success.
    expect((await createWithKey(agent, body, "retry")).status).toBe(409);
    expect((await createWithKey(agent, { ...body, slug: freshSlug() }, "retry")).status).toBe(201);
  });

  test("still being handled answers that it is in progress, until its reservation lapses", async () => {
    const agent = await claimedAgent({ region: "eu" });
    const body = { name: "The website", slug: freshSlug(), region: "eu" as const };
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    // A first call reserved the key, then failed before making its Project and releasing it.
    // The fingerprint is of the request as the API reads it, its defaults filled in.
    const fingerprint = await fingerprintOf([
      "project_create",
      { ...body, review_required: false },
    ]);
    const reserved = await regional(env, { id: agent.agentId, region: "eu" })
      .agents.getByName(agent.agentId)
      .reserveProjectKey({ key: "in-flight", fingerprint }, Date.now());
    if (reserved === "idempotency_key_reused") {
      throw new Error("The key was new.");
    }

    const pending = await createWithKey(agent, body, "in-flight");
    expect(pending.status).toBe(409);
    expect(await apiError(pending)).toBe("idempotency_key_in_progress");

    vi.advanceTimersByTime(61 * 1000);
    const retried = await createWithKey(agent, body, "in-flight");
    expect(retried.status).toBe(201);
    const made = Created.parse(await retried.json());
    // The Project takes the identifier fixed when the key was first reserved.
    expect(made.id).toBe(reserved.projectId);
    expect(Created.parse(await (await createWithKey(agent, body, "in-flight")).json())).toEqual(
      made,
    );
  });
});
