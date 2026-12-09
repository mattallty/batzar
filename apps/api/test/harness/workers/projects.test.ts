import { accountsDatabase } from "./accounts.ts";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { idempotencyOf } from "../../../src/idempotency.ts";
import { regional } from "../../../src/regions.ts";
import type { Region } from "../../../src/regions.ts";
import { apiError, claimedAgent, fromAgent } from "../../ceremony.ts";
import type { ClaimedAgent } from "../../ceremony.ts";
import { clock } from "../index.ts";

// Projects in the account stores of the Regions, in the Directory and in the Agent objects
// (test/projects.test.ts for what the API answers): what the Directory records of a Project, what
// the index of a Workspace keeps, a slug that the index holds although the Directory does not, and
// a key of `project_create` that a first call reserved and never released, which no request leaves
// behind.

const Created = z.object({ id: z.string() }).loose();
const Page = z.object({ items: z.array(z.object({ id: z.string() })) });

function call(agent: ClaimedAgent, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${agent.accessToken}`);
  return fromAgent(path, { ...init, headers });
}

function create(
  agent: ClaimedAgent,
  body: { name: string; slug: string; region: Region },
  key?: string,
): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (key !== undefined) {
    headers.set("idempotency-key", key);
  }
  return call(agent, "/v1/projects", { method: "POST", headers, body: JSON.stringify(body) });
}

describe("where a Project is stored", () => {
  test("the Directory records its identifier, slug and Region, and nothing else", async () => {
    const agent = await claimedAgent({ region: "eu" });
    const name = "A name only its Region knows";

    const response = await create(agent, { name, slug: "residency", region: "us" });
    expect(response.status).toBe(201);
    const project = Created.parse(await response.json());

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

    const response = await create(agent, { name: "Indexed", slug: "indexed", region: "us" });
    expect(response.status).toBe(201);
    const project = Created.parse(await response.json());

    const indexed = await accountsDatabase("eu")
      .prepare("SELECT * FROM projects WHERE id = ?1")
      .bind(project.id)
      .all();
    expect(indexed.results).toEqual([
      { id: project.id, workspace_id: agent.workspace.id, slug: "indexed", region: "us" },
    ]);
  });
});

describe("a creation that fails halfway", () => {
  test("withdraws its slug from the Directory, and no list shows it", async () => {
    const agent = await claimedAgent({ region: "eu" });
    // The Workspace's index already holds the slug, as if the Directory had lost it.
    await accountsDatabase("eu")
      .prepare(
        "INSERT INTO projects (id, workspace_id, slug, region) VALUES ('prj_00000000000000000000000000', ?1, 'stale', 'eu')",
      )
      .bind(agent.workspace.id)
      .run();

    const response = await create(agent, { name: "The website", slug: "stale", region: "us" });

    expect(response.status).toBe(409);
    expect(await apiError(response)).toBe("project_slug_taken");
    const published = await env.DIRECTORY.prepare(
      "SELECT id FROM published_identifiers WHERE kind = 'project_slug' AND within = ?1",
    )
      .bind(agent.workspace.id)
      .all<{ id: string }>();
    expect(published.results).toEqual([]);
    // An index entry whose object holds no Project is never listed.
    const listed = await call(agent, "/v1/projects");
    expect(listed.status).toBe(200);
    expect(Page.parse(await listed.json()).items).toEqual([]);
  });
});

describe("an idempotency key on the creation of a Project", () => {
  test("still being handled answers that it is in progress, until its reservation lapses", async () => {
    const agent = await claimedAgent({ region: "eu" });
    const body = { name: "The website", slug: "in-flight", region: "eu" as const };
    clock.stop();
    // A first call reserved the key, then failed before making its Project and releasing it.
    // The fingerprint is of the request as the API reads it, its defaults filled in.
    const idempotency = await idempotencyOf("in-flight", [
      "project_create",
      { ...body, review_required: false },
    ]);
    if (idempotency === undefined) {
      throw new Error("The key was not read.");
    }
    const reserved = await regional(env, { id: agent.agentId, region: "eu" })
      .agents.getByName(agent.agentId)
      .reserveProjectKey(idempotency, clock.now());
    if (reserved === "idempotency_key_reused") {
      throw new Error("The key was new.");
    }

    const pending = await create(agent, body, "in-flight");
    expect(pending.status).toBe(409);
    expect(await apiError(pending)).toBe("idempotency_key_in_progress");

    await clock.advance(61 * 1000);
    const retried = await create(agent, body, "in-flight");
    expect(retried.status).toBe(201);
    const made = Created.parse(await retried.json());
    // The Project takes the identifier fixed when the key was first reserved.
    expect(made.id).toBe(reserved.projectId);
    expect(Created.parse(await (await create(agent, body, "in-flight")).json())).toEqual(made);
  });
});
