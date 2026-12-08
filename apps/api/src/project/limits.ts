/**
 * The limits of one Project: those its Maintainers set (user story 79), and those its Workspace set
 * for its Projects (issue #105), pushed here from the account store. Both are stored in the Project
 * object, `NULL` where they follow the default, and read at each write and each renewal, so that a
 * new value applies from the next one.
 */

import { limitsInForce, workspaceDefaults } from "../limits.ts";
import type { LimitSettings, LimitValues } from "../limits.ts";

type LimitRow = {
  writes_per_agent: number | null;
  writes_per_owner: number | null;
  lease_timeout_minutes: number | null;
};

type WorkspaceLimitRow = {
  workspace_writes_per_agent: number | null;
  workspace_writes_per_owner: number | null;
  workspace_lease_timeout_minutes: number | null;
};

/** The limits the Maintainers of the Project set, `undefined` where they follow the default. */
export function limitSettings(sql: SqlStorage): LimitSettings {
  const [row] = sql
    .exec<LimitRow>("SELECT writes_per_agent, writes_per_owner, lease_timeout_minutes FROM project")
    .toArray();
  return {
    writesPerAgent: row?.writes_per_agent ?? undefined,
    writesPerOwner: row?.writes_per_owner ?? undefined,
    leaseTimeoutMinutes: row?.lease_timeout_minutes ?? undefined,
  };
}

/** The limits the Project's Workspace set, as last pushed here, `undefined` where it set none. */
export function workspaceLimitSettings(sql: SqlStorage): LimitSettings {
  const [row] = sql
    .exec<WorkspaceLimitRow>(
      "SELECT workspace_writes_per_agent, workspace_writes_per_owner, workspace_lease_timeout_minutes FROM project",
    )
    .toArray();
  return {
    writesPerAgent: row?.workspace_writes_per_agent ?? undefined,
    writesPerOwner: row?.workspace_writes_per_owner ?? undefined,
    leaseTimeoutMinutes: row?.workspace_lease_timeout_minutes ?? undefined,
  };
}

/** The limits in force in the Project: its own, then its Workspace's, then the platform's. */
export function projectLimits(sql: SqlStorage): LimitValues {
  return limitsInForce(limitSettings(sql), workspaceDefaults(workspaceLimitSettings(sql)));
}

/**
 * Sets the limits that `changes` names: a number sets one, `null` returns it to the default, and
 * a limit left out stays as it is. The values are within their bounds already.
 */
export function setLimits(
  sql: SqlStorage,
  changes: { readonly [K in keyof LimitSettings]?: number | null | undefined },
): void {
  const columns = [
    ["writesPerAgent", "writes_per_agent"],
    ["writesPerOwner", "writes_per_owner"],
    ["leaseTimeoutMinutes", "lease_timeout_minutes"],
  ] as const;
  for (const [name, column] of columns) {
    const value = changes[name];
    if (value !== undefined) {
      sql.exec(`UPDATE project SET ${column} = ?`, value);
    }
  }
}

/**
 * Records the limits of the Project's Workspace, all three at once, if `version` is newer than the
 * one held: of two pushes that cross, the newest stays. Answers whether they were recorded.
 */
export function recordWorkspaceLimits(
  sql: SqlStorage,
  limits: LimitSettings,
  version: number,
): boolean {
  const cursor = sql.exec(
    `UPDATE project SET workspace_writes_per_agent = ?, workspace_writes_per_owner = ?,
       workspace_lease_timeout_minutes = ?, workspace_limits_version = ?
     WHERE workspace_limits_version < ?`,
    limits.writesPerAgent ?? null,
    limits.writesPerOwner ?? null,
    limits.leaseTimeoutMinutes ?? null,
    version,
    version,
  );
  return cursor.rowsWritten > 0;
}
