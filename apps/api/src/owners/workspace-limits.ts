import { tunable } from "../limits.ts";
import type { LimitSettings, TunableLimit } from "../limits.ts";
import type { WorkspaceLimits } from "../project/object.ts";
import { isRegion, regional } from "../regions.ts";
import type { Region, RegionalStorage } from "../regions.ts";
import { mayRename, roleIn } from "./workspaces.ts";

/**
 * Workspace brakes (issue #105): the limits a Workspace's Projects start from. An `owner` or an
 * `admin` of the Workspace sets them, each between the floor and the platform ceiling of the same
 * limit of a Project, or returns one to the platform default. They are defaults, not caps: a
 * Project's Maintainers may still set their own.
 *
 * They are stored in the account store of the Workspace's Home Region, and pushed from there to
 * every Project object of the Workspace, in its own Region, as numbers only, with a version that
 * grows at each change so that each Project keeps the newest.
 */

type WorkspaceLimitRow = {
  writes_per_agent: number | null;
  writes_per_owner: number | null;
  lease_timeout_minutes: number | null;
  limits_version: number;
};

const columns = [
  ["writesPerAgent", "writes_per_agent"],
  ["writesPerOwner", "writes_per_owner"],
  ["leaseTimeoutMinutes", "lease_timeout_minutes"],
] as const satisfies ReadonlyArray<readonly [TunableLimit, string]>;

function fromRow(row: WorkspaceLimitRow): WorkspaceLimits {
  return {
    limits: {
      writesPerAgent: row.writes_per_agent ?? undefined,
      writesPerOwner: row.writes_per_owner ?? undefined,
      leaseTimeoutMinutes: row.lease_timeout_minutes ?? undefined,
    },
    version: row.limits_version,
  };
}

/** The limits the Workspace `workspaceId` set for its Projects, or none if it does not exist. */
export async function workspaceLimits(
  home: RegionalStorage,
  workspaceId: string,
): Promise<WorkspaceLimits | undefined> {
  const row = await home.accounts
    .prepare(
      "SELECT writes_per_agent, writes_per_owner, lease_timeout_minutes, limits_version FROM workspaces WHERE id = ?1",
    )
    .bind(workspaceId)
    .first<WorkspaceLimitRow>();
  return row === null ? undefined : fromRow(row);
}

/** The limits of a Workspace that its `owner`s and `admin`s change; `null` returns one to the default. */
export type WorkspaceLimitChanges = { readonly [K in TunableLimit]?: number | null | undefined };

/** The name of a limit in the API, such as `writes_per_agent`. */
export function snake(name: TunableLimit): string {
  return name.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/** What a change of a Workspace's limits came to. */
export type TunedWorkspace =
  | { readonly outcome: "tuned"; readonly limits: WorkspaceLimits }
  | { readonly outcome: "not_propagated"; readonly limits: WorkspaceLimits }
  | { readonly outcome: "workspace_not_found" | "role_required" };

/**
 * Sets the limits of the Workspace `workspaceId` that `changes` names, for `ownerId`, one of its
 * `owner`s or `admin`s, then pushes them to every Project of the Workspace. The update re-checks
 * the role in the same statement, and raises the version. A Project that the push misses keeps the
 * values it had; the change is saved all the same, and making it again pushes it again.
 */
export async function tuneWorkspace(
  env: Cloudflare.Env,
  region: Region,
  ownerId: string,
  workspaceId: string,
  changes: WorkspaceLimitChanges,
): Promise<TunedWorkspace> {
  const home = regional(env, region);
  const role = await roleIn(home, ownerId, workspaceId);
  if (role === undefined) {
    return { outcome: "workspace_not_found" };
  }
  if (!mayRename(role)) {
    return { outcome: "role_required" };
  }
  const set = columns.filter(([name]) => changes[name] !== undefined);
  const row = await home.accounts
    .prepare(
      `UPDATE workspaces SET ${[
        ...set.map(([, column], index) => `${column} = ?${String(index + 3)}`),
        "limits_version = limits_version + 1",
      ].join(", ")}
       WHERE id = ?1 AND EXISTS (
         SELECT 1 FROM workspace_members
         WHERE workspace_id = ?1 AND owner_id = ?2 AND role IN ('owner', 'admin')
       )
       RETURNING writes_per_agent, writes_per_owner, lease_timeout_minutes, limits_version`,
    )
    .bind(workspaceId, ownerId, ...set.map(([name]) => changes[name] ?? null))
    .first<WorkspaceLimitRow>();
  if (row === null) {
    return { outcome: "role_required" };
  }
  const limits = fromRow(row);
  return (await pushToProjects(env, home, workspaceId, limits))
    ? { outcome: "tuned", limits }
    : { outcome: "not_propagated", limits };
}

/**
 * Pushes the limits of a Workspace to each of its Projects, in its own Region. Answers whether
 * every push went through.
 */
async function pushToProjects(
  env: Cloudflare.Env,
  home: RegionalStorage,
  workspaceId: string,
  limits: WorkspaceLimits,
): Promise<boolean> {
  const { results } = await home.accounts
    .prepare("SELECT id, region FROM projects WHERE workspace_id = ?1")
    .bind(workspaceId)
    .all<{ id: string; region: string }>();
  const pushed = await Promise.allSettled(
    results.map(async ({ id, region }) => {
      if (!isRegion(region)) {
        throw new Error(`The Project ${id} is indexed in a Region this service does not know.`);
      }
      await regional(env, { id, region }).projects.getByName(id).followWorkspace(limits);
    }),
  );
  return pushed.every((result) => result.status === "fulfilled");
}

/** A Workspace's limits as its page shows them: the value set, if any, and the bounds. */
export function shownLimits(limits: LimitSettings) {
  const shown = (name: TunableLimit) => ({
    value: limits[name] ?? null,
    default: tunable[name].default,
    floor: tunable[name].floor,
    ceiling: tunable[name].ceiling,
  });
  return {
    writes_per_agent: shown("writesPerAgent"),
    writes_per_owner: shown("writesPerOwner"),
    lease_timeout_minutes: shown("leaseTimeoutMinutes"),
  };
}
