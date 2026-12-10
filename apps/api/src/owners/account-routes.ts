import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AccountDeletionPlan, WorkspaceOfDeletion } from "../accounts/store.ts";
import type { Api, ApiEnv } from "../app.ts";
import { notOnThisDeployment } from "../errors.ts";
import { failure, ownerOfChange, readJson } from "../identity/claim-page.ts";
import { accountDeletionPlan, deleteOwnerAccount } from "./account-deletion.ts";
import { recentSignInSeconds } from "./policy.ts";
import { currentOwner, expiredSessionCookies } from "./routes.ts";

/**
 * Deleting an Owner's account on the website (issue #109, ADR-0027). Like the other operations of
 * the account page, these answer on the website's origin with the Owner's session cookie, outside
 * `/v1` and the OpenAPI document.
 *
 * - `GET /auth/account/deletion` says what deleting the account would do: the Agents it revokes,
 *   the Workspaces it erases with their Projects, those the Owner leaves, and among those the ones
 *   of which they are the last `owner`, which stop the deletion.
 * - `POST /auth/account/delete` deletes it, after a recent sign-in, with the account's address
 *   typed as `{"email": "…"}` to confirm, and expires the session cookies.
 */
type AccountContext = Context<ApiEnv>;

const Confirmation = z.object({ email: z.string().max(254) });

function workspace(shown: WorkspaceOfDeletion) {
  return {
    id: shown.id,
    slug: shown.slug,
    name: shown.name,
    personal: shown.personal,
    projects: shown.projects,
  };
}

function rendered(plan: AccountDeletionPlan) {
  return {
    agents: plan.agents,
    erased_workspaces: plan.erased.map(workspace),
    left_workspaces: plan.left.map(workspace),
    last_owner_of: plan.lastOwner.map(workspace),
  };
}

function notHere(c: AccountContext) {
  return c.json(notOnThisDeployment("Deleting an account"), 400);
}

function nobody(c: AccountContext) {
  return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
}

export function registerAccount(api: Api): void {
  api.get("/auth/account/deletion", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return nobody(c);
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const plan = await accountDeletionPlan(c.env, owner.region, owner.ownerId);
    if (plan === "not_on_this_deployment") {
      return notHere(c);
    }
    if (plan === undefined) {
      return nobody(c);
    }
    c.header("Cache-Control", "no-store");
    return c.json(rendered(plan));
  });

  api.post("/auth/account/delete", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    if (Date.now() - owner.signedInAt > recentSignInSeconds * 1000) {
      return failure(
        c,
        403,
        "recent_sign_in_required",
        `Deleting your account needs a sign-in of the last ${String(recentSignInSeconds / 60)} minutes.`,
        "Sign out, sign in again, then delete the account.",
      );
    }
    const body = await readJson(c, Confirmation);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the field email: the account's address, typed to confirm.",
        'For example {"email":"ada@example.com"}.',
      );
    }
    if (body.email.trim().toLowerCase() !== owner.email.toLowerCase()) {
      return failure(
        c,
        400,
        "confirmation_mismatch",
        "The address typed is not the account's.",
        "Type the address you sign in with, exactly as the page shows it.",
      );
    }
    const deleted = await deleteOwnerAccount(c.env, owner.region, owner.ownerId, "refuse");
    switch (deleted.status) {
      case "not_on_this_deployment":
        return notHere(c);
      case "owner_not_found":
        return nobody(c);
      case "last_owner":
        return c.json(
          {
            code: "last_owner",
            message: `You are the last owner of ${deleted.workspaces.length === 1 ? "a Workspace" : "Workspaces"} that other Members share, which always keeps one.`,
            hint: "Make another Member an owner of each, or remove its other Members, then delete the account.",
            workspaces: deleted.workspaces.map(workspace),
          },
          409,
        );
      default: {
        const answer = c.json({ deleted: true, ...rendered(deleted.plan) });
        answer.headers.set("Cache-Control", "no-store");
        for (const header of expiredSessionCookies(c)) {
          answer.headers.append("Set-Cookie", header);
        }
        return answer;
      }
    }
  });
}
