import { z } from "zod";
import type { Api } from "../api.ts";

const Region = z.enum(["eu", "us"]);

const WorkspaceLimit = z.object({
  value: z.number().nullable(),
  default: z.number(),
  floor: z.number(),
  ceiling: z.number(),
});

export type WorkspaceLimits = z.infer<typeof ListedWorkspace>["limits"];

/**
 * An invitation to a Workspace, as its `owner`s and `admin`s see it (#94): its address only while
 * it is pending, since the API erases it once the invitation is settled.
 */
export const SentInvitation = z.object({
  id: z.string(),
  email: z.string().nullable(),
  role: z.string(),
  status: z.enum(["pending", "accepted", "declined", "withdrawn", "expired"]),
  inviter_id: z.string(),
  inviter_name: z.string(),
  member_id: z.string().nullable(),
  created_at: z.string(),
  expires_at: z.string(),
  settled_at: z.string().nullable(),
});

export type SentInvitation = z.infer<typeof SentInvitation>;

/** A Workspace as its Members see it, from the API's `GET /auth/workspaces`. */
export const ListedWorkspace = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  personal: z.boolean(),
  created_at: z.string(),
  role: z.string(),
  members: z.array(
    z.object({ owner_id: z.string(), name: z.string(), role: z.string(), joined_at: z.string() }),
  ),
  projects: z.array(
    z.object({ id: z.string(), slug: z.string(), name: z.string(), region: Region }),
  ),
  /** Its invitations, newest first, for an `owner` or an `admin`; none for a `member`. */
  invitations: z.array(SentInvitation),
  /** The limits its Projects start from: the value it set, or `null` for the platform default. */
  limits: z.object({
    writes_per_agent: WorkspaceLimit,
    writes_per_owner: WorkspaceLimit,
    lease_timeout_minutes: WorkspaceLimit,
  }),
});

export type ListedWorkspace = z.infer<typeof ListedWorkspace>;

/** The signed-in Owner's Workspaces, and how many they created of the most they may. */
export const WorkspacesPage = z.object({
  workspaces: z.array(ListedWorkspace),
  created: z.number(),
  limit: z.number(),
});

export type WorkspacesPage = z.infer<typeof WorkspacesPage>;

/**
 * Whether a role lets its Member rename the Workspace, change its slug, tune its brakes, invite
 * Owners and withdraw invitations.
 */
export function mayRename(role: string): boolean {
  return role === "owner" || role === "admin";
}

/** Whether the Owner may invite to a Workspace: a team one, of which they are an owner or admin. */
export function mayInvite(workspace: { role: string; personal: boolean }): boolean {
  return mayRename(workspace.role) && !workspace.personal;
}

/**
 * The Members of a team Workspace whom the Owner `ownerId` may remove (#95): none for a `member`
 * nor in a personal Workspace, never themselves (they leave instead), and no `owner` for an
 * `admin`.
 */
export function removableMembers(
  workspace: Pick<ListedWorkspace, "role" | "personal" | "members">,
  ownerId: string,
): Array<{ ownerId: string; name: string }> {
  if (workspace.personal || !mayRename(workspace.role)) {
    return [];
  }
  return workspace.members
    .filter((member) => member.owner_id !== ownerId)
    .filter((member) => member.role !== "owner" || workspace.role === "owner")
    .map((member) => ({ ownerId: member.owner_id, name: member.name }));
}

/** An invitation pending for the signed-in Owner, from the API's `GET /auth/invitations`. */
export const ReceivedInvitation = z.object({
  id: z.string(),
  workspace: z.object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    region: Region,
  }),
  role: z.string(),
  inviter_name: z.string(),
  created_at: z.string(),
  expires_at: z.string(),
  /** Whether the Workspace is in the Owner's Home Region: joining another waits for #96. */
  joinable: z.boolean(),
});

export type ReceivedInvitation = z.infer<typeof ReceivedInvitation>;

/** The invitations pending for the signed-in Owner, asked of the API with the Owner's cookies. */
export async function readInvitations(
  api: Api,
  request: Request,
): Promise<Array<ReceivedInvitation>> {
  const response = await api.fetch(
    new Request(new URL("/auth/invitations", request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (!response.ok) {
    throw new Error(`The API answered ${response.status} to GET /auth/invitations.`);
  }
  return z.object({ invitations: z.array(ReceivedInvitation) }).parse(await response.json())
    .invitations;
}

/** The signed-in Owner's Workspaces, asked of the API with the Owner's cookies. */
export async function readWorkspaces(api: Api, request: Request): Promise<WorkspacesPage> {
  const response = await api.fetch(
    new Request(new URL("/auth/workspaces", request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (!response.ok) {
    throw new Error(`The API answered ${response.status} to GET /auth/workspaces.`);
  }
  return WorkspacesPage.parse(await response.json());
}
