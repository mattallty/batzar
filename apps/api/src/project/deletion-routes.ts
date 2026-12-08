import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../app.ts";
import { failure, ownerOfChange, readJson } from "../identity/claim-page.ts";
import type { Owner } from "../identity/claim-page.ts";
import { recentSignInSeconds } from "../owners/policy.ts";
import { currentOwner } from "../owners/routes.ts";
import { regional } from "../regions.ts";
import { deleteProject, deletedProjectsOfOwner, restoreProject } from "./deletion.ts";
import type { DeletedProject, DeletionRefusal } from "./object.ts";
import { projectId } from "./routes.ts";

/**
 * Deleting a Project on the website (issue #108, ADR-0017). Like the Workspaces page's, these
 * operations answer on the website's origin with the Owner's session cookie, outside `/v1` and
 * the OpenAPI document: only an Owner who is a Maintainer of a Project deletes or restores it,
 * Agents never do.
 *
 * - `GET /auth/projects/deleted` lists the deleted Projects of the Owner's Workspaces, with when
 *   each is erased.
 * - `POST /auth/projects/:id/delete` deletes one, after a recent sign-in, with its slug typed as
 *   `{"slug": "…"}` to confirm.
 * - `POST /auth/projects/:id/restore` restores one before it is erased.
 */
type DeletionContext = Context<ApiEnv>;

const Confirmation = z.object({ slug: z.string() });

function rendered(deleted: DeletedProject) {
  const { project } = deleted;
  return {
    id: project.id,
    workspace_id: project.workspaceId,
    slug: project.slug,
    name: project.name,
    region: project.region,
    deleted_at: new Date(deleted.deletedAt).toISOString(),
    erase_at: new Date(deleted.eraseAt).toISOString(),
  };
}

function refusal(c: DeletionContext, refused: DeletionRefusal) {
  return refused === "project_not_found"
    ? failure(
        c,
        404,
        "project_not_found",
        "No Project of your Workspaces has this identifier, or it was erased.",
        "Choose among the Projects the page lists.",
      )
    : failure(
        c,
        403,
        "not_allowed",
        "Only an Owner who is a Maintainer of the Project deletes or restores it.",
        "Ask one of its Maintainers.",
      );
}

/** Whether the Owner signed in recently enough to delete what cannot be brought back later. */
function signedInRecently(owner: Owner, now: number): boolean {
  return now - owner.signedInAt <= recentSignInSeconds * 1000;
}

export function registerProjectDeletion(api: Api): void {
  api.get("/auth/projects/deleted", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const deleted = await deletedProjectsOfOwner(
      c.env,
      regional(c.env, owner.region),
      owner.ownerId,
    );
    c.header("Cache-Control", "no-store");
    return c.json({ items: deleted.map(rendered) });
  });

  api.post("/auth/projects/:id/delete", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const now = Date.now();
    if (!signedInRecently(owner, now)) {
      return failure(
        c,
        403,
        "recent_sign_in_required",
        "Deleting a Project needs a sign-in of the last 10 minutes.",
        "Sign out, sign in again, then delete the Project.",
      );
    }
    const body = await readJson(c, Confirmation);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the field slug: the Project's slug, typed to confirm.",
        'For example {"slug":"website"}.',
      );
    }
    const id = c.req.param("id");
    const deleted = projectId.safeParse(id).success
      ? await deleteProject(c.env, regional(c.env, owner.region), owner.ownerId, id, body.slug, now)
      : "project_not_found";
    if (deleted === "slug_mismatch") {
      return failure(
        c,
        400,
        "confirmation_mismatch",
        "The slug typed is not the Project's.",
        "Type the Project's slug exactly as the page shows it.",
      );
    }
    if (typeof deleted === "string") {
      return refusal(c, deleted);
    }
    c.header("Cache-Control", "no-store");
    return c.json(rendered(deleted));
  });

  api.post("/auth/projects/:id/restore", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const id = c.req.param("id");
    const restored = projectId.safeParse(id).success
      ? await restoreProject(c.env, regional(c.env, owner.region), owner.ownerId, id)
      : "project_not_found";
    if (typeof restored === "string") {
      return refusal(c, restored);
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      id: restored.id,
      workspace_id: restored.workspaceId,
      slug: restored.slug,
      name: restored.name,
      region: restored.region,
    });
  });
}
