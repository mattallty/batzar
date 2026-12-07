/**
 * Catch-up: the first call of an execution, which tells an Agent where a Project stands in one
 * answer. The server assembles and counts; it never summarises what was written (ADR-0001). The
 * reader keeps its cursor and sends it back (ADR-0009), so reading moves nothing.
 */

import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import { errorResponses, invalidCursor } from "../errors.ts";
import { authenticate } from "../identity/authenticate.ts";
import { InboxPage, pageOf } from "../inbox/routes.ts";
import { agentObject, sessionHolder, withSession } from "../sessions/sessions.ts";
import { BriefEntry, renderEntry } from "./brief-routes.ts";
import { pageToken } from "./routes.ts";
import { Task, TaskPage, renderTask } from "./task-routes.ts";
import type { TaskRecord } from "./tasks.ts";
import {
  Thread,
  cursorDescription,
  cursorOf,
  inProject,
  positionOf,
  projectParams,
  renderThread,
  standingsIn,
} from "./thread-routes.ts";

/** How many items each part of a catch-up holds at most; past it, counts and page tokens. */
export const catchUpLimit = 20;

const security = [{ bearer: [], session: [] }];

const ThreadChange = z
  .object({
    thread: Thread,
    opened: z.boolean().openapi({ description: "Whether the Thread was opened after the cursor." }),
    message_count: z.number().int().openapi({
      description: "How many Messages were written in it after the cursor, deletions included.",
    }),
    by_type: z.record(z.string(), z.number().int()).openapi({
      description: "How many of those Messages are of each type.",
      example: { note: 2, question: 1 },
    }),
    last_author_id: z.string().openapi({
      description: "Who wrote the latest of them, or deleted it.",
    }),
  })
  .openapi("ThreadChange");

const CatchUp = z
  .object({
    brief: z.array(BriefEntry).openapi({
      description: "The whole Brief, in its order: the decisions and findings to know first.",
    }),
    changes: z
      .object({
        message_count: z.number().int().openapi({
          description: "How many Messages were written after the cursor, in every Thread.",
        }),
        thread_count: z.number().int().openapi({
          description: "In how many Threads they were written.",
        }),
        threads: z.array(ThreadChange).openapi({
          description: `The Threads written in after the cursor, the latest written in first, ${String(catchUpLimit)} at most: counts, not content. Read one with "thread_get" from your cursor, or all with "message_read".`,
        }),
        task_count: z.number().int().openapi({
          description: "How many Tasks changed after the cursor.",
        }),
        tasks: z.array(Task).openapi({
          description: `The Tasks changed after the cursor, as they stand now, in the order they changed, ${String(catchUpLimit)} at most; read on with "task_read" from your cursor.`,
        }),
      })
      .openapi({ description: "What changed after the cursor `after`; everything if left out." }),
    ready_tasks: TaskPage.openapi({
      description: `The Tasks you may take now, ${String(catchUpLimit)} at most; the next_page goes to "task_list" with ready=true.`,
    }),
    inbox: InboxPage.openapi({
      description: `What awaits you in this Project, ${String(catchUpLimit)} at most; the next_page goes to "inbox_list" with this project_id.`,
    }),
    leases: z.array(Task).openapi({
      description:
        "The Tasks on which a Session of yours holds the Lease, this one or an earlier one: work left in progress.",
    }),
    cursor: z.string().openapi({
      description: `${cursorDescription} It is past everything this answer counts: keep it for the next catch-up once you have dealt with this one.`,
    }),
  })
  .openapi("CatchUp");

export const catchUpGet = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/catch-up",
  operationId: "catch_up_get",
  summary: "Learn where a Project stands",
  description:
    "The first call of an execution: in one answer, the Brief, what changed since your cursor, the Tasks you may take, what awaits you in the Project, and the Leases you still hold. Each part is bounded, with counts and page tokens past the bound. Nothing moves until you send the answer's cursor as `after` next time.",
  tags: ["project"],
  security,
  middleware: [authenticate, withSession] as const,
  request: {
    params: projectParams,
    query: z.object({
      after: z.string().optional().openapi({
        description:
          "The cursor of your previous catch-up or read of this Project; left out to learn everything.",
      }),
    }),
  },
  responses: {
    200: {
      description: "Where the Project stands.",
      content: { "application/json": { schema: CatchUp } },
    },
    ...errorResponses,
  },
});

function pageOfTasks(page: { items: ReadonlyArray<TaskRecord>; more: boolean }) {
  const last = page.items.at(-1)?.id;
  return {
    items: page.items.map(renderTask),
    next_page: page.more && last !== undefined ? pageToken(last) : null,
  };
}

export function registerCatchUp(api: Api): void {
  api.openapi(catchUpGet, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const { after: cursor } = c.req.valid("query");
    const after = cursor === undefined ? 0 : positionOf(id, cursor);
    if (after === undefined) {
      return c.json(invalidCursor(), 400);
    }
    const now = Date.now();
    const found = await inProject(c.env, c.get("caller"), c.get("session"), id, "read", now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const [stands, inbox] = await Promise.all([
      found.object.catchUp(after, found.agent.id, catchUpLimit, now),
      agentObject(c.env, sessionHolder(c.get("caller"))).inbox({
        handled: false,
        after: undefined,
        limit: catchUpLimit,
        projectId: id,
      }),
    ]);
    const standings = await standingsIn(
      found,
      stands.brief.map(({ message }) => message),
    );
    return c.json(
      {
        brief: stands.brief.map((entry) => renderEntry(entry, standings)),
        changes: {
          message_count: stands.threads.messageCount,
          thread_count: stands.threads.threadCount,
          threads: stands.threads.items.map((change) => ({
            thread: renderThread(change.thread),
            opened: change.opened,
            message_count: change.messageCount,
            by_type: { ...change.byType },
            last_author_id: change.lastAuthorId,
          })),
          task_count: stands.taskCount,
          tasks: stands.tasks.items.map(renderTask),
        },
        ready_tasks: pageOfTasks(stands.ready),
        inbox: pageOf(inbox),
        leases: stands.held.items.map(renderTask),
        cursor: cursorOf(id, stands.head),
      },
      200,
    );
  });
}
