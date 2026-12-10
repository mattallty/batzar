import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import {
  briefEntryNotFound,
  deletedNotPinnable,
  errorResponses,
  invalidPageToken,
  messageNotFound,
  notOnThisDeployment,
  supersededNotPinnable,
} from "../errors.ts";
import { asReader, asWriter } from "../identity/reader.ts";
import { idempotencyHeaders, idempotencyOf } from "../idempotency.ts";
import { newId } from "../ids.ts";
import { maxBriefEntries, maxEntryBody, pinnableTypes } from "./brief.ts";
import type { BriefEntryRecord } from "./brief.ts";
import {
  AuthorKind,
  AuthorStanding,
  PartyKind,
  PartyStanding,
  AuthorDeleted,
  authorDeleted,
} from "./standing.ts";
import type { Standings } from "./standing.ts";
import { afterOf, pageToken } from "./routes.ts";
import {
  iso,
  Message,
  messageId,
  messagesThatAct,
  projectParams,
  refusal,
  renderMessage,
  readingProject,
  renderWritten,
  standingsIn,
  security,
  writingProject,
} from "./thread-routes.ts";
import type { ReadingProject, Refused } from "./thread-routes.ts";
import type { WriteRefusal } from "./threads.ts";

/**
 * The Brief (ADR-0007): the pinned decisions and facts of a Project, read first by anyone joining
 * the work. Members propose by writing `decision` and `finding` Messages; Maintainers pin them,
 * replace entries and unpin them, so that the Brief has one writer.
 */

const entryId = z.string().regex(/^brf_[0-9A-HJKMNP-TV-Z]{26}$/);

export const BriefEntry = z
  .object({
    id: z.string().openapi({ example: "brf_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    message_id: z.string().openapi({
      description: "The Message it came from: read its Thread to see why.",
      example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    }),
    thread_id: z.string().openapi({
      description: "The Thread of that Message.",
      example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    }),
    type: z.enum(pinnableTypes).openapi({
      description: "`decision`: what was decided. `finding`: a fact that was learnt.",
    }),
    author_id: z.string().openapi({ description: "Who wrote the Message." }),
    author_kind: AuthorKind,
    author_standing: AuthorStanding,
    author_deleted: AuthorDeleted,
    body: z
      .string()
      .optional()
      .openapi({
        description: `What the Message says, its first ${maxEntryBody} characters at most. Absent if its Author deleted its content since.`,
      }),
    truncated: z.boolean().optional().openapi({
      description: "`true` when the body was cut: read the whole Message in its Thread.",
    }),
    pinned_by: z.string().openapi({ description: "The Maintainer who pinned it." }),
    pinned_by_kind: PartyKind,
    pinned_by_standing: PartyStanding.openapi({
      description: "What the Maintainer who pinned it is to you, as an Author's Standing is.",
    }),
    pinned_at: z.string().openapi({ example: "2026-12-07T08:00:00.000Z" }),
    replaces: z.string().optional().openapi({
      description: "The entry it replaced, if it replaced one.",
    }),
    superseded_by: z.string().optional().openapi({
      description:
        "The Message that corrects the pinned one, if its Author wrote one since: a Maintainer may replace the entry with it.",
    }),
    deleted_at: z.string().optional().openapi({
      description: "When the Author deleted the content of the Message, if they did.",
    }),
    ended_at: z.string().optional().openapi({
      description: "When it left the Brief, replaced or unpinned. Absent while it stands.",
    }),
    ended_by: z.string().optional().openapi({
      description: "The Maintainer who replaced or unpinned it, if one did.",
    }),
    replaced_by: z.string().optional().openapi({
      description: "The entry that replaced it, if one did.",
    }),
  })
  .openapi("BriefEntry");

const BriefView = z
  .object({
    entries: z.array(BriefEntry).openapi({
      description: `The current entries, in a stable order: where each was first pinned, kept when it is replaced. At most ${maxBriefEntries}.`,
    }),
  })
  .openapi("Brief");

const ProposalPage = z
  .object({
    items: z.array(Message),
    next_page: z.string().nullable().openapi({
      description: "The page_token of the next page, `null` on the last page.",
    }),
  })
  .openapi("ProposalPage");

const pinRequest = z
  .object({
    message_id: z
      .string()
      .refine((id) => messageId.safeParse(id).success, "A Message identifier (msg_…).")
      .openapi({
        description:
          "A `decision` or `finding` Message of the Project, neither superseded nor deleted.",
        example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
      }),
  })
  .openapi("BriefPin");

const entryParams = projectParams.extend({
  entry_id: z.string().openapi({ example: "brf_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
});

export const briefGet = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/brief",
  operationId: "brief_get",
  summary: "Read the Brief of a Project",
  description:
    "Returns the Brief of a Project you may read: its pinned decisions and facts, in a stable order, each with the Message it came from. Read it first, before acting in the Project.",
  tags: ["brief"],
  security,
  middleware: [asReader] as const,
  request: { params: projectParams },
  responses: {
    200: {
      description: "The current entries of the Brief.",
      content: { "application/json": { schema: BriefView } },
    },
    ...errorResponses,
  },
});

export const briefPin = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/brief",
  operationId: "brief_pin",
  summary: "Pin a decision or a finding to the Brief",
  description: `Pins a \`decision\` or \`finding\` Message to the end of the Brief. Only a Maintainer of the Project may; anyone else proposes by writing such a Message. The Brief holds at most ${maxBriefEntries} entries.`,
  tags: ["brief"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: projectParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: pinRequest } } },
  },
  responses: {
    201: {
      description: "The new entry of the Brief.",
      content: { "application/json": { schema: BriefEntry } },
    },
    ...errorResponses,
  },
});

export const briefReplace = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/brief/{entry_id}/replace",
  operationId: "brief_replace",
  summary: "Replace an entry of the Brief",
  description:
    "Replaces an entry of the Brief with another `decision` or `finding` Message, such as the one that supersedes it. The new entry takes its place in the Brief's order; the old one is never edited, and says what replaced it. Only a Maintainer of the Project may.",
  tags: ["brief"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: entryParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: pinRequest } } },
  },
  responses: {
    200: {
      description: "The new entry, in the place of the old one.",
      content: { "application/json": { schema: BriefEntry } },
    },
    ...errorResponses,
  },
});

export const briefUnpin = createRoute({
  method: "delete",
  path: "/v1/projects/{project_id}/brief/{entry_id}",
  operationId: "brief_unpin",
  summary: "Unpin an entry of the Brief",
  description:
    "Takes an entry out of the Brief, once it no longer holds. Its Message stays in its Thread. Only a Maintainer of the Project may.",
  tags: ["brief"],
  security,
  middleware: [asWriter] as const,
  request: { params: entryParams, headers: idempotencyHeaders },
  responses: {
    200: {
      description: "The entry, out of the Brief.",
      content: { "application/json": { schema: BriefEntry } },
    },
    ...errorResponses,
  },
});

export const proposalList = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/proposals",
  operationId: "proposal_list",
  summary: "List the proposals for the Brief",
  description:
    "Lists the `decision` and `finding` Messages of a Project that were never pinned to its Brief, neither superseded nor deleted, oldest first: what a Maintainer has yet to pin or leave out.",
  tags: ["brief"],
  security,
  middleware: [asReader] as const,
  request: {
    params: projectParams,
    query: z.object({
      page_token: z.string().optional().openapi({
        description: "The next_page of the previous answer; left out for the first page.",
      }),
      limit: z.coerce.number().int().min(1).max(100).default(20).openapi({
        description: "How many proposals a page holds, 20 if left out, 100 at most.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of the proposals.",
      content: { "application/json": { schema: ProposalPage } },
    },
    ...errorResponses,
  },
});

export const proposalDismiss = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/proposals/{message_id}/dismiss",
  operationId: "proposal_dismiss",
  summary: "Dismiss a proposal for the Brief",
  description:
    "Judges a proposal for the Brief without pinning it: the `decision` or `finding` Message leaves the list of proposals for good, and shows who dismissed it. Only a Maintainer of the Project may. Dismissing it again changes nothing.",
  tags: ["brief"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: projectParams.extend({
      message_id: z.string().openapi({ example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    }),
    headers: idempotencyHeaders,
  },
  responses: {
    200: {
      description: "The Message, dismissed.",
      content: { "application/json": { schema: Message } },
    },
    ...errorResponses,
  },
});

/** What the Authors of `entries` and the Maintainers who pinned them are to the reader. */
export function entryStandings(
  found: ReadingProject,
  entries: ReadonlyArray<BriefEntryRecord>,
): Promise<Standings> {
  return standingsIn(found, [
    ...entries.map(({ message }) => message),
    ...entries.map(({ pinnedBy }) => ({ authorId: pinnedBy })),
  ]);
}

/** An entry of the Brief as a reader sees it: compact, with the Message it came from. */
export function renderEntry(
  record: BriefEntryRecord,
  standings: Standings,
): z.infer<typeof BriefEntry> {
  const { message } = record;
  const type = pinnableTypes.find((pinnable) => pinnable === message.type);
  if (type === undefined) {
    throw new Error(`The Brief entry ${record.id} holds a ${message.type} Message.`);
  }
  const author = standings(message.authorId);
  const pinner = standings(record.pinnedBy);
  const shown: z.infer<typeof BriefEntry> = {
    id: record.id,
    message_id: message.id,
    thread_id: message.threadId,
    type,
    author_id: message.authorId,
    author_kind: author.kind,
    author_standing: author.standing,
    ...authorDeleted(author),
    pinned_by: record.pinnedBy,
    pinned_by_kind: pinner.kind,
    pinned_by_standing: pinner.standing,
    pinned_at: iso(record.pinnedAt),
  };
  if (message.body !== undefined) {
    // By characters, never inside one: a body is cut between code points.
    const characters = Array.from(message.body);
    shown.body = characters.slice(0, maxEntryBody).join("");
    if (characters.length > maxEntryBody) {
      shown.truncated = true;
    }
  }
  if (record.replaces !== undefined) {
    shown.replaces = record.replaces;
  }
  if (message.supersededBy !== undefined) {
    shown.superseded_by = message.supersededBy;
  }
  if (message.deleted !== undefined) {
    shown.deleted_at = iso(message.deleted.at);
  }
  if (record.ended !== undefined) {
    shown.ended_at = iso(record.ended.at);
    shown.ended_by = record.ended.by;
    if (record.ended.replacedBy !== undefined) {
      shown.replaced_by = record.ended.replacedBy;
    }
  }
  return shown;
}

/** What a write on the Brief was refused for, as the API answers it. */
function briefRefusal(refused: WriteRefusal): Refused {
  switch (refused.code) {
    case "message_superseded":
      return { error: supersededNotPinnable(refused.by), status: 409 };
    case "message_deleted":
      return { error: deletedNotPinnable(), status: 409 };
    default:
      return refusal(refused);
  }
}

export function registerBrief(api: Api): void {
  api.openapi(briefGet, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const found = await readingProject(c.env, c.get("reader"), id, Date.now());
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const entries = await found.object.brief();
    const standings = await entryStandings(found, entries);
    return c.json({ entries: entries.map((entry) => renderEntry(entry, standings)) }, 200);
  });

  api.openapi(briefPin, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "brief_pin",
      id,
      body,
    ]);
    const written = await found.object.pinToBrief(
      { entryId: newId("brf", now), messageId: body.message_id },
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = briefRefusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(renderEntry(written.ok, await entryStandings(found, [written.ok])), 201);
  });

  api.openapi(briefReplace, async (c) => {
    const { project_id: id, entry_id: entry } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!entryId.safeParse(entry).success) {
      return c.json(briefEntryNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "brief_replace",
      id,
      entry,
      body,
    ]);
    const written = await found.object.replaceBriefEntry(
      entry,
      { entryId: newId("brf", now), messageId: body.message_id },
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = briefRefusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(renderEntry(written.ok, await entryStandings(found, [written.ok])), 200);
  });

  api.openapi(briefUnpin, async (c) => {
    const { project_id: id, entry_id: entry } = c.req.valid("param");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!entryId.safeParse(entry).success) {
      return c.json(briefEntryNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "brief_unpin",
      id,
      entry,
    ]);
    const written = await found.object.unpinFromBrief(entry, found.author, now, idempotency);
    if ("error" in written) {
      const refused = briefRefusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(renderEntry(written.ok, await entryStandings(found, [written.ok])), 200);
  });

  api.openapi(proposalList, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const { page_token: token, limit } = c.req.valid("query");
    const after = token === undefined ? undefined : afterOf(token, messageId);
    if (token !== undefined && after === undefined) {
      return c.json(invalidPageToken(), 400);
    }
    const found = await readingProject(c.env, c.get("reader"), id, Date.now());
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const page = await found.object.proposals({ after, limit });
    if (page === undefined) {
      return c.json(invalidPageToken(), 400);
    }
    const last = page.items.at(-1)?.id;
    const standings = await standingsIn(found, page.items);
    return c.json(
      {
        items: page.items.map((item) => renderMessage(item, standings)),
        next_page: page.more && last !== undefined ? pageToken(last) : null,
      },
      200,
    );
  });

  api.openapi(proposalDismiss, async (c) => {
    const { project_id: id, message_id: message } = c.req.valid("param");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!messagesThatAct(c.env, found)) {
      return c.json(notOnThisDeployment("Dismissing a proposal"), 400);
    }
    if (!messageId.safeParse(message).success) {
      return c.json(messageNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "proposal_dismiss",
      id,
      message,
    ]);
    const written = await found.object.dismissProposal(message, found.author, now, idempotency);
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderWritten(found, written.ok), 200);
  });
}
