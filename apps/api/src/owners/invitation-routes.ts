import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Invitation } from "../accounts/store.ts";
import type { Api, ApiEnv } from "../app.ts";
import { failure, ownerOfChange, readJson } from "../identity/claim-page.ts";
import { accept, decline, invitationsFor, invite, withdraw } from "./invitations.ts";
import type { InvitingOwner } from "./invitations.ts";
import { invitationsPerOwnerPerDay, invitationsPerWorkspacePerDay } from "./policy.ts";
import { currentOwner } from "./routes.ts";

/**
 * The invitations to a Workspace (#94), on the website's origin with the Owner's session cookie,
 * outside `/v1` and the OpenAPI document, like the rest of the Workspaces page: Agents never
 * invite, nor join.
 *
 * - `POST /auth/workspaces/:id/invitations` invites an address, for an `owner` or an `admin` of a
 *   team Workspace. The Workspaces page lists the invitations, `GET /auth/workspaces`.
 * - `POST /auth/workspaces/:id/invitations/:invitation/withdraw` withdraws a pending one.
 * - `GET /auth/invitations` lists those pending for the signed-in Owner's address.
 * - `POST /auth/invitations/:id/accept` and `/decline` settle one of them.
 */
type InvitationsContext = Context<ApiEnv>;

const Invited = z.object({ email: z.email().max(254) });

/** An invitation as the Workspaces page shows it: its address only while it is pending. */
export function shownInvitation(invitation: Invitation) {
  return {
    id: invitation.id,
    email: invitation.email ?? null,
    role: invitation.role,
    status: invitation.status,
    inviter_id: invitation.inviterId,
    inviter_name: invitation.inviterName,
    member_id: invitation.memberId ?? null,
    created_at: new Date(invitation.createdAt).toISOString(),
    expires_at: new Date(invitation.expiresAt).toISOString(),
    settled_at:
      invitation.settledAt === undefined ? null : new Date(invitation.settledAt).toISOString(),
  };
}

function invitingOwner(owner: { region: InvitingOwner["region"]; ownerId: string; email: string }) {
  return { region: owner.region, ownerId: owner.ownerId, email: owner.email.toLowerCase() };
}

function workspaceNotFound(c: InvitationsContext) {
  return failure(
    c,
    404,
    "workspace_not_found",
    "You belong to no Workspace with this identifier.",
    "Choose among the Workspaces the page lists.",
  );
}

function roleRequired(c: InvitationsContext) {
  return failure(
    c,
    403,
    "workspace_role_required",
    "Only an owner or an admin of the Workspace invites Owners and withdraws invitations.",
    "Ask one of its owners or admins.",
  );
}

function invitationNotFound(c: InvitationsContext) {
  return failure(
    c,
    404,
    "invitation_not_found",
    "No invitation with this identifier is pending for you: it may have been accepted, declined or withdrawn, or have expired.",
    "Open the invitations page to see those pending for your address.",
  );
}

export function registerInvitations(api: Api): void {
  api.post("/auth/workspaces/:id/invitations", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const body = await readJson(c, Invited);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the field email, the address to invite.",
        'For example {"email":"grace@example.com"}.',
      );
    }
    const invited = await invite(
      c.env,
      invitingOwner(signedIn.value),
      c.req.param("id"),
      body.email.trim().toLowerCase(),
    );
    switch (invited.outcome) {
      case "workspace_not_found":
        return workspaceNotFound(c);
      case "role_required":
        return roleRequired(c);
      case "workspace_personal":
        return failure(
          c,
          403,
          "workspace_personal",
          "A personal Workspace has one Member, its Owner: nobody is invited to it.",
          "Create a team Workspace on the Workspaces page, and invite Owners to it.",
        );
      case "rate_limited":
        return failure(
          c,
          429,
          "rate_limited",
          invited.limit === "owner"
            ? `You sent ${invitationsPerOwnerPerDay} invitations in the last 24 hours, the most an Owner may send.`
            : `This Workspace sent ${invitationsPerWorkspacePerDay} invitations in the last 24 hours, the most a Workspace may send.`,
          "Try again tomorrow. Invitations already sent stay valid for a week.",
        );
      case "already_member":
        return failure(
          c,
          409,
          "already_member",
          "An Owner with this address is already a Member of the Workspace.",
          "Nothing to do: they reach its Projects already.",
        );
      case "already_invited":
        return failure(
          c,
          409,
          "already_invited",
          "An invitation to this address is pending in the Workspace.",
          "Withdraw it first to send a new one.",
        );
      case "invitee_in_other_region":
        return failure(
          c,
          409,
          "invitee_in_other_region",
          "This address belongs to an Owner whose Home Region is not the Workspace's. Joining a Workspace of another Region is not possible yet.",
          "It comes with Workspaces that span Regions: https://github.com/mattallty/batzar/issues/96.",
        );
      default:
        c.header("Cache-Control", "no-store");
        return c.json(
          { ...shownInvitation(invited.invitation), email_sent: invited.emailSent },
          201,
        );
    }
  });

  api.post("/auth/workspaces/:id/invitations/:invitation/withdraw", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const withdrawn = await withdraw(
      c.env,
      invitingOwner(signedIn.value),
      c.req.param("id"),
      c.req.param("invitation"),
    );
    switch (withdrawn) {
      case "workspace_not_found":
        return workspaceNotFound(c);
      case "role_required":
        return roleRequired(c);
      case "invitation_not_found":
        return failure(
          c,
          404,
          "invitation_not_found",
          "No invitation with this identifier is pending in the Workspace: it may have been accepted, declined or withdrawn, or have expired.",
          "Reload the page to see where each invitation stands.",
        );
      default:
        c.header("Cache-Control", "no-store");
        return c.json({ invitation_id: c.req.param("invitation"), status: "withdrawn" });
    }
  });

  api.get("/auth/invitations", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const received = await invitationsFor(c.env, invitingOwner(owner));
    c.header("Cache-Control", "no-store");
    return c.json({
      invitations: received.map(({ invitation, region }) => ({
        id: invitation.id,
        workspace: {
          id: invitation.workspaceId,
          slug: invitation.workspaceSlug,
          name: invitation.workspaceName,
          region,
        },
        role: invitation.role,
        inviter_name: invitation.inviterName,
        created_at: new Date(invitation.createdAt).toISOString(),
        expires_at: new Date(invitation.expiresAt).toISOString(),
        // Joining a Workspace of another Region waits for #96.
        joinable: region === owner.region,
      })),
    });
  });

  api.post("/auth/invitations/:id/accept", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const accepted = await accept(c.env, invitingOwner(signedIn.value), c.req.param("id"));
    switch (accepted.outcome) {
      case "invitation_not_found":
        return invitationNotFound(c);
      case "invitation_across_regions":
        return failure(
          c,
          409,
          "invitation_across_regions",
          "This Workspace is stored in another Region than your account, and joining a Workspace of another Region is not possible yet.",
          "It comes with Workspaces that span Regions: https://github.com/mattallty/batzar/issues/96. You may decline the invitation meanwhile.",
        );
      default:
        c.header("Cache-Control", "no-store");
        return c.json({
          invitation_id: accepted.invitation.id,
          status: "accepted",
          workspace: {
            id: accepted.invitation.workspaceId,
            slug: accepted.invitation.workspaceSlug,
            name: accepted.invitation.workspaceName,
          },
          role: accepted.invitation.role,
        });
    }
  });

  api.post("/auth/invitations/:id/decline", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    if ((await decline(c.env, invitingOwner(signedIn.value), c.req.param("id"))) !== "declined") {
      return invitationNotFound(c);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ invitation_id: c.req.param("id"), status: "declined" });
  });
}
