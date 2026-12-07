import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../app.ts";
import { failure, ownerOfChange, readJson } from "../identity/claim-page.ts";
import { regional } from "../regions.ts";
import { currentOwner } from "./routes.ts";
import {
  changeWorkspace,
  countCreatedWorkspaces,
  createWorkspace,
  invalidChoice,
  workspacesOfOwner,
  workspacesPerOwner,
} from "./workspaces.ts";

/**
 * The Workspaces page's operations (issue #93): an Owner lists the Workspaces they belong to,
 * creates one beside their personal Workspace, and renames one or changes its slug. Like the
 * Agents page, they answer on the website's origin with the Owner's session cookie, outside `/v1`
 * and the OpenAPI document: Owners manage Workspaces, Agents never do. An Agent learns the
 * Workspaces it may reach from `whoami`.
 *
 * - `GET /auth/workspaces` lists the Owner's Workspaces, with their Members, roles and Projects,
 *   and how many the Owner created of the most they may.
 * - `POST /auth/workspaces` creates one, with a name and a slug.
 * - `POST /auth/workspaces/:id` renames one or changes its slug, for an `owner` or an `admin`.
 */
type WorkspacesContext = Context<ApiEnv>;

const NewWorkspace = z.object({ name: z.string(), slug: z.string() });
const WorkspaceChange = z
  .object({ name: z.string().optional(), slug: z.string().optional() })
  .refine((change) => change.name !== undefined || change.slug !== undefined);

function invalid(c: WorkspacesContext, message: string, example: string) {
  return failure(c, 400, "invalid_request", message, `For example ${example}.`);
}

function slugTaken(c: WorkspacesContext, slug: string) {
  return failure(
    c,
    409,
    "workspace_slug_taken",
    `The slug ${slug} belongs to another Workspace, in this Region or the other.`,
    "Choose another slug.",
  );
}

export function registerWorkspaces(api: Api): void {
  api.get("/auth/workspaces", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const home = regional(c.env, owner.region);
    c.header("Cache-Control", "no-store");
    return c.json({
      workspaces: await workspacesOfOwner(c.env, home, owner.ownerId),
      created: await countCreatedWorkspaces(home, owner.ownerId),
      limit: workspacesPerOwner,
    });
  });

  api.post("/auth/workspaces", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const body = await readJson(c, NewWorkspace);
    const example = '{"name":"Platform team","slug":"platform-team"}';
    if (body === undefined) {
      return invalid(c, "Send a JSON object with the fields name and slug.", example);
    }
    const why = invalidChoice(body);
    if (why !== undefined) {
      return invalid(c, why, example);
    }
    const made = await createWorkspace(c.env, owner.region, owner.ownerId, body);
    if (made === "slug_taken") {
      return slugTaken(c, body.slug);
    }
    if (made === "limit_reached") {
      return failure(
        c,
        403,
        "workspace_limit_reached",
        `You already created ${workspacesPerOwner} Workspaces, the most one Owner may create; your personal Workspace does not count.`,
        "Work in one of the Workspaces you have.",
      );
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ...made, region: owner.region, role: "owner" }, 201);
  });

  api.post("/auth/workspaces/:id", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const body = await readJson(c, WorkspaceChange);
    const example = '{"name":"Platform team"} or {"slug":"platform"}';
    if (body === undefined) {
      return invalid(c, "Send a JSON object with the field name, slug, or both.", example);
    }
    const why = invalidChoice(body);
    if (why !== undefined) {
      return invalid(c, why, example);
    }
    const changed = await changeWorkspace(
      c.env,
      owner.region,
      owner.ownerId,
      c.req.param("id"),
      body,
    );
    switch (changed) {
      case "workspace_not_found":
        return failure(
          c,
          404,
          "workspace_not_found",
          "You belong to no Workspace with this identifier.",
          "Choose among the Workspaces the page lists.",
        );
      case "role_required":
        return failure(
          c,
          403,
          "workspace_role_required",
          "Only an owner or an admin of the Workspace renames it or changes its slug.",
          "Ask one of its owners or admins.",
        );
      case "slug_taken":
        return slugTaken(c, body.slug ?? "");
      case "changed_meanwhile":
        return failure(
          c,
          409,
          "workspace_changed",
          "The Workspace's slug changed while this change was made.",
          "Reload the page and try again.",
        );
      default:
        c.header("Cache-Control", "no-store");
        return c.json(changed);
    }
  });
}
