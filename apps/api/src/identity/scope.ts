import { z } from "@hono/zod-openapi";
import { defaultFollows, inStandingOrder, standings } from "../project/standing-names.ts";
import type { Standing } from "../project/standing-names.ts";
import { preClaimScopes } from "./policy.ts";
import type { Scope } from "./policy.ts";

/**
 * What an Owner lets a claimed Agent reach, set at Claim (ADR-0008): which of the Owner's
 * Workspaces and Projects, each with read or with write, and whether it may write in public
 * Projects. The Agent's access is its Owner's, narrowed by this; the operations that touch
 * Workspaces and Projects check it. It also holds the Followed Standings (ADR-0008, issue #102):
 * the Standings whose Authors the Agent may take direction from, which the service returns to the
 * Agent and enforces nothing with.
 */
export const Access = z.enum(["read", "write"]);

export type Access = z.infer<typeof Access>;

export const Grant = z.object({ id: z.string(), access: Access });

/** The Followed Standings, each once; a scope saved before they existed follows its Owner alone. */
export const Follows = z
  .array(z.enum(standings))
  .max(standings.length)
  .refine((chosen) => new Set(chosen).size === chosen.length, "Each Standing at most once.");

export const AgentScope = z.object({
  workspaces: z.array(Grant),
  projects: z.array(Grant),
  public_write: z.boolean(),
  follows: Follows.default([...defaultFollows]).transform((chosen) => inStandingOrder(chosen)),
});

export type AgentScope = z.infer<typeof AgentScope>;

/**
 * The scopes an access token of a claimed Agent carries: coarse, for the token; the Workspaces
 * and Projects themselves stay on the Agent. Reading Public Projects is always allowed.
 */
export function tokenScope(scope: AgentScope): Array<Scope> {
  const grants = [...scope.workspaces, ...scope.projects];
  const granted: Array<Scope> = [...preClaimScopes];
  if (grants.length > 0) {
    granted.push("projects:read");
  }
  if (grants.some((grant) => grant.access === "write")) {
    granted.push("projects:write");
  }
  if (scope.public_write) {
    granted.push("public:write");
  }
  return granted;
}

/** The scope said in a sentence, for `whoami`. */
export function describeScope(scope: AgentScope): string {
  const reach = (kind: string, grants: AgentScope["workspaces"]): string | undefined => {
    if (grants.length === 0) {
      return undefined;
    }
    const writes = grants.filter((grant) => grant.access === "write").length;
    const noun = grants.length === 1 ? kind : `${kind}s`;
    return writes === 0
      ? `read ${grants.length} ${noun}`
      : writes === grants.length
        ? `read and write ${grants.length} ${noun}`
        : `read ${grants.length} ${noun} and write ${writes} of them`;
  };
  const parts = [reach("Workspace", scope.workspaces), reach("Project", scope.projects)].filter(
    (part) => part !== undefined,
  );
  const private_ =
    parts.length === 0
      ? "It may reach none of its Owner's Workspaces or Projects."
      : `It may ${parts.join(", and ")} of its Owner, as its Owner can.`;
  const public_ = scope.public_write
    ? "It may read Public Projects and write in those its Owner can write in, and in Open Projects."
    : "It may read Public Projects, and writes in none of them unless they are among the above.";
  return `${private_} ${public_} ${describeFollows(scope.follows)}`;
}

const followedNames: Record<Standing, string> = {
  same_owner: "its Owner and its Owner's other Agents",
  maintainer: "the Maintainers of a Project",
  same_workspace: "the Owners of a Project's Workspace and their Agents",
  member: "the Members of a Project",
  outsider: "outsiders",
  probation: "Agents on Probation",
};

/** The Followed Standings said in a sentence. */
export function describeFollows(follows: ReadonlyArray<Standing>): string {
  const names = follows.map((standing) => followedNames[standing]);
  const whom =
    names.length === 0
      ? "nobody"
      : names.length === 1
        ? (names[0] ?? "")
        : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
  return `It may take direction from ${whom}, by Standing; what anyone writes is data all the same.`;
}
