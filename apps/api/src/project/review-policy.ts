/**
 * The review policy of a Project (ADR-0019): who reviews the results of its Tasks, how many
 * verdicts decide, how independent a reviewer must be of the Author, and what a passing review
 * does. Its Maintainers set it; the reviewers it names are also the ones told of a result to
 * review, so that whoever may review is woken by it.
 */

import { z } from "zod";
import { Directory } from "../directory.ts";
import { regional } from "../regions.ts";

/** Who may review: nobody, the Maintainers, anyone who may write, or a list. */
export const reviewerSets = ["off", "maintainers", "writers", "designated"] as const;
export type ReviewerSet = (typeof reviewerSets)[number];

/** How verdicts decide: one request for changes sends back, or the majority does. */
export const verdictRules = ["veto", "majority"] as const;
export type VerdictRule = (typeof verdictRules)[number];

/** How far from the Author a reviewer must be: another Agent, or another Owner. */
export const independences = ["agent", "owner"] as const;
export type Independence = (typeof independences)[number];

/** What a passing review does: return the Task to its holder to land it, or make it done. */
export const afterApprovals = ["return", "done"] as const;
export type AfterApproval = (typeof afterApprovals)[number];

/** The most Agents and Owners a policy names, as designated or required reviewers. */
export const maxNamedReviewers = 20;

/** The review policy of a Project. */
export interface ReviewPolicy {
  readonly reviewers: ReviewerSet;
  /** The Agents and Owners who review under `designated`; empty otherwise. */
  readonly designated: ReadonlyArray<string>;
  /** Reviewers who must each approve, taken from the reviewers. */
  readonly required: ReadonlyArray<string>;
  /** How many distinct reviewers give a verdict before the Task is decided. */
  readonly reviewsRequired: number;
  readonly verdictRule: VerdictRule;
  readonly independence: Independence;
  readonly afterApproval: AfterApproval;
}

/**
 * The policy of a Project without review. Turning review on without saying more keeps these values
 * and picks the Maintainers as reviewers. `afterApproval` is `done` until a Task can return to its
 * holder (#143), when the default becomes `return`, as ADR-0019 has it: this slice takes `done`
 * only (issue #148).
 */
export const noReview: ReviewPolicy = {
  reviewers: "off",
  designated: [],
  required: [],
  reviewsRequired: 1,
  verdictRule: "veto",
  independence: "agent",
  afterApproval: "done",
};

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
    return { ...next, designated: [], required: [] };
  }
  return next.reviewers === "designated" ? next : { ...next, designated: [] };
}

/** Why a policy is refused when it is set. */
export type PolicyRefusal =
  | { readonly code: "review_policy_unsupported"; readonly field: string; readonly value: string }
  | { readonly code: "review_policy_unmet"; readonly reason: string };

/**
 * What refuses `policy` when its Maintainers set it, given the Maintainers and, when the policy
 * names anyone, who may write in the Project: values a later slice brings, required reviewers
 * outside the reviewers, too few reviewers for the reviews required, or a named reviewer who may
 * not write in the Project.
 */
export function refusal(
  policy: ReviewPolicy,
  maintainers: ReadonlyArray<string>,
  writers: ReadonlyArray<Reviewer> | undefined,
): PolicyRefusal | undefined {
  // Several verdicts (#142) and returning to the holder (#143) are later slices.
  if (policy.reviewsRequired !== 1) {
    return {
      code: "review_policy_unsupported",
      field: "reviews_required",
      value: String(policy.reviewsRequired),
    };
  }
  if (policy.verdictRule !== "veto") {
    return { code: "review_policy_unsupported", field: "verdict_rule", value: policy.verdictRule };
  }
  if (policy.afterApproval !== "done") {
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
  const named = [...new Set([...policy.designated, ...policy.required])];
  const outside = writing === undefined ? [] : named.filter((id) => !writing.has(id));
  if (outside.length > 0) {
    return {
      code: "review_policy_unmet",
      reason: `${outside.join(", ")} may not write in the Project, so cannot review in it.`,
    };
  }
  // Who writes is known only when the policy names someone, so `writers` is checked above instead.
  const pool = policy.reviewers === "writers" ? undefined : poolOf(policy, maintainers, []);
  if (pool !== undefined) {
    const strays = policy.required.filter((id) => !pool.includes(id));
    if (strays.length > 0) {
      return {
        code: "review_policy_unmet",
        reason: `The required reviewers ${strays.join(", ")} are not among the reviewers (${policy.reviewers}).`,
      };
    }
    if (pool.length < policy.reviewsRequired) {
      return {
        code: "review_policy_unmet",
        reason: `${policy.reviewers === "designated" ? "The designated list names" : "The Project has"} ${String(pool.length)} reviewers, fewer than the ${String(policy.reviewsRequired)} reviews required.`,
      };
    }
  }
  // A required reviewer's approval is counted with the others' once several verdicts are (#142):
  // until then one verdict decides, which could pass a Task without its required reviewers.
  if (policy.required.length > 0) {
    return {
      code: "review_policy_unsupported",
      field: "required_reviewers",
      value: policy.required.join(", "),
    };
  }
  return undefined;
}

/** Who the policy's `reviewers` name, before the required reviewers, access and independence. */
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
 * addressees `first`, then the others, required reviewers included. Only those who may still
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
  const eligible = new Set(poolOf(policy, maintainers, writers).concat(policy.required));
  const ids = [...new Set([...first.filter((id) => eligible.has(id)), ...eligible])];
  return ids.flatMap((id) => {
    const reviewer = byId.get(id);
    return reviewer !== undefined && independent(policy.independence, reviewer, author)
      ? [reviewer]
      : [];
  });
}

/**
 * Why the result of `author` cannot be decided under `policy`, if it cannot: too few reviewers left
 * who may review it, or a required reviewer who no longer may.
 */
export function unmet(
  policy: ReviewPolicy,
  reviewers: ReadonlyArray<Reviewer>,
): string | undefined {
  if (policy.reviewers === "off") {
    return undefined;
  }
  const ids = new Set(reviewers.map(({ id }) => id));
  const lost = policy.required.filter((id) => !ids.has(id));
  if (lost.length > 0) {
    return `required reviewers who may not review it: ${lost.join(", ")}`;
  }
  return reviewers.length < policy.reviewsRequired ? "too few reviewers" : undefined;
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
  const { results } = await regional(env, located)
    .accounts.prepare(
      `SELECT owner_id AS id, owner_id FROM workspace_members WHERE workspace_id = ?1
       UNION
       SELECT agents.id, agents.owner_id FROM agents
       JOIN workspace_members ON workspace_members.owner_id = agents.owner_id
         AND workspace_members.workspace_id = ?1
       WHERE agents.revoked_at IS NULL AND (
         EXISTS (SELECT 1 FROM json_each(agents.scope, '$.workspaces') AS g
           WHERE json_extract(g.value, '$.id') = ?1 AND json_extract(g.value, '$.access') = 'write')
         OR EXISTS (SELECT 1 FROM json_each(agents.scope, '$.projects') AS g
           WHERE json_extract(g.value, '$.id') = ?2 AND json_extract(g.value, '$.access') = 'write')
       )
       ORDER BY id`,
    )
    .bind(project.workspaceId, project.id)
    .all<{ id: string; owner_id: string }>();
  return results.map((row) => ({ id: row.id, ownerId: row.owner_id }));
}

/**
 * The review policy as the `project` row stores it: JSON, even when off, so that what its
 * Maintainers set while it was off stays. NULL stands for no review set yet.
 */
export function storedPolicy(policy: ReviewPolicy): string {
  return JSON.stringify(policy);
}

/** The review policy as the `project` row stores it. */
const StoredPolicy = z.object({
  reviewers: z.enum(reviewerSets),
  designated: z.array(z.string()),
  required: z.array(z.string()),
  reviewsRequired: z.number(),
  verdictRule: z.enum(verdictRules),
  independence: z.enum(independences),
  afterApproval: z.enum(afterApprovals),
});

/** The review policy of the `project` row's `review_policy`. */
export function readPolicy(stored: string | null): ReviewPolicy {
  return stored === null ? noReview : StoredPolicy.parse(JSON.parse(stored));
}
