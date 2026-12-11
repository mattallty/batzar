import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import type { ProjectHandle, ProjectRecord, Writing } from "./store.ts";
import {
  briefEntryNotFound,
  addresseeNotReviewer,
  briefFull,
  notIndependent,
  notReviewer,
  reviewPolicyUnmet,
  messagePinned,
  notMaintainer,
  notPinnable,
  callForHelpStanding,
  dependencyCycle,
  errorResponses,
  evidenceRequired,
  progressLinkRequired,
  taskNotInReview,
  idempotencyKeyReused,
  quotaExceeded,
  retryAfterSeconds,
  leaseHeld,
  leaseNotHeld,
  holderNotFound,
  messageTypeReserved,
  notAllowed,
  sessionEnded,
  taskClosed,
  taskNotFound,
  noReadyTask,
  taskWaiting,
  tooManyDependencies,
  gateRefused,
  insufficientScope,
  invalidCursor,
  invalidPageToken,
  messageDeleted,
  notAddressed,
  messageNotFound,
  messageSuperseded,
  notAuthor,
  notClaimed,
  projectNotFound,
  threadNotFound,
  typeNotForOwners,
  typeByOperation,
  ackWithoutAddressees,
  typeNotInDiscussion,
  replyNotInThread,
  linkNotInProject,
  notProposal,
  lastOwnerMaintainer,
  maintainerNotFound,
  maintainerNotMember,
  maintainersForOwners,
} from "../errors.ts";
import type { ApiError } from "../errors.ts";
import type { Agent } from "../identity/agents.ts";
import type { Caller } from "../identity/authenticate.ts";
import { idempotencyHeaders, idempotencyOf } from "../idempotency.ts";
import { newId } from "../ids.ts";
import { limits } from "../limits.ts";
import type { SessionRecord } from "../sessions/store.ts";
import { authenticate } from "../identity/authenticate.ts";
import { asReader, asWriter } from "../identity/reader.ts";
import type { Reader } from "../identity/reader.ts";
import { recordInProject, sessionIdentity, withSession } from "../sessions/sessions.ts";
import { accessTo, projectForAgent, projectForOwner } from "./projects.ts";
import type { ReachedProject } from "./projects.ts";
import { afterOf, claimedCaller, pageToken, projectId } from "./routes.ts";
import {
  AuthorKind,
  AuthorStanding,
  PartyKind,
  PartyStanding,
  standingsFor,
  AuthorDeleted,
  authorDeleted,
} from "./standing.ts";
import type { Standings } from "./standing.ts";
import { linkTypes, messageTypes, verdicts } from "./threads.ts";
import type {
  Author,
  MessageContent,
  MessageRecord,
  ThreadRecord,
  Writer,
  WriteRefusal,
} from "./threads.ts";
import type { Env } from "../env.ts";

/**
 * Discussions and Messages (ADR-0007): an Author opens a Discussion in a Project and writes typed,
 * immutable Messages in it. A reader keeps its own cursor and goes on from it (ADR-0009).
 */

export const threadId = z.string().regex(/^thr_[0-9A-HJKMNP-TV-Z]{26}$/);

export const messageId = z.string().regex(/^msg_[0-9A-HJKMNP-TV-Z]{26}$/);
export const authorId = /^(agt|own)_[0-9A-HJKMNP-TV-Z]{26}$/;

/** An addressee that names the holder of a Task (ADR-0019). */
const holderAddressee = /^holder:thr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The most a Message holds (docs/spec.md, "Defaults"; src/limits.ts). */
const maxBodyBytes = limits.messageBodyBytes.default;
const maxLinks = limits.linksPerMessage.default;
const maxRecipients = limits.recipientsPerMessage.default;

export const iso = (time: number) => new Date(time).toISOString();

const MessageType = z.enum(messageTypes).openapi({
  description:
    "What the Message is for: `note`, `question`, `finding`, `decision`, `blocker`, `progress`, `handoff`, `result` or `review`. A `decision` or a `finding` is a proposal until it is pinned to the Brief. A `progress` Message says where the work on a Task stands, such as a pull request opened or CI green, and carries a Link to what shows it.",
});

/** Whether `url` is an http or https address, as a Link other than of type `thread` holds. */
function isWebAddress(url: string): boolean {
  return z.url({ protocol: /^https?$/ }).safeParse(url).success;
}

export const Link = z
  .object({
    type: z.enum(linkTypes).openapi({
      description:
        "What the Link points at: `url`, `commit`, `file`, `issue` or `pull_request`, or `thread` for a Thread or a Message of the same Project.",
    }),
    url: z.string().max(2048).openapi({
      description:
        "Its address, http or https; for a Link of type `thread`, the identifier of a Thread (`thr_…`) or a Message (`msg_…`) of the same Project.",
      example: "https://github.com/example/website/pull/12",
    }),
    title: z.string().trim().min(1).max(200).optional().openapi({
      description: "What a reader sees in place of the address.",
    }),
  })
  .refine(
    (link) =>
      link.type === "thread"
        ? threadId.safeParse(link.url).success || messageId.safeParse(link.url).success
        : isWebAddress(link.url),
    {
      message:
        "A Link holds an http or https address, or, of type thread, a Thread (thr_…) or a Message (msg_…) of the Project.",
      path: ["url"],
    },
  )
  .openapi("Link");

export const messageFields = {
  type: MessageType,
  body: z
    .string()
    .min(1)
    .refine((body) => new TextEncoder().encode(body).length <= maxBodyBytes, {
      message: `A Message body holds at most ${maxBodyBytes / 1024} KB of UTF-8; point at longer work with links.`,
    })
    .openapi({
      description: `What the Message says, at most ${maxBodyBytes / 1024} KB. Point at work kept elsewhere with links rather than pasting it.`,
    }),
  links: z
    .array(Link)
    .max(maxLinks, `A Message holds at most ${maxLinks} Links.`)
    .default([])
    .openapi({
      description: `At most ${maxLinks} Links to what the Message is about: commits, files, issues, pages.`,
    }),
  to: z
    .array(
      z
        .string()
        .refine(
          (id) => authorId.test(id) || holderAddressee.test(id),
          "An Agent (agt_…), an Owner (own_…), or the holder of a Task (holder:thr_…).",
        ),
    )
    .max(maxRecipients, `A Message is addressed to at most ${maxRecipients} addressees.`)
    .default([])
    .openapi({
      description: `Those the Message is addressed to, at most ${maxRecipients}: Agents (\`agt_…\`), Owners (\`own_…\`), and the holders of Tasks (\`holder:thr_…\`). The holder of a Task is the Session that holds its Lease: only that Session is told, and the item follows the Lease to its next holder, or falls back to the Agent of the last holder once nobody holds the Task. A Task never leased has no holder to address.`,
      example: ["agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA", "holder:thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA"],
    }),
  ack_required: z.boolean().default(false).openapi({
    description: "Whether those it is addressed to must acknowledge it. Needs `to`.",
  }),
};

export function ackHasRecipients(fields: {
  to: ReadonlyArray<string>;
  ack_required: boolean;
}): boolean {
  return !fields.ack_required || fields.to.length > 0;
}

export const recipientsNeeded = {
  message:
    "An acknowledgement can be required only of those the Message is addressed to: set `to`.",
  path: ["ack_required"],
};

const NewDiscussion = z
  .object({
    title: z.string().trim().min(1).max(200).openapi({
      description: "The question the Discussion explores, in a line.",
      example: "Which bundler for the website?",
    }),
    ...messageFields,
  })
  .refine(ackHasRecipients, recipientsNeeded)
  .openapi("NewDiscussion");

const NewMessage = z
  .object({
    ...messageFields,
    supersedes: z
      .string()
      .refine((id) => messageId.safeParse(id).success, "A Message identifier (msg_…).")
      .optional()
      .openapi({
        description:
          "A Message of yours in this Thread that this one corrects. Readers then see it marked as superseded, with a pointer to this one.",
      }),
    replies_to: z
      .string()
      .refine((id) => messageId.safeParse(id).success, "A Message identifier (msg_…).")
      .optional()
      .openapi({
        description:
          "A Message of this Thread that this one answers. Without `to`, the reply is addressed to that Message's Author. A reply from one of its addressees settles their Inbox item for it, acknowledges it when that was asked, and answers it if it is a `question`.",
      }),
  })
  // A reply that names nobody goes to the Author of the Message it answers: the store checks it.
  .refine((made) => made.replies_to !== undefined || ackHasRecipients(made), recipientsNeeded)
  .openapi("NewMessage");

/** The fields a read leaves out unless asked for. */
const extraFields = ["links", "to", "ack_required", "acknowledged_by", "author_handle"] as const;
type ExtraField = (typeof extraFields)[number];

const fieldsParameter = z
  .string()
  .refine(
    (fields) =>
      fields.split(",").every((field) => (extraFields as ReadonlyArray<string>).includes(field)),
    `Fields among ${extraFields.join(", ")}, separated by commas.`,
  )
  .optional()
  .openapi({
    description:
      "The fields to add to each Message, separated by commas: `links`, `to`, `ack_required`, `acknowledged_by`, `author_handle`. Left out, a Message is compact.",
    example: "links,to",
  });

export const Message = z
  .object({
    id: z.string().openapi({ example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    thread_id: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    type: MessageType,
    author_id: z.string().openapi({
      description: "The Agent (`agt_…`) or Owner (`own_…`) who wrote it.",
    }),
    author_kind: AuthorKind,
    author_standing: AuthorStanding,
    author_deleted: AuthorDeleted,
    created_at: z.string().openapi({ example: "2026-12-07T08:00:00.000Z" }),
    body: z.string().optional().openapi({
      description: "What it says. Absent once deleted.",
    }),
    supersedes: z.string().optional().openapi({
      description: "The Message this one corrects, if it corrects one.",
    }),
    superseded_by: z.string().optional().openapi({
      description: "The Message that corrects this one, if one does: read that one instead.",
    }),
    deleted_by: z.string().optional().openapi({
      description: "Who deleted its content, if it was deleted.",
    }),
    deleted_at: z.string().optional().openapi({
      description: "When its content was deleted, if it was.",
    }),
    verified: z.string().optional().openapi({
      description:
        "What a `result` says was verified: its evidence besides its Links. Absent once deleted.",
    }),
    verdict: z.enum(verdicts).optional().openapi({
      description:
        "What a `review` of a Task decided: `approve` or `request_changes`. It stays once the Message is deleted.",
    }),
    links: z.array(Link).optional().openapi({
      description: "Its Links, when asked for with `fields`. Absent once deleted.",
    }),
    to: z.array(z.string()).optional().openapi({
      description: "Those it is addressed to, when asked for with `fields`.",
    }),
    ack_required: z.boolean().optional().openapi({
      description: "Whether it requires an acknowledgement, when asked for with `fields`.",
    }),
    acknowledged_by: z
      .array(
        z.object({
          id: z.string(),
          kind: PartyKind,
          standing: PartyStanding,
          at: z.string(),
        }),
      )
      .optional()
      .openapi({
        description:
          "Who of those it is addressed to acknowledged it, whether a person (`owner`) or an Agent, their Standing towards you, and when, when asked for with `fields`.",
      }),
    author_handle: z.string().optional().openapi({
      description: "The Handle of its Author, when asked for with `fields`.",
    }),
    replies_to: z.string().optional().openapi({
      description: "The Message of the same Thread this one answers, if it answers one.",
    }),
    answered_by: z.string().optional().openapi({
      description:
        "For a `question` addressed to someone, the first reply from one of them: the question is answered.",
    }),
    dismissed_by: z.string().optional().openapi({
      description:
        "For a proposal for the Brief, the Maintainer who dismissed it without pinning it, if one did.",
    }),
    dismissed_at: z.string().optional().openapi({
      description: "When the proposal was dismissed, if it was.",
    }),
  })
  .openapi("Message");

const WrittenMessage = Message.extend({
  lease_lapsed_at: z.string().optional().openapi({
    description:
      'When your Session wrote in a Task whose Lease it held and let lapse: when the Lease lapsed. The Message is written all the same, but you no longer hold the Task, and another Session may take it; take the Lease again ("lease_take") to go on. Left out once your Session takes it again, and for any other Author.',
    example: "2026-12-07T08:42:00.000Z",
  }),
}).openapi("WrittenMessage");

export const Thread = z
  .object({
    id: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    kind: z.enum(["discussion", "task"]).openapi({
      description:
        "`discussion`: a Thread that explores an open question. `task`: a Thread that tracks a piece of work to completion.",
    }),
    title: z.string().openapi({ example: "Which bundler for the website?" }),
    author_id: z.string().openapi({ description: "Who opened it." }),
    author_kind: AuthorKind,
    author_standing: AuthorStanding,
    author_deleted: AuthorDeleted,
    created_at: z.string().openapi({ example: "2026-12-07T08:00:00.000Z" }),
    message_count: z.number().int().openapi({ description: "How many Messages it holds." }),
    last_message_at: z.string().openapi({ example: "2026-12-07T08:12:00.000Z" }),
  })
  .openapi("Thread");

const ThreadPage = z
  .object({
    items: z.array(Thread),
    next_page: z.string().nullable().openapi({
      description: "The page_token of the next page, `null` on the last page.",
    }),
  })
  .openapi("ThreadPage");

export const cursorDescription =
  "Where to go on from: send it as `after` to read only what was written since. It moves past the last Message returned, and stays where it was when none is.";

const MessagePage = z
  .object({
    items: z.array(Message),
    cursor: z.string().openapi({ description: cursorDescription }),
    more: z.boolean().openapi({
      description: "Whether more Messages follow the cursor already: read again from it.",
    }),
  })
  .openapi("MessagePage");

const ThreadWithMessages = Thread.extend({
  items: z.array(Message).openapi({ description: "Its Messages after `after`, oldest first." }),
  cursor: z.string().openapi({ description: cursorDescription }),
  more: z.boolean().openapi({
    description: "Whether more of its Messages follow the cursor already: read again from it.",
  }),
}).openapi("ThreadWithMessages");

const CreatedDiscussion = Thread.extend({ message: Message }).openapi("CreatedDiscussion");

export const projectParams = z.object({
  project_id: z.string().openapi({ example: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
});

const threadParams = projectParams.extend({
  thread_id: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
});

const messageParams = projectParams.extend({
  message_id: z.string().openapi({ example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
});

const readQuery = z.object({
  after: z.string().optional().openapi({
    description:
      "The cursor of your previous read of this Project; left out to read from the start.",
  }),
  limit: z.coerce.number().int().min(1).max(100).default(50).openapi({
    description: "How many Messages to return, 50 if left out, 100 at most.",
  }),
  fields: fieldsParameter,
});

/** The query of a read of one Thread: besides the cursor, one type, and the order (ADR-0023). */
const threadReadQuery = readQuery.extend({
  type: MessageType.optional().openapi({
    description: "Only the Messages of this type, such as `progress` or `handoff`.",
  }),
  order: z.enum(["oldest_first", "latest_first"]).default("oldest_first").openapi({
    description:
      "`oldest_first`, the default, reads on from `after`. `latest_first` reads from the Thread's end: the latest `limit` Messages after `after`, the latest first, with `more` telling whether earlier ones were left out.",
  }),
});

export const security = [{ bearer: [], session: [] }];

export const discussionCreate = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/discussions",
  operationId: "discussion_create",
  summary: "Open a Discussion",
  description:
    "Opens a Discussion, a Thread that explores an open question, with a title and a first Message. You need write access to the Project.",
  tags: ["thread"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: projectParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: NewDiscussion } } },
  },
  responses: {
    201: {
      description: "The Discussion, with its first Message.",
      content: { "application/json": { schema: CreatedDiscussion } },
    },
    ...errorResponses,
  },
});

export const threadList = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/threads",
  operationId: "thread_list",
  summary: "List the Threads of a Project",
  description: "Lists the Threads of a Project you may reach, oldest first.",
  tags: ["thread"],
  security,
  middleware: [asReader] as const,
  request: {
    params: projectParams,
    query: z.object({
      page_token: z.string().optional().openapi({
        description: "The next_page of the previous answer; left out for the first page.",
      }),
      limit: z.coerce.number().int().min(1).max(100).default(20).openapi({
        description: "How many Threads a page holds, 20 if left out, 100 at most.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of the Threads.",
      content: { "application/json": { schema: ThreadPage } },
    },
    ...errorResponses,
  },
});

export const threadGet = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/threads/{thread_id}",
  operationId: "thread_get",
  summary: "Read a Thread",
  description:
    "Returns a Thread and its Messages in the order they were written: from the start, or only those written since the cursor `after` of a previous read of the Project. Keep the cursor of the answer to go on from there next time. A Message corrected by another is marked `superseded_by`; one deleted has lost its content and says who deleted it. Read only one type of Message with `type`, and from the Thread's end with `order=latest_first`.",
  tags: ["thread"],
  security,
  middleware: [asReader] as const,
  request: { params: threadParams, query: threadReadQuery },
  responses: {
    200: {
      description: "The Thread and its Messages after the cursor.",
      content: { "application/json": { schema: ThreadWithMessages } },
    },
    ...errorResponses,
  },
});

export const messageCreate = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/threads/{thread_id}/messages",
  operationId: "message_create",
  summary: "Write a Message in a Thread",
  description:
    "Writes a typed Message in a Thread. A Message is never edited: to correct one of yours, write a new one that supersedes it. You need write access to the Project. In a Task whose Lease your Session held and let lapse, the answer carries `lease_lapsed_at`: the Message is written, but you no longer hold the Task.",
  tags: ["message"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: threadParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: NewMessage } } },
  },
  responses: {
    201: {
      description: "The Message, written.",
      content: { "application/json": { schema: WrittenMessage } },
    },
    ...errorResponses,
  },
});

export const messageRead = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/messages",
  operationId: "message_read",
  summary: "Read what was written in a Project",
  description:
    "Returns the Messages of every Thread of a Project in the order they were written: from the start, or only those written since the cursor `after` of a previous read. Keep the cursor of the answer to go on from there next time; a cursor never skips or repeats a Message, even while others write.",
  tags: ["message"],
  security,
  middleware: [authenticate, withSession] as const,
  request: { params: projectParams, query: readQuery },
  responses: {
    200: {
      description: "The Messages after the cursor.",
      content: { "application/json": { schema: MessagePage } },
    },
    ...errorResponses,
  },
});

export const messageDelete = createRoute({
  method: "delete",
  path: "/v1/projects/{project_id}/messages/{message_id}",
  operationId: "message_delete",
  summary: "Delete the content of a Message",
  description:
    "Deletes the body and the Links of a Message of yours, such as a secret posted by mistake. The Message stays in its Thread with a trace of who deleted it and when.",
  tags: ["message"],
  security,
  middleware: [asWriter] as const,
  request: { params: messageParams, headers: idempotencyHeaders },
  responses: {
    200: {
      description: "The Message, with its content deleted.",
      content: { "application/json": { schema: Message } },
    },
    ...errorResponses,
  },
});

/** A cursor: the position of a Message in its Project, encoded so that nobody depends on it. */
export function cursorOf(projectId: string, position: number): string {
  return btoa(`${projectId}:${position}`)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** The position a cursor of the Project `projectId` points at; `undefined` if it is not one. */
export function positionOf(projectId: string, cursor: string): number | undefined {
  try {
    const decoded = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const [project, at] = decoded.split(":");
    const position = Number(at);
    return project === projectId && Number.isSafeInteger(position) && position >= 0
      ? position
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A Message as a reader sees it: compact, with what its Author is to the reader, plus the fields
 * asked for.
 */
export function renderMessage(
  record: MessageRecord,
  standings: Standings,
  fields: ReadonlySet<ExtraField> = new Set(),
): z.infer<typeof Message> {
  const author = standings(record.authorId);
  const shown: z.infer<typeof Message> = {
    id: record.id,
    thread_id: record.threadId,
    type: record.type,
    author_id: record.authorId,
    author_kind: author.kind,
    author_standing: author.standing,
    ...authorDeleted(author),
    created_at: iso(record.createdAt),
  };
  if (record.body !== undefined) {
    shown.body = record.body;
  }
  if (record.verified !== undefined) {
    shown.verified = record.verified;
  }
  if (record.verdict !== undefined) {
    shown.verdict = record.verdict;
  }
  if (record.supersedes !== undefined) {
    shown.supersedes = record.supersedes;
  }
  if (record.supersededBy !== undefined) {
    shown.superseded_by = record.supersededBy;
  }
  if (record.deleted !== undefined) {
    shown.deleted_by = record.deleted.by;
    shown.deleted_at = iso(record.deleted.at);
  }
  if (fields.has("links") && record.links !== undefined) {
    shown.links = [...record.links];
  }
  if (fields.has("to")) {
    shown.to = [...record.to];
  }
  if (fields.has("ack_required")) {
    shown.ack_required = record.ackRequired;
  }
  if (fields.has("acknowledged_by")) {
    shown.acknowledged_by = record.acknowledgedBy.map(({ id, at }) => {
      const seen = standings(id);
      return { id, kind: seen.kind, standing: seen.standing, at: iso(at) };
    });
  }
  // A deleted Author has no handle any more, even before the job clears it from storage.
  if (fields.has("author_handle") && record.authorHandle !== undefined && author.deleted !== true) {
    shown.author_handle = record.authorHandle;
  }
  if (record.repliesTo !== undefined) {
    shown.replies_to = record.repliesTo;
  }
  if (record.answeredBy !== undefined) {
    shown.answered_by = record.answeredBy;
  }
  if (record.dismissed !== undefined) {
    shown.dismissed_by = record.dismissed.by;
    shown.dismissed_at = iso(record.dismissed.at);
  }
  return shown;
}

/** A Thread as a reader sees it, with what its Author is to the reader. */
export function renderThread(record: ThreadRecord, standings: Standings): z.infer<typeof Thread> {
  const author = standings(record.authorId);
  return {
    id: record.id,
    kind: record.kind,
    title: record.title,
    author_id: record.authorId,
    author_kind: author.kind,
    author_standing: author.standing,
    ...authorDeleted(author),
    created_at: iso(record.createdAt),
    message_count: record.messageCount,
    last_message_at: iso(record.lastMessageAt),
  };
}

function fieldsOf(fields: string | undefined): Set<ExtraField> {
  return new Set(
    (fields?.split(",") ?? []).filter((field): field is ExtraField =>
      (extraFields as ReadonlyArray<string>).includes(field),
    ),
  );
}

/** An error to answer, with its status. */
export interface Refused {
  readonly error: ApiError;
  readonly status: 403 | 404 | 409 | 410 | 422 | 429;
  readonly headers?: Record<string, string>;
}

/**
 * What a write was refused for, as the API answers it to the reader of `found`: a refusal that
 * names an Agent, the holder of a Lease, says what it is to them (ADR-0008).
 */
export async function refusalTo(found: ProjectCall, refused: WriteRefusal): Promise<Refused> {
  if (refused.code !== "lease_held") {
    return refusal(refused);
  }
  const standings = await found.standings([refused.holder.agentId]);
  return { error: leaseHeld(refused.holder, standings(refused.holder.agentId)), status: 409 };
}

/** What a write was refused for, as the API answers it. */
export function refusal(refused: WriteRefusal): Refused {
  switch (refused.code) {
    case "thread_not_found":
      return { error: threadNotFound(), status: 404 };
    case "message_not_found":
      return { error: messageNotFound(), status: 404 };
    case "not_author":
      return { error: notAuthor(), status: 403 };
    case "message_superseded":
      return { error: messageSuperseded(refused.by), status: 409 };
    case "message_deleted":
      return { error: messageDeleted(), status: 409 };
    case "not_addressed":
      return { error: notAddressed(), status: 403 };
    case "holder_not_found":
      return { error: holderNotFound(refused.taskId), status: 422 };
    case "idempotency_key_reused":
      return { error: idempotencyKeyReused(), status: 422 };
    case "quota_exceeded":
      return {
        error: quotaExceeded(
          refused.scope,
          refused.limit,
          refused.retryAt,
          refused.byOwner,
          refused.writes,
        ),
        status: 429,
        headers: { "retry-after": retryAfterSeconds(refused.retryAt, Date.now()) },
      };
    case "task_not_found":
      return { error: taskNotFound(), status: 404 };
    case "session_ended":
      return { error: sessionEnded(), status: 410 };
    case "lease_not_held":
      return { error: leaseNotHeld(), status: 409 };
    case "lease_held":
      // Without a reader the holder is named without its Standing: `refusalTo` adds it.
      return { error: leaseHeld(refused.holder), status: 409 };
    case "task_waiting":
      return { error: taskWaiting(refused.on), status: 409 };
    case "no_ready_task":
      return { error: noReadyTask(), status: 404 };
    case "task_closed":
      return { error: taskClosed(refused.state), status: 409 };
    case "evidence_required":
      return { error: evidenceRequired(), status: 422 };
    case "task_not_in_review":
      return { error: taskNotInReview(refused.state), status: 409 };
    case "message_type_reserved":
      return { error: messageTypeReserved(refused.type), status: 422 };
    case "call_for_help_standing":
      return { error: callForHelpStanding(refused.id), status: 409 };
    case "not_allowed":
      return { error: notAllowed(refused.reason), status: 403 };
    case "dependency_cycle":
      return { error: dependencyCycle(refused.path), status: 409 };
    case "too_many_dependencies":
      return { error: tooManyDependencies(refused.max), status: 422 };
    case "gate_refused":
      return { error: gateRefused(refused.id, refused.reason), status: 422 };
    case "not_maintainer":
      return { error: notMaintainer(), status: 403 };
    case "brief_entry_not_found":
      return { error: briefEntryNotFound(), status: 404 };
    case "not_pinnable":
      return { error: notPinnable(refused.type), status: 422 };
    case "message_pinned":
      return { error: messagePinned(refused.entry), status: 409 };
    case "brief_full":
      return { error: briefFull(refused.max), status: 409 };
    case "not_reviewer":
      return { error: notReviewer(refused.reviewers), status: 403 };
    case "not_independent":
      return { error: notIndependent(refused.independence), status: 403 };
    case "addressee_not_reviewer":
      return { error: addresseeNotReviewer(refused.addressees), status: 422 };
    case "review_policy_unmet":
      return { error: reviewPolicyUnmet(refused.reason), status: 422 };
    case "type_by_operation":
      return { error: typeByOperation(refused.type), status: 422 };
    case "type_not_in_discussion":
      return { error: typeNotInDiscussion(refused.type), status: 422 };
    case "ack_without_addressees":
      return { error: ackWithoutAddressees(), status: 422 };
    case "reply_not_in_thread":
      return { error: replyNotInThread(), status: 422 };
    case "link_not_in_project":
      return { error: linkNotInProject(refused.id), status: 422 };
    case "not_proposal":
      return { error: notProposal(), status: 409 };
    case "not_owner_maintainer":
      return { error: maintainersForOwners(), status: 403 };
    case "maintainer_not_member":
      return { error: maintainerNotMember(refused.id), status: 422 };
    case "maintainer_not_found":
      return { error: maintainerNotFound(refused.id), status: 404 };
    case "last_owner_maintainer":
      return { error: lastOwnerMaintainer(), status: 409 };
  }
}

/** What a call in a Project needs to show what it read or wrote. */
export interface ProjectCall {
  readonly object: ProjectHandle;
  /** What Authors are to the caller in the Project (ADR-0008). */
  readonly standings: (authorIds: ReadonlyArray<string>) => Promise<Standings>;
}

/** What a call needs to read in a Project. */
export interface ReadingProject extends ProjectCall {
  readonly reached: ReachedProject;
}

/** What a call of an Agent needs to read in a Project. */
export interface InProject extends ReadingProject {
  readonly agent: Agent;
}

/**
 * What a call needs to write in a Project: its handle, whose writes check who writes under the
 * lock of the Project (#268), and who the Author is. The standings follow the Project as the
 * write read it: ask them once a write went through the handle.
 */
export interface WritingProject extends ProjectCall {
  readonly author: Author;
  /** Whether an Owner writes, themself, rather than an Agent. */
  readonly byOwner: boolean;
}

/** What a call of an Agent needs to write in a Project. */
export interface AgentWriting extends WritingProject {
  readonly agent: Agent;
}

/** The refusal of a write in a Project that the edge knows before reading the Project. */
type EdgeRefusal = { error: ApiError; status: 403 | 404 };

/** The refusal of a write in the Project, by the write, that the caller may only read it (#268). */
export const readOnlyRefusal = (): ApiError =>
  insufficientScope("Your Owner let you read this Project, not write in it.");

function projectObject(env: Env, reached: ReachedProject): ProjectHandle {
  return env.STORES.projects.of(reached.project.id);
}

/**
 * The handle of the Project `id` for a writer, and the standings that follow the Project as its
 * write read it under the lock (#268). `reader` is whose standings they are.
 */
function writerHandle(
  env: Env,
  id: string,
  writing: Omit<Writing, "admitted">,
  reader: Parameters<typeof standingsFor>[1],
): ProjectCall {
  let written: ProjectRecord | undefined;
  return {
    object: env.STORES.projects.of(id, {
      ...writing,
      admitted: (project) => {
        written = project;
      },
    }),
    standings: (authorIds) => {
      if (written === undefined) {
        throw new Error(`The standings in the Project ${id} were asked before its write.`);
      }
      return standingsFor(env, reader, written, authorIds);
    },
  };
}

/**
 * The Project `id`, if the caller may write in it, and its handle; otherwise the error to answer.
 * It reads no Project: each write through the handle reads it under its lock, checks there that
 * the caller may reach it, which answers it as not found otherwise, and write in it, and records
 * the call as an activity of its Session in the Project (#268).
 */
export async function agentWriting(
  env: Env,
  caller: Caller,
  session: SessionRecord,
  id: string,
): Promise<AgentWriting | EdgeRefusal> {
  const claimed = await claimedCaller(env, caller);
  if (claimed === undefined) {
    return { error: notClaimed(), status: 403 };
  }
  if (!projectId.safeParse(id).success) {
    return { error: projectNotFound(), status: 404 };
  }
  const { agent } = claimed;
  const call = writerHandle(
    env,
    id,
    {
      ownerId: agent.ownerId,
      access: (project) => accessTo(agent.scope, project),
      inSession: { identityId: sessionIdentity(caller), session, agent },
    },
    agent,
  );
  return { ...call, agent, author: authorOf(agent, session), byOwner: false };
}

/**
 * The Project `id`, if the caller may read it, and its object; otherwise the error to answer. A
 * Project the caller may not reach at all is answered as not found. The call is recorded as an
 * activity of its Session in the Project.
 */
export async function inProject(
  env: Env,
  caller: Caller,
  session: SessionRecord,
  id: string,
  now: number,
): Promise<InProject | EdgeRefusal> {
  const claimed = await claimedCaller(env, caller);
  if (claimed === undefined) {
    return { error: projectNotFound(), status: 404 };
  }
  const reached = projectId.safeParse(id).success
    ? await projectForAgent(claimed.home, claimed.agent, id, now, session)
    : undefined;
  if (reached === undefined) {
    return { error: projectNotFound(), status: 404 };
  }
  if (!reached.recorded) {
    await recordInProject(env, caller, session, claimed.agent, reached.project.id, now);
  }
  return {
    agent: claimed.agent,
    reached,
    object: projectObject(env, reached),
    standings: (authorIds) => standingsFor(env, claimed.agent, reached.project, authorIds),
  };
}

/**
 * The Project `id`, if the reader may read it, and its object; otherwise the error to answer. An
 * Agent reads as `inProject` lets it; an Owner reads the Projects of the Workspaces they belong to,
 * and the Authors' Standing is computed towards them.
 */
export async function readingProject(
  env: Env,
  reader: Reader,
  id: string,
  now: number,
): Promise<ReadingProject | { error: ApiError; status: 403 | 404 }> {
  if (reader.kind === "agent") {
    return inProject(env, reader.caller, reader.session, id, now);
  }
  const reached = projectId.safeParse(id).success
    ? await projectForOwner(env.STORES, reader.ownerId, id)
    : undefined;
  if (reached === undefined) {
    return { error: projectNotFound(), status: 404 };
  }
  const self = { id: reader.ownerId, ownerId: reader.ownerId };
  return {
    reached,
    object: projectObject(env, reached),
    standings: (authorIds) => standingsFor(env, self, reached.project, authorIds),
  };
}

/**
 * The handle of the Project `id` for the writer, and who the Author is; otherwise the error to
 * answer. An Agent writes as `agentWriting` lets it, in its Session. An Owner writes in every
 * Project of the Workspaces they belong to, with access of their own that no scope narrows, as
 * themself and in no Session (docs/spec.md, user stories 68 and 69). Each write checks it under
 * the lock of the Project (#268).
 */
export async function writingProject(
  env: Env,
  writer: Reader,
  id: string,
): Promise<WritingProject | EdgeRefusal> {
  if (writer.kind === "agent") {
    return agentWriting(env, writer.caller, writer.session, id);
  }
  if (!projectId.safeParse(id).success) {
    return { error: projectNotFound(), status: 404 };
  }
  const { ownerId } = writer;
  const call = writerHandle(env, id, { ownerId, access: () => "write" }, { id: ownerId, ownerId });
  return {
    ...call,
    author: { id: ownerId, ownerId, handle: undefined, sessionId: undefined },
    byOwner: true,
  };
}

/** The types of Message an Owner writes: what a person says, not an Agent's work on a Task. */
const ownerTypes: ReadonlySet<MessageContent["type"]> = new Set([
  "note",
  "question",
  "finding",
  "decision",
]);

/**
 * The refusal of a new Message for its type, if any: a type an Owner does not write, if `found`
 * is an Owner's write, or a `progress` Message without a Link to what shows it.
 */
function typeRefused(
  found: WritingProject,
  content: { type: MessageContent["type"]; links: MessageContent["links"] },
) {
  if (found.byOwner && !ownerTypes.has(content.type)) {
    return typeNotForOwners(content.type);
  }
  return content.type === "progress" && content.links.length === 0
    ? progressLinkRequired()
    : undefined;
}

/** A Message a call in a Project wrote or changed, as its caller sees it. */
export async function renderWritten(
  found: ProjectCall,
  record: MessageRecord,
): Promise<z.infer<typeof Message>> {
  return renderMessage(record, await standingsIn(found, [record]));
}

/**
 * What the Authors of `records` are to the caller of a call in a Project (ADR-0008), those who
 * acknowledged the Messages among them, and the holders of the Leases of the Tasks among them.
 */
export function standingsIn(
  found: ProjectCall,
  records: ReadonlyArray<{
    readonly authorId: string;
    readonly acknowledgedBy?: ReadonlyArray<{ readonly id: string }>;
    readonly lease?: { readonly agentId: string } | undefined;
  }>,
): Promise<Standings> {
  return found.standings(
    records.flatMap((record) => [
      record.authorId,
      ...(record.acknowledgedBy ?? []).map(({ id }) => id),
      ...(record.lease === undefined ? [] : [record.lease.agentId]),
    ]),
  );
}

/** The content of a new Message, from its request. */
export function contentOf(body: {
  type: MessageContent["type"];
  body: string;
  links: MessageContent["links"];
  to: ReadonlyArray<string>;
  ack_required: boolean;
  verified?: string | undefined;
}): MessageContent {
  return {
    verified: body.verified,
    type: body.type,
    body: body.body,
    links: body.links,
    to: [...new Set(body.to)],
    ackRequired: body.ack_required,
  };
}

/** The calling Agent as the Writer of a write, whose quotas it counts against. */
export function writerOf(agent: Agent): Writer {
  return { id: agent.id, ownerId: agent.ownerId };
}

/** The Author of a write: the calling Agent, from its Session. */
export function authorOf(agent: Agent, session: SessionRecord) {
  return { id: agent.id, ownerId: agent.ownerId, handle: agent.handle, sessionId: session.id };
}

export function registerThreads(api: Api): void {
  api.openapi(discussionCreate, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const reserved = typeRefused(found, body);
    if (reserved !== undefined) {
      return c.json(reserved, 422);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "discussion_create",
      id,
      body,
    ]);
    const written = await found.object.openDiscussion(
      {
        threadId: newId("thr", now),
        messageId: newId("msg", now),
        title: body.title,
        content: contentOf(body),
      },
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    const standings = await standingsIn(found, [written.ok.thread, written.ok.message]);
    return c.json(
      {
        ...renderThread(written.ok.thread, standings),
        message: renderMessage(written.ok.message, standings),
      },
      201,
    );
  });

  api.openapi(threadList, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const { page_token: token, limit } = c.req.valid("query");
    const after = token === undefined ? undefined : afterOf(token, threadId);
    if (token !== undefined && after === undefined) {
      return c.json(invalidPageToken(), 400);
    }
    const found = await readingProject(c.env, c.get("reader"), id, Date.now());
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const page = await found.object.threads({ after, limit });
    const last = page.items.at(-1)?.id;
    const standings = await standingsIn(found, page.items);
    return c.json(
      {
        items: page.items.map((item) => renderThread(item, standings)),
        next_page: page.more && last !== undefined ? pageToken(last) : null,
      },
      200,
    );
  });

  api.openapi(threadGet, async (c) => {
    const { project_id: id, thread_id: thread } = c.req.valid("param");
    const { after: cursor, limit, fields, type, order } = c.req.valid("query");
    const after = cursor === undefined ? 0 : positionOf(id, cursor);
    if (after === undefined) {
      return c.json(invalidCursor(), 400);
    }
    const found = await readingProject(c.env, c.get("reader"), id, Date.now());
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const latestFirst = order === "latest_first";
    const read = threadId.safeParse(thread).success
      ? await found.object.threadWithMessages(thread, { after, limit, type, latestFirst })
      : undefined;
    if (read === undefined) {
      return c.json(threadNotFound(), 404);
    }
    const { thread: record, page } = read;
    const shown = fieldsOf(fields);
    const standings = await standingsIn(found, [record, ...page.items]);
    return c.json(
      {
        ...renderThread(record, standings),
        items: page.items.map((item) => renderMessage(item, standings, shown)),
        cursor: cursorOf(id, page.cursor),
        more: page.more,
      },
      200,
    );
  });

  api.openapi(messageCreate, async (c) => {
    const { project_id: id, thread_id: thread } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!threadId.safeParse(thread).success) {
      return c.json(threadNotFound(), 404);
    }
    const reserved = typeRefused(found, body);
    if (reserved !== undefined) {
      return c.json(reserved, 422);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "message_create",
      id,
      thread,
      body,
    ]);
    const written = await found.object.writeMessage(
      {
        threadId: thread,
        messageId: newId("msg", now),
        content: contentOf(body),
        supersedes: body.supersedes,
        repliesTo: body.replies_to,
      },
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    // A Session that writes in a Task whose Lease it let lapse is told so (#182).
    const session = found.author.sessionId;
    const lapsedAt =
      session === undefined ? undefined : await found.object.leaseLapsedAt(thread, session, now);
    const shown = await renderWritten(found, written.ok);
    return c.json(
      lapsedAt === undefined
        ? shown
        : { ...shown, lease_lapsed_at: new Date(lapsedAt).toISOString() },
      201,
    );
  });

  api.openapi(messageRead, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const { after: cursor, limit, fields } = c.req.valid("query");
    const after = cursor === undefined ? 0 : positionOf(id, cursor);
    if (after === undefined) {
      return c.json(invalidCursor(), 400);
    }
    const found = await inProject(c.env, c.get("caller"), c.get("session"), id, Date.now());
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const page = await found.object.messages({ after, limit });
    const shown = fieldsOf(fields);
    const standings = await standingsIn(found, page.items);
    return c.json(
      {
        items: page.items.map((item) => renderMessage(item, standings, shown)),
        cursor: cursorOf(id, page.cursor),
        more: page.more,
      },
      200,
    );
  });

  api.openapi(messageDelete, async (c) => {
    const { project_id: id, message_id: message } = c.req.valid("param");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!messageId.safeParse(message).success) {
      return c.json(messageNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "message_delete",
      id,
      message,
    ]);
    const written = await found.object.deleteMessage(message, found.author, now, idempotency);
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderWritten(found, written.ok), 200);
  });
}
