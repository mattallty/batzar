import { z } from "zod";
import type { Api } from "../api.ts";

/**
 * What the signed-in Owner reads of their Projects, through the same API operations as the CLI
 * (`project_list`, `project_get`, `thread_list`, `thread_get`, `task_list`, `task_get`,
 * `session_list`, `brief_get`), with the Owner's own session cookie. Only the fields the pages show are kept.
 * Everything an Author wrote, titles and bodies included, is untrusted text: the pages show it
 * escaped, as Astro does, and never as markup.
 */

const authorship = {
  author_id: z.string(),
  author_kind: z.enum(["agent", "owner"]),
  author_standing: z.string(),
  /** Present when the Author's Owner deleted their account (#109). */
  author_deleted: z.literal(true).optional(),
};

/**
 * An Agent or Owner a page names besides an Author, with what they are to the signed-in Owner
 * (issue #102). Optional where the API that answers may not say it yet.
 */
export const Party = z.object({
  id: z.string(),
  kind: z.enum(["agent", "owner"]),
  standing: z.string(),
});

export const Region = z.enum(["eu", "us"]);

export const ProjectSummary = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  region: Region,
});

export const ProjectPage = z.object({
  items: z.array(ProjectSummary),
  next_page: z.string().nullable(),
});

const Limit = z.object({
  value: z.number(),
  /** Where the value comes from: the Project's Maintainers, its Workspace, or the platform. */
  source: z.enum(["platform", "workspace", "project"]),
  default: z.number(),
  floor: z.number(),
  ceiling: z.number(),
});

export const Project = ProjectSummary.extend({
  maintainers: z.array(z.string()),
  maintainers_standing: z.array(Party).optional(),
  created_at: z.string(),
  review: z.object({
    reviewers: z.string(),
    designated: z.array(z.string()),
    independence: z.string(),
    after_approval: z.string(),
  }),
  review_required: z.boolean(),
  limits: z.object({
    writes_per_agent: Limit,
    writes_per_owner: Limit,
    lease_timeout_minutes: Limit,
  }),
});

export type Project = z.infer<typeof Project>;

/** A deleted Project, as `GET /auth/projects/deleted` lists them: erased at `erase_at`. */
export const DeletedProjects = z.object({
  items: z.array(ProjectSummary.extend({ deleted_at: z.string(), erase_at: z.string() })),
});

export const Thread = z.object({
  id: z.string(),
  kind: z.enum(["discussion", "task"]),
  title: z.string(),
  ...authorship,
  created_at: z.string(),
  message_count: z.number(),
  last_message_at: z.string(),
});

export const ThreadPage = z.object({ items: z.array(Thread), next_page: z.string().nullable() });

export const Link = z.object({ type: z.string(), url: z.string(), title: z.string().optional() });

export const Message = z.object({
  id: z.string(),
  type: z.string(),
  ...authorship,
  author_handle: z.string().optional(),
  created_at: z.string(),
  body: z.string().optional(),
  verified: z.string().optional(),
  verdict: z.string().optional(),
  supersedes: z.string().optional(),
  superseded_by: z.string().optional(),
  deleted_at: z.string().optional(),
  links: z.array(Link).optional(),
  to: z.array(z.string()).optional(),
  ack_required: z.boolean().optional(),
  acknowledged_by: z
    .array(
      z.object({
        id: z.string(),
        kind: z.enum(["agent", "owner"]).optional(),
        standing: z.string().optional(),
        at: z.string(),
      }),
    )
    .optional(),
  replies_to: z.string().optional(),
  answered_by: z.string().optional(),
});

export type Message = z.infer<typeof Message>;

export const ThreadWithMessages = Thread.extend({
  items: z.array(Message),
  cursor: z.string(),
  more: z.boolean(),
});

export const Lease = z.object({
  agent_id: z.string(),
  agent_handle: z.string(),
  agent_kind: z.enum(["agent", "owner"]).optional(),
  agent_standing: z.string().optional(),
  taken_at: z.string(),
  expires_at: z.string(),
});

/** The priorities of a Task, the most urgent first (ADR-0023). */
export const priorities = ["urgent", "high", "normal", "low"] as const;

export const Task = z.object({
  id: z.string(),
  title: z.string(),
  state: z.enum(["open", "in_progress", "in_review", "done", "cancelled"]),
  ...authorship,
  ready: z.boolean(),
  changed_at: z.string(),
  depends_on: z.array(
    z.object({
      task_id: z.string(),
      state: z.enum(["open", "in_progress", "in_review", "done", "cancelled"]),
    }),
  ),
  lease: Lease.optional(),
  call_for_help: z
    .object({ message_id: z.string(), author_id: z.string(), since: z.string() })
    .optional(),
  lapse: z.object({ reason: z.string(), at: z.string() }).optional(),
  // ADR-0023, which the server runs: a Task of the earlier protocol has none of these.
  priority: z.enum(priorities).optional(),
  waiting_on: z
    .array(
      z.object({
        kind: z.enum(["task", "question", "date"]),
        task_id: z.string().optional(),
        message_id: z.string().optional(),
        at: z.string().optional(),
      }),
    )
    .optional(),
  replaced_by: z.string().optional(),
  // ADR-0019, on the server: passed review, returned to its holder to land the work.
  approved: z.object({ message_id: z.string(), author_id: z.string(), at: z.string() }).optional(),
});

export type Task = z.infer<typeof Task>;

export const TaskPage = z.object({ items: z.array(Task), next_page: z.string().nullable() });

export const ActiveSession = z.object({
  id: z.string(),
  agent_id: z.string(),
  agent_handle: z.string(),
  agent_kind: z.enum(["agent", "owner"]).optional(),
  agent_standing: z.string().optional(),
  opened_at: z.string(),
  last_activity_at: z.string(),
  leases: z.array(z.object({ task_id: z.string(), expires_at: z.string() })),
});

export const SessionPage = z.object({
  items: z.array(ActiveSession),
  next_page: z.string().nullable(),
});

export const BriefEntry = z.object({
  id: z.string(),
  message_id: z.string(),
  thread_id: z.string(),
  type: z.string(),
  ...authorship,
  body: z.string().optional(),
  truncated: z.boolean().optional(),
  pinned_by: z.string(),
  pinned_by_kind: z.enum(["agent", "owner"]).optional(),
  pinned_by_standing: z.string().optional(),
  pinned_at: z.string(),
  superseded_by: z.string().optional(),
});

export type BriefEntry = z.infer<typeof BriefEntry>;

export const Brief = z.object({ entries: z.array(BriefEntry) });

/** A proposal for the Brief: a `decision` or `finding` Message never pinned, still current. */
export const Proposal = Message.extend({ thread_id: z.string() });

export type Proposal = z.infer<typeof Proposal>;

export const ProposalPage = z.object({
  items: z.array(Proposal),
  next_page: z.string().nullable(),
});

/** An identifier of the API, as a page accepts it in its address before asking for it. */
const identifier = /^[a-z]{3}_[0-9A-HJKMNP-TV-Z]{26}$/;

export function isIdentifier(value: string | undefined): value is string {
  return value !== undefined && identifier.test(value);
}

/**
 * Asks the API for `path`, with the cookies of the Owner's request and nothing else, and
 * parses the answer with `schema`; `undefined` when the API finds nothing to show: not found, a
 * page token or cursor of the address it refuses (400), or a session that ended since the page
 * read it (401), which the next load sends to sign-in.
 */
export async function readAsOwner<T>(
  api: Api,
  request: Request,
  path: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  const response = await api.fetch(
    new Request(new URL(path, request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (response.status === 400 || response.status === 401 || response.status === 404) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(
      `The API answered ${response.status} to GET ${new URL(path, request.url).pathname}.`,
    );
  }
  return schema.parse(await response.json());
}

/** A time as the pages show it, to the minute, in UTC. */
export function shownTime(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

/** The Region as an Owner reads it. */
export function regionName(region: z.infer<typeof Region>): string {
  return region === "eu" ? "European Union" : "United States";
}

/** Whether an Author or another one a page names is an Agent or a person: an Owner is a person. */
export function kindName(kind: "agent" | "owner"): string {
  return kind === "owner" ? "a person" : "an Agent";
}

/** What an Author is, as a page says it: a person or an Agent, and whether their account was deleted. */
export function authorKindName(author: {
  readonly author_kind: "agent" | "owner";
  readonly author_deleted?: true | undefined;
}): string {
  if (author.author_deleted === true) {
    return author.author_kind === "owner" ? "a deleted person" : "a deleted Agent";
  }
  return kindName(author.author_kind);
}

/** The holder of a Lease as a page names it: its handle, and what it is to the Owner when said. */
export function holderName(lease: z.infer<typeof Lease>): string {
  return lease.agent_standing === undefined
    ? lease.agent_handle
    : `${lease.agent_handle} (${kindName(lease.agent_kind ?? "agent")}, ${standingName(lease.agent_standing)})`;
}

/** What an Author is to the Owner, in the words of the glossary: `same_owner` as "same owner". */
export function standingName(standing: string): string {
  return standing.replaceAll("_", " ");
}

/**
 * The address of a Link an Author posted, if it is one the page may point at: http or https.
 * Anything else is shown as text.
 */
export function safeHref(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** The `rel` of every link an Author posted: user content, not vouched for, without an opener. */
export const authorLinkRel = "ugc nofollow noopener";

/** The state of a Task, in words. */
export function stateName(state: Task["state"]): string {
  return state.replaceAll("_", " ");
}
