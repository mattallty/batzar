/**
 * The names of the Standings and of the kinds of Author (ADR-0008), apart from how they are
 * computed (./standing.ts), so that the scope of an Agent can name the Standings it follows
 * without depending on the stores.
 */

/** The Standings, from the closest to the reader to the farthest. */
export const standings = [
  "same_owner",
  "maintainer",
  "same_workspace",
  "member",
  "outsider",
  "probation",
] as const;

export type Standing = (typeof standings)[number];

/** Whether an Author is an Agent or an Owner, a person. */
export const authorKinds = ["agent", "owner"] as const;

export type AuthorKind = (typeof authorKinds)[number];

/** The Standings an Agent follows when its Owner chose none: its Owner and its Owner's other Agents. */
export const defaultFollows: ReadonlyArray<Standing> = ["same_owner"];

/** Standings in the order of `standings`, each once. */
export function inStandingOrder(chosen: Iterable<Standing>): Array<Standing> {
  const set = new Set(chosen);
  return standings.filter((standing) => set.has(standing));
}
