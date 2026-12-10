import { tunable } from "../limits.ts";
import type { LimitSettings, TunableLimit } from "../limits.ts";
import type { WorkspaceLimits } from "../project/store.ts";
import { regional } from "../regions.ts";
import type { Region, RegionalStorage } from "../regions.ts";
import { mayTune, roleIn } from "./workspaces.ts";
import type { Env } from "../env.ts";

/**
 * Workspace brakes (issue #105): the limits a Workspace's Projects start from. An `owner` or an
 * `admin` of the Workspace sets them, each between the floor and the platform ceiling of the same
 * limit of a Project, or returns one to the platform default. They are defaults, not caps: a
 * Project's Maintainers may still set their own.
 *
 * They are stored in the account store of the Workspace's Home Region. A Project reads them from
 * the Workspace's row, so the change that saves them reaches every Project (ADR-0022).
 */

const tunables = [
  "writesPerAgent",
  "writesPerOwner",
  "leaseTimeoutMinutes",
] as const satisfies ReadonlyArray<TunableLimit>;

/** The limits the Workspace `workspaceId` set for its Projects, or none if it does not exist. */
export async function workspaceLimits(
  home: RegionalStorage,
  workspaceId: string,
): Promise<WorkspaceLimits | undefined> {
  return home.accounts.workspaces.limits(workspaceId);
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
  | { readonly outcome: "workspace_not_found" | "role_required" };

/**
 * Sets the limits of the Workspace `workspaceId` that `changes` names, for `ownerId`, one of its
 * `owner`s or `admin`s. The update re-checks the role in the same statement, and raises the
 * version.
 */
export async function tuneWorkspace(
  env: Env,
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
  if (!mayTune(role)) {
    return { outcome: "role_required" };
  }
  const set = tunables.flatMap((name) => {
    const value = changes[name];
    return value === undefined ? [] : [[name, value] as const];
  });
  const limits = await home.accounts.workspaces.tune(workspaceId, ownerId, set);
  if (limits === undefined) {
    return { outcome: "role_required" };
  }
  // The Projects read the Workspace's row: the change reached them as it was saved.
  return { outcome: "tuned", limits };
}

/**
 * A Workspace's limits as its page shows them: the value set, if any, and its bounds.
 */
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
