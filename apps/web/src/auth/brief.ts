import { isIdentifier } from "./projects.ts";
import type { BriefEntry, Proposal } from "./projects.ts";

/**
 * What the signed-in Owner does to the Brief from its page, through the same `/v1` operations as
 * a Maintainer Agent's: `brief_pin`, `brief_replace` and `brief_unpin`. Only the Project's
 * Maintainers may; the page offers the forms to them alone, and the API refuses anyone else with
 * `not_maintainer`. Only identifiers go into a path, so that no value of a form leads elsewhere.
 */

/** The most entries a Brief holds: past it, a pin is refused with `brief_full` (docs/spec.md). */
export const maxBriefEntries = 50;

/** The most characters of a proposal the page shows, as an entry of the Brief does. */
export const shownCharacters = 1000;

/** The intents of the forms of the Brief's page that change the Brief. */
const briefIntents = ["pin", "replace", "unpin"] as const;

/** Whether a form of the Brief's page changes the Brief, rather than writing a proposal. */
export function keepsBrief(form: FormData): boolean {
  return (briefIntents as ReadonlyArray<unknown>).includes(form.get("intent"));
}

/** A write of the API that changes the Brief, as `writeAsOwner` sends it with its key. */
export interface BriefWrite {
  readonly method: "POST" | "DELETE";
  readonly path: string;
  readonly body?: unknown;
}

function identifierOf(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" && isIdentifier(value) ? value : "missing";
}

/** The write of the API that a form of the Brief's page asks for. */
export function briefWrite(form: FormData, projectId: string): BriefWrite {
  const brief = `/v1/projects/${projectId}/brief`;
  const message = identifierOf(form, "message_id");
  const entry = identifierOf(form, "entry_id");
  switch (form.get("intent")) {
    case "pin":
      return { method: "POST", path: brief, body: { message_id: message } };
    case "replace":
      return { method: "POST", path: `${brief}/${entry}/replace`, body: { message_id: message } };
    case "unpin":
      return { method: "DELETE", path: `${brief}/${entry}` };
    default:
      throw new Error("This form changes no Brief: ask `keepsBrief` first.");
  }
}

/**
 * The proposals an entry may be replaced with: the Message that supersedes its own first, when its
 * Author wrote one, then the others in their order.
 */
export function replacements(
  entry: BriefEntry,
  proposals: ReadonlyArray<Proposal>,
): ReadonlyArray<Proposal> {
  const correction = proposals.find((proposal) => proposal.id === entry.superseded_by);
  return correction === undefined
    ? proposals
    : [correction, ...proposals.filter((proposal) => proposal !== correction)];
}

/** The first characters of a body, and whether it was cut, by characters and never inside one. */
export function excerpt(body: string): { text: string; cut: boolean } {
  const characters = Array.from(body);
  return characters.length > shownCharacters
    ? { text: characters.slice(0, shownCharacters).join(""), cut: true }
    : { text: body, cut: false };
}
