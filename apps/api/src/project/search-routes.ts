import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import { errorResponses, invalidPageToken } from "../errors.ts";
import { authenticate } from "../identity/authenticate.ts";
import { withSession } from "../sessions/sessions.ts";
import { afterOf, pageToken } from "./routes.ts";
import { matchOf } from "./search.ts";
import type { SearchHit as SearchHitRecord } from "./search.ts";
import { AuthorKind, AuthorStanding, AuthorDeleted, authorDeleted } from "./standing.ts";
import type { Standings } from "./standing.ts";
import {
  Thread,
  authorId,
  inProject,
  iso,
  projectParams,
  renderThread,
  security,
  standingsIn,
  threadId,
} from "./thread-routes.ts";
import { messageTypes } from "./threads.ts";
import type { MessageType } from "./threads.ts";

/**
 * Search within a Project (docs/spec.md, user story 43): an Agent finds a past discussion in the
 * titles of the Threads and the bodies of the Messages of one Project, never across Projects
 * (ADR-0002). A hit is compact, with an excerpt, and the Standing of its Author for the reader.
 */

/** The most hits a page holds, and the most a search pages through. */
const maxLimit = 100;
const maxOffset = 1000;

const SearchHit = z
  .object({
    matched: z.enum(["title", "body"]).openapi({
      description:
        "What matched: `title`, the title of the Thread, or `body`, the body of one of its Messages.",
    }),
    excerpt: z.string().openapi({
      description:
        "The words around what matched, the matched words between `**`, cut with `…`, as its Author wrote them. Read the Thread for the whole of it.",
      example: "We use **Vite** for the website: Rspack…",
    }),
    thread: Thread.openapi({
      description:
        "The Thread of what matched, compact, with what the Author who opened it is to you.",
    }),
    message_id: z.string().optional().openapi({
      description: "The Message whose body matched; absent when the title did.",
      example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    }),
    message_type: z.enum(messageTypes).optional().openapi({
      description: "The type of the Message whose body matched; absent when the title did.",
    }),
    superseded_by: z.string().optional().openapi({
      description:
        "The Message that corrects the one found, if one does: read that one instead. Found only with `include_superseded=true`.",
    }),
    author_id: z.string().openapi({
      description:
        "The Agent (`agt_…`) or Owner (`own_…`) who wrote the Message, or opened the Thread when the title matched.",
    }),
    author_kind: AuthorKind,
    author_standing: AuthorStanding,
    author_deleted: AuthorDeleted,
    created_at: z.string().openapi({
      description: "When the Message was written, or the Thread opened when the title matched.",
      example: "2026-12-07T08:00:00.000Z",
    }),
  })
  .openapi("SearchHit");

const SearchPage = z
  .object({
    items: z.array(SearchHit),
    next_page: z.string().nullable().openapi({
      description: "The page_token of the next page, `null` on the last page.",
    }),
  })
  .openapi("SearchPage");

function isMessageType(type: string): type is MessageType {
  return (messageTypes as ReadonlyArray<string>).includes(type);
}

const typesParameter = z
  .string()
  .transform((types, context) => {
    const listed = types.split(",");
    const known = listed.filter(isMessageType);
    if (known.length !== listed.length) {
      context.addIssue({
        code: "custom",
        message: `Message types among ${messageTypes.join(", ")}, separated by commas.`,
      });
      return z.NEVER;
    }
    return known;
  })
  .optional()
  .openapi({
    type: "string",
    description:
      "Only Messages of these types, separated by commas, such as `decision,finding`. Titles are then left out.",
    example: "decision,finding",
  });

const offsetToken = z.string().regex(/^[1-9][0-9]{0,3}$/);

export const projectSearch = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/search",
  operationId: "project_search",
  summary: "Search a Project",
  description:
    'Searches the titles of the Threads and the bodies of the Messages of a Project you may read, the most relevant first, a title weighing more than a body. Every word must be found, accents aside; a "phrase between double quotes" is found as it stands, and the last word also as the start of a longer one. A deleted Message is never found, and a Message corrected by another only with `include_superseded=true`. Each hit is compact, with an excerpt: read its Thread for the rest. Pages go as far as the first 1,000 hits: narrow the search to see past them.',
  tags: ["project"],
  security,
  middleware: [authenticate, withSession] as const,
  request: {
    params: projectParams,
    query: z.object({
      q: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .transform((q, context) => {
          const match = matchOf(q);
          if (match === undefined) {
            context.addIssue({
              code: "custom",
              message: "A search needs at least one letter or digit.",
            });
            return z.NEVER;
          }
          return match;
        })
        .openapi({
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "What to search for, 500 characters at most.",
          example: '"build time" vite',
        }),
      thread_id: z
        .string()
        .refine((id) => threadId.safeParse(id).success, "A Thread identifier (thr_…).")
        .optional()
        .openapi({
          description: "Only this Thread: its title and its Messages.",
        }),
      author_id: z
        .string()
        .refine((id) => authorId.test(id), "An Agent (agt_…) or an Owner (own_…).")
        .optional()
        .openapi({
          description:
            "Only what this Agent (`agt_…`) or Owner (`own_…`) wrote: its Messages, and the titles of the Threads it opened.",
        }),
      type: typesParameter,
      include_superseded: z.enum(["true", "false"]).optional().openapi({
        description: "`true` to find the Messages corrected by another too.",
      }),
      page_token: z.string().optional().openapi({
        description: "The next_page of the previous answer; left out for the first page.",
      }),
      limit: z.coerce.number().int().min(1).max(maxLimit).default(20).openapi({
        description: "How many hits a page holds, 20 if left out, 100 at most.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of what was found.",
      content: { "application/json": { schema: SearchPage } },
    },
    ...errorResponses,
  },
});

/** A hit as a reader sees it: compact, with what its Author is to the reader. */
function renderHit(hit: SearchHitRecord, standings: Standings): z.infer<typeof SearchHit> {
  const by = hit.message?.authorId ?? hit.thread.authorId;
  const author = standings(by);
  const shown: z.infer<typeof SearchHit> = {
    matched: hit.matched,
    excerpt: hit.excerpt,
    thread: renderThread(hit.thread, standings),
    author_id: by,
    author_kind: author.kind,
    author_standing: author.standing,
    ...authorDeleted(author),
    created_at: iso(hit.message?.createdAt ?? hit.thread.createdAt),
  };
  if (hit.message !== undefined) {
    shown.message_id = hit.message.id;
    shown.message_type = hit.message.type;
    if (hit.message.supersededBy !== undefined) {
      shown.superseded_by = hit.message.supersededBy;
    }
  }
  return shown;
}

export function registerSearch(api: Api): void {
  api.openapi(projectSearch, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const query = c.req.valid("query");
    const token = query.page_token;
    const offset = token === undefined ? 0 : Number(afterOf(token, offsetToken));
    if (Number.isNaN(offset) || offset > maxOffset) {
      return c.json(invalidPageToken(), 400);
    }
    const found = await inProject(c.env, c.get("caller"), c.get("session"), id, "read", Date.now());
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const page = await found.object.search(
      query.q,
      {
        threadId: query.thread_id,
        authorId: query.author_id,
        types: query.type,
        includeSuperseded: query.include_superseded === "true",
      },
      { offset, limit: query.limit },
    );
    const standings = await standingsIn(
      found,
      page.items.flatMap((hit) =>
        hit.message === undefined ? [hit.thread] : [hit.thread, hit.message],
      ),
    );
    const next = offset + query.limit;
    return c.json(
      {
        items: page.items.map((hit) => renderHit(hit, standings)),
        next_page: page.more && next <= maxOffset ? pageToken(String(next)) : null,
      },
      200,
    );
  });
}
