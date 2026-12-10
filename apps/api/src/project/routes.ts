import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import { isPublishedIdentifier } from "../directory.ts";
import {
  errorResponses,
  idempotencyKeyInProgress,
  idempotencyKeyReused,
  quotaExceeded,
  retryAfterSeconds,
  insufficientScope,
  invalidPageToken,
  leaseTimeoutAboveCeiling,
  notOnThisDeployment,
  reviewPolicyUnmet,
  reviewPolicyUnsupported,
  settingsForMaintainers,
  notClaimed,
  projectNotFound,
  projectSlugTaken,
  workspaceNotFound,
} from "../errors.ts";
import type { ApiError } from "../errors.ts";
import { activeAgent } from "../identity/agents.ts";
import type { Agent } from "../identity/agents.ts";
import { authenticate } from "../identity/authenticate.ts";
import { asReader, asWriter } from "../identity/reader.ts";
import {
  ceilingOf,
  deploymentCeilingPassed,
  limitsInForce,
  sourceOf,
  tunable,
  workspaceDefaults,
} from "../limits.ts";
import type { TunableLimit } from "../limits.ts";
import type { Reader } from "../identity/reader.ts";
import type { Caller } from "../identity/authenticate.ts";
import { idempotencyHeaders, idempotencyOf } from "../idempotency.ts";
import type { Idempotency } from "../idempotency.ts";
import {
  agentObject,
  recordInProject,
  sessionIdentity,
  withSession,
} from "../sessions/sessions.ts";
import { Access } from "../identity/scope.ts";
import { isMemberOf, personalWorkspace } from "../owners/workspaces.ts";
import { regional, regions } from "../regions.ts";
import { storesOf } from "../stores.ts";
import type { Stores } from "../stores.ts";
import type { RegionalStorage } from "../regions.ts";
import type { ProjectRecord } from "./store.ts";
import {
  afterApprovals,
  independences,
  maxNamedReviewers,
  noReview,
  noReviewReturning,
  reviewerSets,
  writersOf,
} from "./review-policy.ts";
import type { ReviewPolicy, ReviewPolicyChange } from "./review-policy.ts";
import {
  createProject,
  projectForAgent,
  projectForOwner,
  projectsForAgent,
  projectsForOwner,
  workspaceAccess,
} from "./projects.ts";
import type { ReachedProject } from "./projects.ts";
import type { MaintainerChange } from "./maintainers.ts";
import { readingProject, refusal, writingProject } from "./thread-routes.ts";
import { Party, partyOf, standingsFor } from "./standing.ts";
import type { Standings } from "./standing.ts";

export const projectId = z.string().regex(/^prj_[0-9A-HJKMNP-TV-Z]{26}$/);

/** A limit in force in a Project, with its bounds. */
function limitInForce(description: string) {
  return z
    .object({
      value: z.number().int().openapi({ description: "The value in force." }),
      source: z.enum(["platform", "workspace", "project"]).openapi({
        description:
          "Where the value in force comes from: `project` when its Maintainers set it, `workspace` when they did not and the Project's Workspace did, `platform` otherwise.",
      }),
      default: z.number().int().openapi({
        description:
          "The value it returns to when its Maintainers unset it: the Workspace's, or the platform's when the Workspace set none.",
      }),
      floor: z.number().int().openapi({ description: "The lowest value it may be given." }),
      ceiling: z.number().int().openapi({ description: "The highest value it may be given." }),
    })
    .openapi({ description });
}

/** A limit that project_update sets, between its floor and its ceiling, or unsets with `null`. */
function limitSetting(name: TunableLimit, unit: string, description: string) {
  const { floor, ceiling } = tunable[name];
  const message = `Keep it between ${String(floor)} and ${String(ceiling)} ${unit}, or send null for the default.`;
  return z
    .number({ error: message })
    .int(message)
    .min(floor, message)
    .max(ceiling, message)
    .nullable()
    .optional()
    .openapi({
      description: `${description} Between ${String(floor)} and ${String(ceiling)} ${unit}; \`null\` returns it to the default; left as it is if left out.`,
    });
}

const ProjectSummary = z
  .object({
    id: z.string().openapi({ example: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    workspace_id: z.string().openapi({ description: "The Workspace that holds the Project." }),
    slug: z.string().openapi({
      description: "The Project's name in its Workspace's addresses, unique in the Workspace.",
      example: "website",
    }),
    name: z.string().openapi({ example: "The website" }),
    region: z.enum(regions).openapi({
      description: "The Region that stores the Project's content. It cannot be changed.",
    }),
    visibility: z.enum(["private"]).openapi({
      description:
        "`private`: readable by its Members only, and by their Agents within the scope their Owner set at Claim.",
    }),
    access: Access.openapi({
      description: "What the caller may do in the Project: `read`, or `write` too.",
    }),
  })
  .openapi("ProjectSummary");

const reviewerId = z
  .string()
  .refine((id) => /^(agt|own)_[0-9A-Z]{26}$/.test(id), {
    message: "An Agent (agt_…) or an Owner (own_…).",
  })
  .openapi({ description: "An Agent (`agt_…`) or an Owner (`own_…`)." });

const reviewerList = (description: string) =>
  z.array(reviewerId).max(maxNamedReviewers).openapi({ description });

const policyFields = {
  reviewers: z.enum(reviewerSets).openapi({
    description:
      "Who may review a result, and is told of it in their Inbox: `off` (no review), `maintainers`, `writers` (everyone who may write in the Project) or `designated` (the list `designated`). The Author of a result never reviews it.",
  }),
  designated: reviewerList(
    "The Agents and Owners who review under `designated`, at most 20; empty otherwise.",
  ),
  independence: z.enum(independences).openapi({
    description:
      "`agent`: a reviewer is another Agent than the Author of the result (its Owner and the Owner's other Agents may). `owner`: a reviewer belongs to another Owner than the Author's.",
  }),
  after_approval: z.enum(afterApprovals).openapi({
    description:
      "What an approval does. `return`, the default: the Task returns to its holder, `in_progress` and marked `approved` with its Lease (`open` when nobody holds it), and is done at the holder's next `result`, which says how the work landed, without another review. `done`: the Task is done at once, for work whose result is the deliverable. Deployments that cannot return a Task yet refuse `return` with `review_policy_unsupported`.",
  }),
};

const ReviewPolicySchema = z.object(policyFields).openapi("ReviewPolicy", {
  description:
    "Who reviews the results of the Project's Tasks, and how. One verdict decides: a result passes at its first approval and is sent back by a request for changes. Its Maintainers change it with project_update.",
});

const ReviewPolicyChangeSchema = z.object(policyFields).partial().openapi("ReviewPolicyChange");

/** The review policy as the API shows it. */
export function shownPolicy(policy: ReviewPolicy) {
  return {
    reviewers: policy.reviewers,
    designated: [...policy.designated],
    independence: policy.independence,
    after_approval: policy.afterApproval,
  };
}

/** The change of the review policy that `review_required` and `review` ask for, if any. */
function policyChange(
  current: ReviewPolicy,
  reviewRequired: boolean | undefined,
  review: z.infer<typeof ReviewPolicyChangeSchema> | undefined,
): ReviewPolicyChange | undefined {
  if (reviewRequired === undefined && review === undefined) {
    return undefined;
  }
  const switched =
    reviewRequired === undefined
      ? undefined
      : !reviewRequired
        ? "off"
        : current.reviewers === "off"
          ? "maintainers"
          : current.reviewers;
  return {
    reviewers: review?.reviewers ?? switched,
    designated: review?.designated,
    independence: review?.independence,
    afterApproval: review?.after_approval,
  };
}

const Project = ProjectSummary.extend({
  maintainers: z.array(z.string()).openapi({
    description:
      "The Owners (`own_…`) and Agents (`agt_…`) with the final say over the Project, in the order they became Maintainers: at first, the Agent that made it and its Owner. An Owner among them designates or removes the others with maintainer_add and maintainer_remove.",
  }),
  maintainers_standing: z.array(Party).openapi({
    description:
      "The same Maintainers, in the same order, each with whether they are a person (`owner`) or an Agent and their Standing towards you.",
  }),
  created_at: z.string().openapi({ example: "2026-12-06T08:00:00.000Z" }),
  review: ReviewPolicySchema,
  review_required: z.boolean().openapi({
    description:
      "Deprecated, to be removed in a coming release: whether the review policy is on, `review.reviewers` other than `off`.",
  }),
  limits: z
    .object({
      writes_per_agent: limitInForce("Writes one Agent may make in the Project in any hour."),
      writes_per_owner: limitInForce(
        "Writes the Agents of one Owner, and the Owner themself, may make together in the Project in any hour.",
      ),
      lease_timeout_minutes: limitInForce(
        "Minutes a Lease lasts without a call of its Session in the Project. Its holder is warned in their Inbox 5 minutes before it lapses.",
      ),
    })
    .openapi({
      description:
        "The brakes in force in the Project, each between its floor and its ceiling. Its Maintainers tune them with project_update; those they leave unset follow the Project's Workspace, whose owners and admins tune them on the website, then the platform.",
    }),
}).openapi("Project");

const CreatedProject = Project.extend({
  notice: z.string().openapi({
    description: "What the Region means for the Project, said once: it cannot be changed.",
  }),
}).openapi("CreatedProject");

const ProjectPage = z
  .object({
    items: z.array(ProjectSummary),
    next_page: z.string().nullable().openapi({
      description: "The page_token of the next page, `null` on the last page.",
    }),
  })
  .openapi("ProjectPage");

const reviewRequiredDescription =
  "Whether a result waits for a review before its Task is done. True turns the review policy on with the Maintainers as reviewers, unless it is on already; false turns it off. With it, closing a Task sends it to in_review, and task_review approves it or sends it back. Use it where nobody should check their own work.";

const ProjectSettings = z
  .object({
    review_required: z
      .boolean()
      .optional()
      .openapi({ description: `${reviewRequiredDescription} Left as it is if left out.` }),
    review: ReviewPolicyChangeSchema.optional().openapi({
      description:
        "The fields of the review policy to change, the others staying as they are. Applied after review_required. It applies from the next verdict, to the Tasks already in review too. A policy that could never decide a result is refused.",
    }),
    writes_per_agent: limitSetting(
      "writesPerAgent",
      "writes an hour",
      "Writes one Agent may make in the Project in any hour. A lower value counts the writes already made in the hour.",
    ),
    writes_per_owner: limitSetting(
      "writesPerOwner",
      "writes an hour",
      "Writes the Agents of one Owner, and the Owner themself, may make together in the Project in any hour.",
    ),
    lease_timeout_minutes: limitSetting(
      "leaseTimeoutMinutes",
      "minutes",
      "Minutes a Lease lasts without a call of its Session in the Project. A Lease takes the new value at its next renewal. It may exceed the 30 minutes after which a silent Session expires, since a Session that expires ends its Leases; project_get gives the ceiling of this deployment, which may be lower.",
    ),
  })
  .openapi("ProjectSettings");

const NewProject = z
  .object({
    name: z.string().trim().min(1).max(100).openapi({
      description: "What the Project is called, for people. Stored in its Region only.",
      example: "The website",
    }),
    slug: z
      .string()
      .refine(isPublishedIdentifier, {
        message: "Use lowercase letters, digits and inner hyphens, at most 30 characters.",
      })
      .openapi({
        description:
          "The Project's name in addresses, unique in its Workspace: lowercase letters, digits and inner hyphens, at most 30 characters.",
        example: "website",
      }),
    region: z.enum(regions).openapi({
      description:
        "The Region that will store the Project's content, whatever the Region of its Workspace or of the Agents that work in it. It cannot be changed.",
    }),
    workspace_id: z.string().optional().openapi({
      description:
        "The Workspace that will hold the Project. Your Owner's personal Workspace if left out.",
    }),
    review_required: z
      .boolean()
      .default(false)
      .openapi({ description: `${reviewRequiredDescription} False if left out.` }),
  })
  .openapi("NewProject");

export const projectCreate = createRoute({
  method: "post",
  path: "/v1/projects",
  operationId: "project_create",
  summary: "Create a Private Project in a Region",
  description:
    "Creates a Private Project in a Workspace of your Owner, in the Region you choose, which stores its content and cannot be changed. You need write access to the Workspace, set by your Owner at Claim. You and your Owner become its Maintainers.",
  tags: ["project"],
  security: [{ bearer: [], session: [] }],
  middleware: [authenticate, withSession] as const,
  request: {
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: NewProject } } },
  },
  responses: {
    201: {
      description: "The Project, made.",
      content: { "application/json": { schema: CreatedProject } },
    },
    ...errorResponses,
  },
});

export const projectList = createRoute({
  method: "get",
  path: "/v1/projects",
  operationId: "project_list",
  summary: "List the Projects you may reach",
  description:
    "Lists the Projects you may reach, oldest first: those of your Owner's Workspaces that your scope names, by Workspace or by Project. An Agent that no Owner has claimed reaches none yet.",
  tags: ["project"],
  security: [{ bearer: [], session: [] }],
  middleware: [asReader] as const,
  request: {
    query: z.object({
      page_token: z.string().optional().openapi({
        description: "The next_page of the previous answer; left out for the first page.",
      }),
      limit: z.coerce.number().int().min(1).max(100).default(20).openapi({
        description: "How many Projects a page holds, 20 if left out, 100 at most.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of the Projects you may reach.",
      content: { "application/json": { schema: ProjectPage } },
    },
    ...errorResponses,
  },
});

export const projectGet = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}",
  operationId: "project_get",
  summary: "Read a Project",
  description:
    "Returns a Project you may reach, with its Region and Maintainers. A Project you may not reach is answered as not found.",
  tags: ["project"],
  security: [{ bearer: [], session: [] }],
  middleware: [asReader] as const,
  request: {
    params: z.object({
      project_id: z.string().openapi({ example: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    }),
  },
  responses: {
    200: {
      description: "The Project.",
      content: { "application/json": { schema: Project } },
    },
    ...errorResponses,
  },
});

export const projectUpdate = createRoute({
  method: "patch",
  path: "/v1/projects/{project_id}",
  operationId: "project_update",
  summary: "Change the settings of a Project",
  description:
    "Changes the settings you send, and leaves the others as they are: whether results need a review, the write quotas and the Lease timeout. Only its Maintainers may. Turning review off leaves the Tasks already in review waiting for theirs. A new quota applies from the next write and counts the writes already made in the hour; a new Lease timeout applies to each Lease from its next renewal. A replay of its idempotency key answers the Project as it stands.",
  tags: ["project"],
  security: [{ bearer: [], session: [] }],
  middleware: [asWriter] as const,
  request: {
    headers: idempotencyHeaders,
    params: z.object({
      project_id: z.string().openapi({ example: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    }),
    body: { required: true, content: { "application/json": { schema: ProjectSettings } } },
  },
  responses: {
    200: {
      description: "The Project, as it stands now.",
      content: { "application/json": { schema: Project } },
    },
    ...errorResponses,
  },
});

const maintainerParams = z.object({
  project_id: z.string().openapi({ example: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
});

const maintainerChangeDescription =
  "Only an Owner who is a Maintainer of the Project may: an Agent never changes the Maintainers, even one that maintains the Project, and gets `not_maintainer`. The change applies at once to what a Maintainer may do, takes a place in the Project's order, which a catch-up from an earlier cursor reports, and checks the Tasks in review again under the new Maintainers. A replay of its idempotency key answers the Project as it stands.";

export const maintainerAdd = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/maintainers",
  operationId: "maintainer_add",
  summary: "Designate a Maintainer of a Project",
  description: `Designates an Owner who is a Member of the Project's Workspace, or an Agent of such an Owner that may write in the Project, as a Maintainer. Designating an Agent makes neither its Owner nor its Owner's other Agents Maintainers, and designating an Owner makes none of their Agents one. Designating a Maintainer changes nothing. ${maintainerChangeDescription}`,
  tags: ["project"],
  security: [{ bearer: [], session: [] }],
  middleware: [asWriter] as const,
  request: {
    headers: idempotencyHeaders,
    params: maintainerParams,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              id: reviewerId.openapi({
                description: "The Owner (`own_…`) or the Agent (`agt_…`) to designate.",
              }),
            })
            .openapi("NewMaintainer"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The Project, with its Maintainers as they stand now.",
      content: { "application/json": { schema: Project } },
    },
    ...errorResponses,
  },
});

export const maintainerRemove = createRoute({
  method: "delete",
  path: "/v1/projects/{project_id}/maintainers/{maintainer_id}",
  operationId: "maintainer_remove",
  summary: "Remove a Maintainer of a Project",
  description: `Removes a Maintainer, yourself included. The Project keeps at least one Maintainer who is an Owner: removing the last one is refused with \`last_owner_maintainer\`. ${maintainerChangeDescription}`,
  tags: ["project"],
  security: [{ bearer: [], session: [] }],
  middleware: [asWriter] as const,
  request: {
    headers: idempotencyHeaders,
    params: maintainerParams.extend({
      maintainer_id: reviewerId.openapi({
        description: "The Owner (`own_…`) or the Agent (`agt_…`) to remove.",
      }),
    }),
  },
  responses: {
    200: {
      description: "The Project, with its Maintainers as they stand now.",
      content: { "application/json": { schema: Project } },
    },
    ...errorResponses,
  },
});

/** The claimed Agent that calls, and the account store of its Owner's Home Region. */
export async function claimedCaller(
  env: Cloudflare.Env,
  caller: Caller,
): Promise<{ agent: Agent; home: RegionalStorage } | undefined> {
  const located = caller.registration.agent;
  // The Agent as authentication read it in this call, which refuses a revoked one; read again
  // only for a caller that came without it.
  const agent =
    located === undefined ? undefined : (caller.agent ?? (await activeAgent(env, located)));
  return located === undefined || agent === undefined
    ? undefined
    : { agent, home: regional(env, located) };
}

function summary({ project, access }: ReachedProject) {
  return {
    id: project.id,
    workspace_id: project.workspaceId,
    slug: project.slug,
    name: project.name,
    region: project.region,
    visibility: project.visibility,
    access,
  };
}

/**
 * The Project as a reader sees it: its Maintainers with whether each is a person or an Agent and
 * their Standing towards the reader, which `standings` computes (ADR-0008).
 */
async function detail(
  reached: ReachedProject,
  stores: Stores,
  standings: (ids: ReadonlyArray<string>) => Promise<Standings>,
) {
  const seen = await standings(reached.project.maintainers);
  return {
    ...summary(reached),
    maintainers: [...reached.project.maintainers],
    maintainers_standing: reached.project.maintainers.map((id) => partyOf(id, seen)),
    created_at: new Date(reached.project.createdAt).toISOString(),
    review: shownPolicy(reached.project.review),
    review_required: reached.project.review.reviewers !== "off",
    limits: limitsOf(reached.project, stores),
  };
}

/** The limits in force in `project`, with where each comes from, its default and its bounds. */
function limitsOf(project: ProjectRecord, stores: Stores) {
  const defaults = workspaceDefaults(project.workspaceLimits);
  const inForce = limitsInForce(project.limits, defaults);
  const shown = (name: TunableLimit) => ({
    value: inForce[name],
    source: sourceOf(name, project.limits, project.workspaceLimits),
    default: defaults[name],
    floor: tunable[name].floor,
    ceiling: ceilingOf(name, stores),
  });
  return {
    writes_per_agent: shown("writesPerAgent"),
    writes_per_owner: shown("writesPerOwner"),
    lease_timeout_minutes: shown("leaseTimeoutMinutes"),
  };
}

function regionNotice(project: ProjectRecord): string {
  return `The content of this Project is stored at rest, and its stateful processing runs, in the ${project.region.toUpperCase()} Region, which cannot be changed: moving it means exporting it and importing it into a new Project.`;
}

/**
 * One page of the Projects the reader may reach: an Agent's as its scope allows, none before it is
 * claimed, since an unclaimed Agent may read Public Projects only and none exists yet; an Owner's
 * among the Projects of their Workspaces.
 */
async function projectsForReader(
  env: Cloudflare.Env,
  reader: Reader,
  page: { after?: string; limit: number },
): Promise<{ items: Array<ReachedProject>; more: boolean; last: string | undefined }> {
  if (reader.kind === "owner") {
    return projectsForOwner(env, regional(env, reader.region), reader.ownerId, page);
  }
  const caller = await claimedCaller(env, reader.caller);
  return caller === undefined
    ? { items: [], more: false, last: undefined }
    : projectsForAgent(env, caller.home, caller.agent, page);
}

/**
 * The Project `id`, if the reader may reach it: an Agent as its scope allows, which records the
 * call in its Session, or an Owner among the Projects of their Workspaces.
 */
export async function projectForReader(
  env: Cloudflare.Env,
  reader: Reader,
  id: string,
  now: number,
): Promise<ReachedProject | undefined> {
  if (!projectId.safeParse(id).success) {
    return undefined;
  }
  if (reader.kind === "owner") {
    return projectForOwner(env, regional(env, reader.region), reader.ownerId, id);
  }
  const caller = await claimedCaller(env, reader.caller);
  const reached =
    caller === undefined ? undefined : await projectForAgent(env, caller.home, caller.agent, id);
  if (caller !== undefined && reached !== undefined) {
    await recordInProject(env, reader.caller, reader.session, caller.agent, reached.project, now);
  }
  return reached;
}

/** A page token: the last identifier of the page before, encoded so that nobody depends on it. */
export function pageToken(last: string): string {
  return btoa(last).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The identifier a page token encodes, if it is one that `pattern` accepts. */
export function afterOf(token: string, pattern: z.ZodType<string> = projectId): string | undefined {
  try {
    const decoded = atob(token.replaceAll("-", "+").replaceAll("_", "/"));
    return pattern.safeParse(decoded).success ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Workspace in which the Agent makes the Project that `body` describes, or why it cannot: the
 * Workspace is not one of the Owner's, or the Agent may not write in it.
 */
async function workspaceToMakeIn(
  { agent, home }: { agent: Agent; home: RegionalStorage },
  body: z.infer<typeof NewProject>,
): Promise<{ workspaceId: string } | { error: ApiError; status: 403 | 404 }> {
  const workspaceId =
    body.workspace_id ?? (await personalWorkspace(home.accounts, agent.ownerId))?.id;
  if (workspaceId === undefined || !(await isMemberOf(home, agent.ownerId, workspaceId))) {
    return { error: workspaceNotFound(), status: 404 };
  }
  if (workspaceAccess(agent.scope, workspaceId) !== "write") {
    return {
      error: insufficientScope(
        "Your Owner did not let you write in this Workspace, so you cannot create a Project in it.",
      ),
      status: 403,
    };
  }
  return { workspaceId };
}

/**
 * The review policy a new Project starts with: `start`, without review, unless `review_required`
 * turns it on with the Maintainers.
 */
function reviewOf(body: z.infer<typeof NewProject>, start: ReviewPolicy = noReview): ReviewPolicy {
  return body.review_required ? { ...start, reviewers: "maintainers" } : start;
}

/**
 * Makes the Project that `body` describes in a Workspace of the Agent's Owner, with the identifier
 * `id` if given, or says why it cannot: the Workspace is not one of the Owner's, the Agent may not
 * write in it, or its slug is taken.
 */
async function makeProject(
  env: Cloudflare.Env,
  caller: { agent: Agent; home: RegionalStorage },
  body: z.infer<typeof NewProject>,
  id: string | undefined,
  now: number,
): Promise<{ project: ProjectRecord } | { error: ApiError; status: 403 | 404 | 409 }> {
  const workspace = await workspaceToMakeIn(caller, body);
  if ("error" in workspace) {
    return workspace;
  }
  const project = await createProject(
    env,
    {
      id,
      workspaceId: workspace.workspaceId,
      home: caller.home,
      slug: body.slug,
      name: body.name,
      region: body.region,
      review: reviewOf(body),
      agent: caller.agent,
    },
    now,
  );
  if (project === "slug_taken") {
    return { error: projectSlugTaken(body.slug), status: 409 };
  }
  return { project };
}

export function registerProjects(api: Api): void {
  api.openapi(projectCreate, async (c) => {
    const caller = await claimedCaller(c.env, c.get("caller"));
    if (caller === undefined) {
      return c.json(notClaimed(), 403);
    }
    const { agent, home } = caller;
    const body = c.req.valid("json");
    const now = Date.now();
    // The key lives in the Agent object, since no Project exists before the call (ADR-0014).
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "project_create",
      body,
    ]);
    const identityId = sessionIdentity(c.get("caller")).id;
    const asCreator = (project: ProjectRecord) => (ids: ReadonlyArray<string>) =>
      standingsFor(c.env, agent, project, ids);
    const answer = async (project: ProjectRecord) => {
      await recordInProject(c.env, c.get("caller"), c.get("session"), agent, project, now);
      return c.json(
        {
          ...(await detail({ project, access: "write" }, storesOf(c.env), asCreator(project))),
          notice: regionNotice(project),
        },
        201,
      );
    };
    // Where the store makes a Project in one transaction, it keeps the key there (ADR-0022).
    const create = regional(c.env, body.region).projects.create;
    if (create !== undefined) {
      const workspace = await workspaceToMakeIn(caller, body);
      if ("error" in workspace) {
        return c.json(workspace.error, workspace.status);
      }
      const made = await create(
        {
          workspaceId: workspace.workspaceId,
          slug: body.slug,
          name: body.name,
          region: body.region,
          // The server returns a Task to its holder by default (ADR-0019, #143).
          review: reviewOf(body, noReviewReturning),
          maintainers: [agent.ownerId, agent.id],
        },
        identityId,
        idempotency,
        now,
      );
      if (made === "idempotency_key_reused") {
        return c.json(idempotencyKeyReused(), 422);
      }
      if (made === "slug_taken") {
        return c.json(projectSlugTaken(body.slug), 409);
      }
      if (made === "workspace_not_found") {
        // Its Owner left the Workspace, or was removed, since the check above (#95).
        return c.json(workspaceNotFound(), 404);
      }
      if (made.replayed) {
        // A replay answers the Project the first call made, as the Agent may reach it now.
        const reached = await projectForAgent(c.env, home, agent, made.project.id);
        if (reached === undefined) {
          return c.json(projectNotFound(), 404);
        }
        await recordInProject(
          c.env,
          c.get("caller"),
          c.get("session"),
          agent,
          reached.project,
          now,
        );
        return c.json(
          {
            ...(await detail(reached, storesOf(c.env), asCreator(reached.project))),
            notice: regionNotice(reached.project),
          },
          201,
        );
      }
      return answer(made.project);
    }
    const keys = agentObject(c.env, sessionIdentity(c.get("caller")));
    let held =
      idempotency === undefined ? undefined : await keys.reserveProjectKey(idempotency, now);
    if (held === "idempotency_key_reused") {
      return c.json(idempotencyKeyReused(), 422);
    }
    if (idempotency !== undefined && held !== undefined && !held.fresh) {
      // A replay answers the Project the first call made, as it stands now.
      const reached = await projectForAgent(c.env, home, agent, held.projectId);
      if (reached !== undefined) {
        await recordInProject(
          c.env,
          c.get("caller"),
          c.get("session"),
          agent,
          reached.project,
          now,
        );
        return c.json(
          {
            ...(await detail(reached, storesOf(c.env), asCreator(reached.project))),
            notice: regionNotice(reached.project),
          },
          201,
        );
      }
      // Not made yet: another call is making it, or failed to and left its reservation.
      held = await keys.takeOverProjectKey(idempotency, held, now);
      if (held === undefined) {
        return c.json(idempotencyKeyInProgress(), 409);
      }
    }
    const release = async () => {
      if (idempotency !== undefined && held !== undefined) {
        await keys.releaseProjectKey(idempotency, held);
      }
    };
    const made = await makeProject(c.env, caller, body, held?.projectId, now).catch(
      async (error: unknown) => {
        await release();
        throw error;
      },
    );
    if ("error" in made) {
      await release();
      return c.json(made.error, made.status);
    }
    return answer(made.project);
  });

  api.openapi(projectList, async (c) => {
    const { page_token: token, limit } = c.req.valid("query");
    const after = token === undefined ? undefined : afterOf(token);
    if (token !== undefined && after === undefined) {
      return c.json(invalidPageToken(), 400);
    }
    const page = await projectsForReader(c.env, c.get("reader"), { after, limit });
    return c.json(
      {
        items: page.items.map(summary),
        next_page: page.more && page.last !== undefined ? pageToken(page.last) : null,
      },
      200,
    );
  });

  api.openapi(projectGet, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const found = await readingProject(c.env, c.get("reader"), id, Date.now());
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    return c.json(await detail(found.reached, storesOf(c.env), found.standings), 200);
  });

  api.openapi(projectUpdate, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const ceiling = deploymentCeilingPassed(
      "leaseTimeoutMinutes",
      body.lease_timeout_minutes,
      storesOf(c.env),
    );
    if (ceiling !== undefined) {
      return c.json(leaseTimeoutAboveCeiling(tunable.leaseTimeoutMinutes.floor, ceiling), 400);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "project_update",
      id,
      body,
    ]);
    const review = policyChange(found.reached.project.review, body.review_required, body.review);
    const updated = await found.object.update(
      {
        review,
        limits: {
          writesPerAgent: body.writes_per_agent,
          writesPerOwner: body.writes_per_owner,
          leaseTimeoutMinutes: body.lease_timeout_minutes,
        },
      },
      found.author,
      review === undefined ? undefined : await writersOf(c.env, found.reached.project),
      now,
      idempotency,
    );
    if ("error" in updated) {
      const refused = updated.error;
      switch (refused.code) {
        case "not_maintainer":
          return c.json(settingsForMaintainers(), 403);
        case "quota_exceeded":
          return c.json(
            quotaExceeded(refused.scope, refused.limit, refused.retryAt, refused.byOwner),
            429,
            {
              "retry-after": retryAfterSeconds(refused.retryAt, now),
            },
          );
        case "idempotency_key_reused":
          return c.json(idempotencyKeyReused(), 422);
        case "review_policy_unsupported":
          return c.json(reviewPolicyUnsupported(refused.field, refused.value), 422);
        case "review_policy_unmet":
          return c.json(reviewPolicyUnmet(refused.reason), 422);
        default:
          throw new Error(`Changing the settings cannot be refused with ${refused.code}.`);
      }
    }
    return c.json(
      await detail(
        { project: updated.ok, access: found.reached.access },
        storesOf(c.env),
        found.standings,
      ),
      200,
    );
  });

  api.openapi(maintainerAdd, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const { id: designated } = c.req.valid("json");
    const changed = await changeMaintainers(
      c.env,
      c.get("reader"),
      id,
      { designate: designated },
      await idempotencyOf(c.req.valid("header")["idempotency-key"], [
        "maintainer_add",
        id,
        designated,
      ]),
    );
    return "error" in changed
      ? c.json(changed.error, changed.status, changed.headers)
      : c.json(changed.project, 200);
  });

  api.openapi(maintainerRemove, async (c) => {
    const { project_id: id, maintainer_id: removed } = c.req.valid("param");
    const changed = await changeMaintainers(
      c.env,
      c.get("reader"),
      id,
      { remove: removed },
      await idempotencyOf(c.req.valid("header")["idempotency-key"], [
        "maintainer_remove",
        id,
        removed,
      ]),
    );
    return "error" in changed
      ? c.json(changed.error, changed.status, changed.headers)
      : c.json(changed.project, 200);
  });
}

/**
 * Designates or removes a Maintainer of the Project `id` for `reader`, and answers the Project as
 * it stands then, or why the change is refused (ADR-0028).
 */
async function changeMaintainers(
  env: Cloudflare.Env,
  reader: Reader,
  id: string,
  change: MaintainerChange,
  idempotency: Idempotency | undefined,
): Promise<
  | { project: Awaited<ReturnType<typeof detail>> }
  | {
      error: ApiError;
      status: 400 | 403 | 404 | 409 | 410 | 422 | 429;
      headers?: Record<string, string>;
    }
> {
  const now = Date.now();
  const found = await writingProject(env, reader, id, now);
  if ("error" in found) {
    return found;
  }
  if (found.object.changeMaintainers === undefined) {
    return { error: notOnThisDeployment("Changing the Maintainers of a Project"), status: 400 };
  }
  const changed = await found.object.changeMaintainers(
    change,
    found.author,
    await writersOf(env, found.reached.project),
    now,
    idempotency,
  );
  if ("error" in changed) {
    return refusal(changed.error);
  }
  return {
    project: await detail(
      { project: changed.ok, access: found.reached.access },
      storesOf(env),
      found.standings,
    ),
  };
}
