import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { Directory } from "../../../src/directory.ts";
import { newId } from "../../../src/ids.ts";
import { regional } from "../../../src/regions.ts";
import type { Region } from "../../../src/regions.ts";
import { postFromSite, signUp } from "../../ceremony.ts";
import type { SignedIn } from "../../ceremony.ts";

// Team Workspaces in the account stores of the Regions and in the Directory (issue #93, and
// test/workspaces.test.ts for what the API answers): what a Workspace's row keeps, what the
// Directory records of it and of the slugs it refuses or lets go, and a slug that a Workspace of
// the Region bears although the Directory does not hold it, which no request makes.

const Made = z.object({ id: z.string(), slug: z.string(), name: z.string() });

let slugs = 0;

/** A slug that no other test uses. */
function freshSlug(): string {
  slugs++;
  return `store-${slugs}-${Date.now().toString(36)}`;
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

function change(by: SignedIn, workspaceId: string, body: unknown) {
  return postFromSite(`/auth/workspaces/${workspaceId}`, body, { cookie: by.cookie });
}

async function failureCode(response: Response): Promise<string> {
  return z.object({ code: z.string() }).parse(await response.json()).code;
}

describe("creating a Workspace", () => {
  test("makes the signed-in Owner its first Member, as owner, in their Home Region", async () => {
    for (const region of ["eu", "us"] as const) {
      const ada = await owner(region);
      const made = await created(ada, "  Platform team  ");
      const stored = await regional(env, region)
        .accounts.prepare("SELECT name, slug, created_by FROM workspaces WHERE id = ?1")
        .bind(made.id)
        .first();
      expect(stored).toEqual({ name: "Platform team", slug: made.slug, created_by: ada.ownerId });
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

  test("stops at the ceiling of Workspaces per Owner, with an error that states it", async () => {
    const ada = await owner();
    // Five Workspaces, the ceiling.
    for (let made = 0; made < 5; made++) {
      await created(ada);
    }
    const slug = freshSlug();
    const refused = await create(ada, { name: "One too many", slug });
    expect(refused.status).toBe(403);
    expect(await failureCode(refused)).toBe("workspace_limit_reached");
    // The slug stays free for someone else.
    expect(await new Directory(env).resolve({ kind: "workspace_slug", value: slug })).toBe(
      undefined,
    );
  });
});

describe("renaming a Workspace and changing its slug", () => {
  test("lets its owner rename it and change its slug, which moves in the Directory", async () => {
    const ada = await owner();
    const team = await created(ada);
    const slug = freshSlug();
    const changed = await change(ada, team.id, { name: "Core team", slug });
    expect(changed.status).toBe(200);
    const directory = new Directory(env);
    expect((await directory.resolve({ kind: "workspace_slug", value: slug }))?.id).toBe(team.id);
    expect(await directory.resolve({ kind: "workspace_slug", value: team.slug })).toBe(undefined);
  });
});
