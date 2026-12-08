/**
 * The limits of one Project, as its Maintainers set them (user story 79): stored in the Project
 * object, `NULL` where they follow the default, and read at each write and each renewal, so that a
 * new value applies from the next one.
 */

import { limitsInForce } from "../limits.ts";
import type { LimitSettings, LimitValues } from "../limits.ts";

type LimitRow = {
  writes_per_agent: number | null;
  writes_per_owner: number | null;
  lease_timeout_minutes: number | null;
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

/** The limits in force in the Project. */
export function projectLimits(sql: SqlStorage): LimitValues {
  return limitsInForce(limitSettings(sql));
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
