import { isIdentifier } from "./projects.ts";
import type { BriefEntry, Proposal } from "./projects.ts";

/**
 * What the signed-in Owner does to the Brief from its page, through the same `/v1` operations as
 * a Maintainer Agent's: `brief_pin`, `brief_replace`, `brief_unpin` and `proposal_dismiss`. Only the Project's
 * Maintainers may; the page offers the forms to them alone, and the API refuses anyone else with
 * `not_maintainer`. Only identifiers go into a path, so that no value of a form leads elsewhere.
 */

/** The most entries a Brief holds: past it, a pin is refused with `brief_full` (docs/spec.md). */
export const maxBriefEntries = 50;

/** The most characters of a proposal the page shows, as an entry of the Brief does. */
export const shownCharacters = 1000;

/** The intents of the forms of the Brief's page that change the Brief. */
const briefIntents = ["pin", "replace", "unpin", "dismiss"] as const;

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
    case "dismiss":
      return { method: "POST", path: `/v1/projects/${projectId}/proposals/${message}/dismiss` };
    default:
      throw new Error("This form changes no Brief: ask `keepsBrief` first.");
  }
}

/** A Message an entry may be replaced with, as the replace form offers it. */
export interface Replacement {
  readonly id: string;
  /** Whether it is the Message that corrects the entry's own. */
  readonly correction: boolean;
  /** What the option says: its type and the start of its body. */
  readonly label: string;
}

/** How many characters of a proposal an option of the replace form shows. */
const labelCharacters = 80;

function labelOf(proposal: Proposal): string {
  if (proposal.body === undefined) {
    return proposal.type;
  }
  const characters = Array.from(proposal.body);
  const start = characters.slice(0, labelCharacters).join("");
  return `${proposal.type}: ${start}${characters.length > labelCharacters ? "…" : ""}`;
}

/**
 * The Messages an entry may be replaced with: the one that corrects its own first, when its Author
 * wrote one, even when it is not among the proposals shown; then the proposals shown, in their
 * order.
 */
export function replacements(
  entry: BriefEntry,
  proposals: ReadonlyArray<Proposal>,
): ReadonlyArray<Replacement> {
  const others = proposals.flatMap((proposal) =>
    proposal.id === entry.superseded_by
      ? []
      : [{ id: proposal.id, correction: false, label: labelOf(proposal) }],
  );
  if (entry.superseded_by === undefined) {
    return others;
  }
  const shown = proposals.find((proposal) => proposal.id === entry.superseded_by);
  const correction = {
    id: entry.superseded_by,
    correction: true,
    label: shown === undefined ? entry.superseded_by : labelOf(shown),
  };
  return [correction, ...others];
}

/** The first characters of a body, and whether it was cut, by characters and never inside one. */
export function excerpt(body: string): { text: string; cut: boolean } {
  const characters = Array.from(body);
  return characters.length > shownCharacters
    ? { text: characters.slice(0, shownCharacters).join(""), cut: true }
    : { text: body, cut: false };
}
