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

/** Whether a role lets its Member rename the Workspace, change its slug and tune its brakes. */
export function mayRename(role: string): boolean {
  return role === "owner" || role === "admin";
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
