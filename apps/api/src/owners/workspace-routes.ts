import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../app.ts";
import { failure, ownerOfChange, readJson } from "../identity/claim-page.ts";
import { regional } from "../regions.ts";
import { storesOf } from "../stores.ts";
import { currentOwner } from "./routes.ts";
import { deploymentCeilingPassed, tunable } from "../limits.ts";
import { leaseTimeoutAboveCeiling, notOnThisDeployment } from "../errors.ts";
import type { TunableLimit } from "../limits.ts";
import { shownLimits, snake, tuneWorkspace } from "./workspace-limits.ts";
import { invitationsOf, mayInvite, shownInvitation } from "./invitations.ts";
import {
  changeWorkspace,
  countCreatedWorkspaces,
  createWorkspace,
  invalidChoice,
  removeFromWorkspace,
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
 *   the invitations of those they are an `owner` or an `admin` of (#94, `invitation-routes.ts`),
 *   and how many the Owner created of the most they may.
 * - `POST /auth/workspaces` creates one, with a name and a slug.
 * - `POST /auth/workspaces/:id` renames one or changes its slug, for an `owner` or an `admin`.
 * - `POST /auth/workspaces/:id/limits` sets the limits its Projects start from, for an `owner` or
 *   an `admin` (issue #105), and pushes them to each of its Projects.
 * - `POST /auth/workspaces/:id/members/:owner/remove` removes another Member, for an `owner` or an
 *   `admin` (issue #95); only an `owner` removes an `owner`.
 * - `POST /auth/workspaces/:id/leave` takes the signed-in Owner out of a team Workspace (#95).
 *
 * A Workspace keeps at least one `owner`: its last one neither leaves nor is removed.
 */
type WorkspacesContext = Context<ApiEnv>;

const NewWorkspace = z.object({ name: z.string(), slug: z.string() });
/** A limit the change sets, between its floor and its platform ceiling, or unsets with `null`. */
function limitField(name: TunableLimit, unit: string) {
  const { floor, ceiling } = tunable[name];
  const message = `Keep ${snake(name)} between ${String(floor)} and ${String(ceiling)} ${unit}, or send null for the platform default.`;
  return z
    .number({ error: message })
    .int(message)
    .min(floor, message)
    .max(ceiling, message)
    .nullable()
    .optional();
}

const shapeOfLimits =
  "Send a JSON object with one or more of writes_per_agent, writes_per_owner and lease_timeout_minutes, each a whole number or null.";

const LimitChange = z
  .object({
    writes_per_agent: limitField("writesPerAgent", "writes an hour"),
    writes_per_owner: limitField("writesPerOwner", "writes an hour"),
    lease_timeout_minutes: limitField("leaseTimeoutMinutes", "minutes"),
  })
  .refine(
    (change) =>
      change.writes_per_agent !== undefined ||
      change.writes_per_owner !== undefined ||
      change.lease_timeout_minutes !== undefined,
    shapeOfLimits,
  );

/**
 * The change of a Workspace's limits that the request holds, or the message of what is wrong with
 * it, which states the bounds of a limit out of them.
 */
async function limitChange(
  c: WorkspacesContext,
): Promise<{ ok: true; value: z.infer<typeof LimitChange> } | { ok: false; message: string }> {
  const general = shapeOfLimits;
  if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
    return { ok: false, message: general };
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { ok: false, message: general };
  }
  const parsed = LimitChange.safeParse(body);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, message: parsed.error.issues[0]?.message ?? general };
}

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

/**
 * What a departure from a Workspace answers (#95): the Owner who left or was removed, or why not.
 */
async function departure(c: WorkspacesContext, memberId: string | undefined) {
  const signedIn = await ownerOfChange(c);
  if (!signedIn.ok) {
    return signedIn.refusal;
  }
  const owner = signedIn.value;
  const leaving = memberId === undefined || memberId === owner.ownerId;
  const departed = await removeFromWorkspace(
    c.env,
    owner.region,
    owner.ownerId,
    c.req.param("id") ?? "",
    memberId ?? owner.ownerId,
  );
  switch (departed) {
    case "not_on_this_deployment":
      return c.json(notOnThisDeployment("Removing a Member from a Workspace, or leaving one"), 400);
    case "workspace_not_found":
      return failure(
        c,
        404,
        "workspace_not_found",
        "You belong to no Workspace with this identifier.",
        "Choose among the Workspaces the page lists.",
      );
    case "workspace_personal":
      return failure(
        c,
        403,
        "workspace_personal",
        "A personal Workspace has one Member, its Owner, who cannot leave it.",
        "Leave or remove Members in a team Workspace.",
      );
    case "role_required":
      return failure(
        c,
        403,
        "workspace_role_required",
        "Only an owner or an admin of the Workspace removes another Member.",
        "Ask one of its owners or admins, or leave the Workspace yourself.",
      );
    case "owner_role_required":
      return failure(
        c,
        403,
        "workspace_role_required",
        "Only an owner of the Workspace removes another owner.",
        "Ask one of its owners.",
      );
    case "member_not_found":
      return failure(
        c,
        404,
        "member_not_found",
        "No Member of the Workspace has this identifier: they may have left it, or been removed.",
        "Reload the page to see its Members.",
      );
    case "last_owner":
      return failure(
        c,
        409,
        "last_owner",
        leaving
          ? "You are the last owner of the Workspace, which always keeps one."
          : "This Member is the last owner of the Workspace, which always keeps one.",
        "Its last owner stays a Member until the Workspace can be deleted, which is not possible yet.",
      );
    default:
      c.header("Cache-Control", "no-store");
      return c.json({
        workspace_id: c.req.param("id"),
        owner_id: memberId ?? owner.ownerId,
        status: leaving ? "left" : "removed",
      });
  }
}

export function registerWorkspaces(api: Api): void {
  api.post("/auth/workspaces/:id/members/:owner/remove", (c) => departure(c, c.req.param("owner")));

  api.post("/auth/workspaces/:id/leave", (c) => departure(c, undefined));

  api.get("/auth/workspaces", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const home = regional(c.env, owner.region);
    const workspaces = await workspacesOfOwner(c.env, home, owner.ownerId);
    c.header("Cache-Control", "no-store");
    return c.json({
      workspaces: await Promise.all(
        workspaces.map(async (workspace) => ({
          ...workspace,
          // The invitations, their addresses among them, are for those who may invite.
          invitations:
            mayInvite(workspace.role) && !workspace.personal
              ? (await invitationsOf(c.env, owner.region, workspace.id)).map(shownInvitation)
              : [],
        })),
      ),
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
  api.post("/auth/workspaces/:id/limits", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const asked = await limitChange(c);
    if (!asked.ok) {
      return invalid(
        c,
        asked.message,
        '{"writes_per_agent":300} or {"lease_timeout_minutes":null}',
      );
    }
    const body = asked.value;
    const ceiling = deploymentCeilingPassed(
      "leaseTimeoutMinutes",
      body.lease_timeout_minutes,
      storesOf(c.env),
    );
    if (ceiling !== undefined) {
      return invalid(
        c,
        leaseTimeoutAboveCeiling(tunable.leaseTimeoutMinutes.floor, ceiling).message,
        '{"lease_timeout_minutes":30}',
      );
    }
    const changes = {
      writesPerAgent: body.writes_per_agent,
      writesPerOwner: body.writes_per_owner,
      leaseTimeoutMinutes: body.lease_timeout_minutes,
    };
    const tuned = await tuneWorkspace(
      c.env,
      owner.region,
      owner.ownerId,
      c.req.param("id"),
      changes,
    );
    switch (tuned.outcome) {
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
          "Only an owner or an admin of the Workspace tunes its brakes.",
          "Ask one of its owners or admins.",
        );
      case "not_propagated":
        return failure(
          c,
          502,
          "limits_not_propagated",
          "The limits are saved, but some Projects of the Workspace did not receive them and keep their former values.",
          "Send the same change again to push it again.",
        );
      default:
        c.header("Cache-Control", "no-store");
        return c.json({ limits: shownLimits(tuned.limits.limits, storesOf(c.env)) });
    }
  });
}
