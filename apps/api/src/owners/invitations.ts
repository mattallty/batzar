import type { Invitation } from "../accounts/store.ts";
import { sendEmail, takeFromBudget } from "../email.ts";
import { newId } from "../ids.ts";
import { openRegions, regional } from "../regions.ts";
import type { Region } from "../regions.ts";
import { siteOrigin } from "./auth.ts";
import { addToCount, takeFromCount } from "./counters.ts";
import { invitationEmail } from "./messages.ts";
import {
  invitationLifetimeSeconds,
  invitationsPerOwnerPerDay,
  invitationsPerWorkspacePerDay,
} from "./policy.ts";
import { mayRename } from "./workspaces.ts";

/**
 * Invitations to a Workspace (#94). An `owner` or an `admin` of a team Workspace invites an
 * address; the email that goes out leads to the invitations page, where the Owner signed in with
 * that address accepts or declines. Accepting makes them a Member with the invitation's role, and
 * changes no scope: the Owner grants each of their Agents the Workspace on the Agents page.
 *
 * The invited address is account data (ADR-0001), stored like the address a `service_auth`
 * registration names: in the Workspace's Home Region, which this issue keeps the invitee's too, and
 * only while the invitation is pending. An address whose account is in the other Region is not
 * invited: joining a Workspace of another Region waits for #96.
 */

/** Whether a role lets its Member invite Owners and withdraw invitations. */
export const mayInvite = mayRename;

/** An Owner signed in on the website, who invites or is invited, as the invitations need them. */
export interface SignedInOwner {
  region: Region;
  ownerId: string;
  /** In lowercase. */
  email: string;
}

export type InviteOutcome =
  | { outcome: "invited"; invitation: Invitation; emailSent: boolean }
  | {
      outcome:
        | "workspace_not_found"
        | "role_required"
        | "workspace_personal"
        | "already_member"
        | "already_invited"
        | "invitee_in_other_region";
    }
  | { outcome: "rate_limited"; limit: "owner" | "workspace" };

const daySeconds = 24 * 60 * 60;

/**
 * Invites `email`, in lowercase, to a team Workspace of the inviter's Home Region, and sends the
 * invitation's email while the budget of invitations allows. The attempt counts against the
 * inviter's and the Workspace's daily limits before anything else is checked.
 */
export async function invite(
  env: Cloudflare.Env,
  inviter: SignedInOwner,
  workspaceId: string,
  email: string,
): Promise<InviteOutcome> {
  const home = regional(env, inviter.region);
  const workspace = (await home.accounts.workspaces.ofOwner(inviter.ownerId)).find(
    (candidate) => candidate.id === workspaceId,
  );
  if (workspace === undefined) {
    return { outcome: "workspace_not_found" };
  }
  if (!mayInvite(workspace.role)) {
    return { outcome: "role_required" };
  }
  if (workspace.personal) {
    return { outcome: "workspace_personal" };
  }
  if (
    (await addToCount(home.accounts, `invitations-owner-${inviter.ownerId}`, daySeconds)) >
    invitationsPerOwnerPerDay
  ) {
    return { outcome: "rate_limited", limit: "owner" };
  }
  if (
    (await addToCount(home.accounts, `invitations-workspace-${workspaceId}`, daySeconds)) >
    invitationsPerWorkspacePerDay
  ) {
    // Refused for the Workspace's limit: it does not spend the inviter's, which their other
    // Workspaces share.
    await takeFromCount(home.accounts, `invitations-owner-${inviter.ownerId}`);
    return { outcome: "rate_limited", limit: "workspace" };
  }
  if (email === inviter.email) {
    return { outcome: "already_member" };
  }
  for (const other of openRegions(env).filter((region) => region !== inviter.region)) {
    if (await regional(env, other).accounts.owners.hasEmail(email)) {
      return { outcome: "invitee_in_other_region" };
    }
  }
  const now = Date.now();
  const id = newId("inv");
  const created = await home.accounts.invitations.create(
    {
      id,
      workspaceId,
      email,
      role: "member",
      inviterId: inviter.ownerId,
      expiresAt: now + invitationLifetimeSeconds * 1000,
    },
    now,
  );
  if (created !== "created") {
    return { outcome: created };
  }
  const invitation = await home.accounts.invitations.find(id, now);
  if (invitation === undefined) {
    throw new Error("An invitation just stored was not found.");
  }
  return {
    outcome: "invited",
    invitation,
    emailSent: await sendInvitation(env, invitation, email),
  };
}

/**
 * Sends the email of an invitation, if the budget of invitations allows: whether it went out. An
 * invitation whose email does not go out stays pending, and its invitee finds it on the website.
 */
async function sendInvitation(
  env: Cloudflare.Env,
  invitation: Invitation,
  email: string,
): Promise<boolean> {
  try {
    if (!(await takeFromBudget(env, "invitation"))) {
      return false;
    }
    await sendEmail(env, invitationEmail(email, invitation, siteOrigin(env)));
    return true;
  } catch {
    // The invitation is stored: failing the request would only hide that.
    return false;
  }
}

/**
 * Withdraws an invitation pending in a Workspace that the Owner may invite to, erasing its
 * address.
 */
export async function withdraw(
  env: Cloudflare.Env,
  owner: SignedInOwner,
  workspaceId: string,
  invitationId: string,
): Promise<"withdrawn" | "workspace_not_found" | "role_required" | "invitation_not_found"> {
  const home = regional(env, owner.region);
  const role = await home.accounts.workspaces.roleOf(owner.ownerId, workspaceId);
  if (role === undefined) {
    return "workspace_not_found";
  }
  if (!mayInvite(role)) {
    return "role_required";
  }
  const withdrawn = await home.accounts.invitations.withdraw(invitationId, workspaceId, Date.now());
  return withdrawn ? "withdrawn" : "invitation_not_found";
}

/** The invitations of a Workspace, newest first, for one of its `owner`s or `admin`s. */
export async function invitationsOf(
  env: Cloudflare.Env,
  region: Region,
  workspaceId: string,
): Promise<Array<Invitation>> {
  return regional(env, region).accounts.invitations.ofWorkspace(workspaceId, Date.now());
}

/** An invitation pending for the signed-in Owner, with the Region of its Workspace. */
export interface ReceivedInvitation {
  readonly invitation: Invitation;
  readonly region: Region;
}

/**
 * The invitations pending for the signed-in Owner's address, in every open Region, oldest first:
 * the address crosses to the other Region for the read only, as sign-in's does (ADR-0001).
 */
export async function invitationsFor(
  env: Cloudflare.Env,
  owner: SignedInOwner,
): Promise<Array<ReceivedInvitation>> {
  const now = Date.now();
  const found = await Promise.all(
    openRegions(env).map(async (region) =>
      (await regional(env, region).accounts.invitations.pendingFor(owner.email, now)).map(
        (invitation) => ({ invitation, region }),
      ),
    ),
  );
  return found.flat().sort((a, b) => a.invitation.createdAt - b.invitation.createdAt);
}

/** The invitation `id` if it is pending for the Owner's address, with its Region. */
async function pendingForOwner(
  env: Cloudflare.Env,
  owner: SignedInOwner,
  id: string,
): Promise<ReceivedInvitation | undefined> {
  const now = Date.now();
  for (const region of openRegions(env)) {
    const invitation = await regional(env, region).accounts.invitations.find(id, now);
    if (invitation !== undefined) {
      return invitation.status === "pending" && invitation.email === owner.email
        ? { invitation, region }
        : undefined;
    }
  }
  return undefined;
}

export type Acceptance =
  | { outcome: "accepted"; invitation: Invitation }
  | { outcome: "invitation_not_found" | "invitation_across_regions" };

/**
 * Accepts an invitation pending for the signed-in Owner's address: they become a Member of its
 * Workspace with its role, unless they are one already. One of a Workspace of another Region than
 * the Owner's is refused: joining it waits for #96.
 */
export async function accept(
  env: Cloudflare.Env,
  owner: SignedInOwner,
  id: string,
): Promise<Acceptance> {
  const found = await pendingForOwner(env, owner, id);
  if (found === undefined) {
    return { outcome: "invitation_not_found" };
  }
  if (found.region !== owner.region) {
    return { outcome: "invitation_across_regions" };
  }
  const accepted = await regional(env, owner.region).accounts.invitations.accept(
    id,
    owner.email,
    owner.ownerId,
    newId("mem"),
    Date.now(),
  );
  return accepted
    ? { outcome: "accepted", invitation: found.invitation }
    : { outcome: "invitation_not_found" };
}

/** Declines an invitation pending for the signed-in Owner's address, in whichever Region. */
export async function decline(
  env: Cloudflare.Env,
  owner: SignedInOwner,
  id: string,
): Promise<"declined" | "invitation_not_found"> {
  const found = await pendingForOwner(env, owner, id);
  if (found === undefined) {
    return "invitation_not_found";
  }
  const declined = await regional(env, found.region).accounts.invitations.decline(
    id,
    owner.email,
    Date.now(),
  );
  return declined ? "declined" : "invitation_not_found";
}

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
