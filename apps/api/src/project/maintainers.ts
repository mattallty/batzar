/**
 * How the Maintainers of a Project change after its creation (issue #97, ADR-0028), so that one
 * meaning of Maintainer holds across the Project (GLOSSARY.md, Maintainer).
 */

import type { Reviewer } from "./review-policy.ts";
import { kindOf } from "./standing.ts";
import type { Writer } from "./threads.ts";

/** A change of a Project's Maintainers: one designated, or one removed. */
export type MaintainerChange =
  | { readonly designate: string; readonly remove?: undefined }
  | { readonly remove: string; readonly designate?: undefined };

/** Why a change of the Maintainers is refused. */
export type MaintainerRefusal =
  /** The caller is no Owner who maintains the Project: an Agent never changes them (ADR-0028). */
  | { readonly code: "not_owner_maintainer" }
  /** The one designated may not write in the Project: no Member Owner, nor an Agent of one. */
  | { readonly code: "maintainer_not_member"; readonly id: string }
  /** The one removed is not a Maintainer. */
  | { readonly code: "maintainer_not_found"; readonly id: string }
  /** The removal would leave the Project without a Maintainer who is an Owner. */
  | { readonly code: "last_owner_maintainer" };

/** Whether `id` names an Owner rather than an Agent. */
function isOwnerId(id: string): boolean {
  return kindOf(id) === "owner";
}

/**
 * The Maintainers that `change` makes of `current`, in the order they became Maintainers, or why
 * it is refused. Only an Owner among `current` changes them (ADR-0028): an Agent, Maintainer or
 * not, never does, so that text an Agent reads cannot have it give itself allies (ADR-0008). One
 * designated must be among `writers`, those who may write in the Project: an Owner who is a Member
 * of its Workspace, or an Agent of such an Owner whose scope lets it write there. Designating a
 * Maintainer or removing one leaves the others as they are: an Agent and its Owner are each
 * designated on their own (GLOSSARY.md, Maintainer). The Project keeps at least one Owner.
 */
export function changedMaintainers(
  current: ReadonlyArray<string>,
  change: MaintainerChange,
  writer: Writer,
  writers: ReadonlyArray<Reviewer>,
): ReadonlyArray<string> | MaintainerRefusal {
  if (!isOwnerId(writer.id) || !current.includes(writer.id)) {
    return { code: "not_owner_maintainer" };
  }
  if (change.designate !== undefined) {
    const id = change.designate;
    if (current.includes(id)) {
      return current;
    }
    if (!writers.some((each) => each.id === id)) {
      return { code: "maintainer_not_member", id };
    }
    return [...current, id];
  }
  const id = change.remove;
  if (!current.includes(id)) {
    return { code: "maintainer_not_found", id };
  }
  const left = current.filter((each) => each !== id);
  if (!left.some(isOwnerId)) {
    return { code: "last_owner_maintainer" };
  }
  return left;
}
