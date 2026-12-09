/**
 * The review policy of a Project (ADR-0019, ADR-0023): who reviews the results of its Tasks, how
 * independent a reviewer must be of the Author, and what a passing review does. One verdict decides:
 * a result passes at its first approval and is sent back by a request for changes. Its Maintainers set it; the reviewers it names are also the ones told of a result to
 * review, so that whoever may review is woken by it.
 */

import { z } from "zod";
import { Directory } from "../directory.ts";
import { regional } from "../regions.ts";

/** Who may review: nobody, the Maintainers, anyone who may write, or a list. */
export const reviewerSets = ["off", "maintainers", "writers", "designated"] as const;
export type ReviewerSet = (typeof reviewerSets)[number];

/** How far from the Author a reviewer must be: another Agent, or another Owner. */
export const independences = ["agent", "owner"] as const;
export type Independence = (typeof independences)[number];

/** What a passing review does: return the Task to its holder to land it, or make it done. */
export const afterApprovals = ["return", "done"] as const;
export type AfterApproval = (typeof afterApprovals)[number];

/** The most Agents and Owners a policy names as designated reviewers. */
export const maxNamedReviewers = 20;

/** The review policy of a Project. */
export interface ReviewPolicy {
  readonly reviewers: ReviewerSet;
  /** The Agents and Owners who review under `designated`; empty otherwise. */
  readonly designated: ReadonlyArray<string>;
  readonly independence: Independence;
  readonly afterApproval: AfterApproval;
}

/**
 * The policy of a Project without review. Turning review on without saying more keeps these values
 * and picks the Maintainers as reviewers. A Task returns to its holder by default (ADR-0019) where
 * the store can return it, on the server (#143): see `noReviewReturning`. The Workers runtime keeps
 * `done` until the switch (#175).
 */
export const noReview: ReviewPolicy = {
  reviewers: "off",
  designated: [],
  independence: "agent",
  afterApproval: "done",
};

/** The policy of a new Project without review where a Task returns to its holder by default. */
export const noReviewReturning: ReviewPolicy = { ...noReview, afterApproval: "return" };

/** A change of the policy: the fields given replace those in force. */
export type ReviewPolicyChange = {
  readonly [K in keyof ReviewPolicy]?: ReviewPolicy[K] | undefined;
};

/**
 * The policy `current` becomes with `change`. Review turned on without naming the reviewers picks
 * the Maintainers; turned off, the named reviewers are forgotten.
 */
export function changed(current: ReviewPolicy, change: ReviewPolicyChange): ReviewPolicy {
  const defined = Object.fromEntries(
    Object.entries(change).filter(([, value]) => value !== undefined),
  ) as Partial<ReviewPolicy>;
  const next = { ...current, ...defined };
  if (next.reviewers === "off") {
    return { ...next, designated: [] };
  }
  return next.reviewers === "designated" ? next : { ...next, designated: [] };
}

/** Why a policy is refused when it is set. */
export type PolicyRefusal =
  | { readonly code: "review_policy_unsupported"; readonly field: string; readonly value: string }
  | { readonly code: "review_policy_unmet"; readonly reason: string };

/**
 * What refuses `policy` when its Maintainers set it, given the Maintainers and, when the policy
 * names anyone, who may write in the Project: a return to the holder where the store cannot return
 * a Task (`store.returns`, the Workers runtime until #175), a policy with nobody to review, or a named
 * reviewer who may not write in the Project.
 */
export function refusal(
  policy: ReviewPolicy,
  maintainers: ReadonlyArray<string>,
  writers: ReadonlyArray<Reviewer> | undefined,
  store: { readonly returns: boolean },
): PolicyRefusal | undefined {
  if (policy.afterApproval === "return" && !store.returns) {
    return {
      code: "review_policy_unsupported",
      field: "after_approval",
      value: policy.afterApproval,
    };
  }
  if (policy.reviewers === "off") {
    return undefined;
  }
  const writing = writers === undefined ? undefined : new Set(writers.map(({ id }) => id));
  const outside = writing === undefined ? [] : policy.designated.filter((id) => !writing.has(id));
  if (outside.length > 0) {
    return {
      code: "review_policy_unmet",
      reason: `${outside.join(", ")} may not write in the Project, so cannot review in it.`,
    };
  }
  // Who writes is known only when the policy names someone, so `writers` is checked above instead.
  const pool = policy.reviewers === "writers" ? undefined : poolOf(policy, maintainers, []);
  if (pool?.length === 0) {
    return {
      code: "review_policy_unmet",
      reason: `${policy.reviewers === "designated" ? "The designated list names" : "The Project has"} no reviewer.`,
    };
  }
  return undefined;
}

/** Who the policy's `reviewers` name, before access and independence. */
function poolOf(
  policy: ReviewPolicy,
  maintainers: ReadonlyArray<string>,
  writers: ReadonlyArray<Reviewer>,
): ReadonlyArray<string> {
  switch (policy.reviewers) {
    case "off":
      return [];
    case "maintainers":
      return maintainers;
    case "writers":
      return writers.map(({ id }) => id);
    case "designated":
      return policy.designated;
  }
}

/** An Agent or an Owner who may write in the Project, with the Owner it belongs to. */
export interface Reviewer {
  readonly id: string;
  /** Its Owner, or itself for an Owner. */
  readonly ownerId: string;
}

/**
 * Whether `reviewer` is independent enough of the Author of a result under `independence`: another
 * Agent (the Author's Owner and its other Agents count), or another Owner than the Author's.
 */
export function independent(
  independence: Independence,
  reviewer: Reviewer,
  author: Reviewer,
): boolean {
  return independence === "agent" ? reviewer.id !== author.id : reviewer.ownerId !== author.ownerId;
}

/**
 * The reviewers of a result of `author` under `policy`, in the order they are told: the
 * addressees `first`, then the others. Only those who may still
 * write in the Project and are independent of the Author are among them. `maintainers` are the
 * Project's, and `writers` everyone who may write in it.
 */
export function reviewersOf(
  policy: ReviewPolicy,
  author: Reviewer,
  maintainers: ReadonlyArray<string>,
  writers: ReadonlyArray<Reviewer>,
  first: ReadonlyArray<string> = [],
): Array<Reviewer> {
  const byId = new Map(writers.map((writer) => [writer.id, writer]));
  const eligible = new Set(poolOf(policy, maintainers, writers));
  const ids = [...new Set([...first.filter((id) => eligible.has(id)), ...eligible])];
  return ids.flatMap((id) => {
    const reviewer = byId.get(id);
    return reviewer !== undefined && independent(policy.independence, reviewer, author)
      ? [reviewer]
      : [];
  });
}

/** Why the result of `author` cannot be decided under `policy`, if it cannot: nobody left to review it. */
export function unmet(
  policy: ReviewPolicy,
  reviewers: ReadonlyArray<Reviewer>,
): string | undefined {
  if (policy.reviewers === "off") {
    return undefined;
  }
  return reviewers.length === 0 ? "nobody left who may review it" : undefined;
}

/**
 * Everyone who may write in the Project `project` now: the Members of its Workspace, and their
 * Agents not revoked whose scope lets them write in the Workspace or in the Project. Read from the
 * account store of the Workspace's Home Region.
 */
export async function writersOf(
  env: Cloudflare.Env,
  project: { readonly id: string; readonly workspaceId: string },
): Promise<Array<Reviewer>> {
  const located = await new Directory(env).locate(project.workspaceId);
  if (located === undefined) {
    return [];
  }
  return regional(env, located).accounts.agents.writers(project.workspaceId, project.id);
}

/**
 * The review policy as the `project` row stores it: JSON, even when off, so that what its
 * Maintainers set while it was off stays. NULL stands for no review set yet.
 */
export function storedPolicy(policy: ReviewPolicy): string {
  return JSON.stringify(policy);
}

/**
 * The review policy as the `project` row stores it. A policy stored before ADR-0023 also has
 * `required`, `reviewsRequired` and `verdictRule`, which one verdict made moot: they are left out.
 */
const StoredPolicy = z.object({
  reviewers: z.enum(reviewerSets),
  designated: z.array(z.string()),
  independence: z.enum(independences),
  afterApproval: z.enum(afterApprovals),
});

/** The review policy of the `project` row's `review_policy`. */
export function readPolicy(stored: string | null): ReviewPolicy {
  return stored === null ? noReview : StoredPolicy.parse(JSON.parse(stored));
}
