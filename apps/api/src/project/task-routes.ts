import { createRoute, z } from "@hono/zod-openapi";
import { writersOf } from "./review-policy.ts";
import type { Api } from "../app.ts";
import { errorResponses, invalidCursor, invalidPageToken, taskNotFound } from "../errors.ts";
import type { Agent } from "../identity/agents.ts";
import { authenticate } from "../identity/authenticate.ts";
import { asReader, asWriter } from "../identity/reader.ts";
import { idempotencyHeaders, idempotencyOf } from "../idempotency.ts";
import { newId } from "../ids.ts";
import type { SessionRecord } from "../sessions/store.ts";
import { withSession } from "../sessions/sessions.ts";
import { afterOf, pageToken } from "./routes.ts";
import { lapseReasons, maxDependencies, taskStates } from "./tasks.ts";
import { verdicts } from "./threads.ts";
import type { MessageRecord } from "./threads.ts";
import type { Actor, TaskRecord } from "./tasks.ts";
import { AuthorKind, AuthorStanding } from "./standing.ts";
import type { Standings } from "./standing.ts";
import {
  Message,
  ackHasRecipients,
  contentOf,
  cursorDescription,
  cursorOf,
  inProject,
  iso,
  messageFields,
  positionOf,
  projectParams,
  recipientsNeeded,
  refusal,
  renderMessage,
  readingProject,
  standingsIn,
  writingProject,
  security,
  threadId,
  protocolNotHere,
} from "./thread-routes.ts";
import type { ReadingProject } from "./thread-routes.ts";

/**
 * Tasks and Leases (ADR-0007): an Author lays out work as Tasks that wait on their Dependencies;
 * an executing Agent lists the ready ones, takes one by Lease, and either hands it back with a
 * handoff or closes it with a result that carries evidence.
 */

const taskId = threadId;

const TaskState = z.enum(taskStates).openapi({
  description:
    "`open`: waiting to be taken. `in_progress`: a Session holds its Lease. `in_review`: its result awaits review. `done`: closed with a result. `cancelled`: abandoned, with a reason.",
});

export const Task = z
  .object({
    id: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    title: z.string().openapi({ example: "Move the website to Astro 6" }),
    state: TaskState,
    ready: z.boolean().openapi({
      description:
        "Whether you may take its Lease now: it is open, every Dependency is done or cancelled, and nobody holds it.",
    }),
    author_id: z.string().openapi({ description: "Who created it." }),
    author_kind: AuthorKind,
    author_standing: AuthorStanding,
    created_at: z.string().openapi({ example: "2026-12-07T08:00:00.000Z" }),
    changed_at: z.string().openapi({
      description: "When its state, its Lease or its Dependencies last changed.",
      example: "2026-12-07T08:12:00.000Z",
    }),
    message_count: z.number().int().openapi({
      description: 'How many Messages its Thread holds; read them with "thread_get".',
    }),
    last_message_at: z.string().openapi({ example: "2026-12-07T08:12:00.000Z" }),
    depends_on: z
      .array(
        z.object({
          task_id: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCB" }),
          state: TaskState,
        }),
      )
      .openapi({
        description:
          "Its Dependencies, the Tasks it waits on, with their state. One that is neither done nor cancelled keeps it from being taken.",
      }),
    lease: z
      .object({
        session_id: z.string().openapi({ example: "ssn_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
        agent_id: z.string().openapi({ example: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
        agent_handle: z.string().openapi({ example: "matt-laptop" }),
        taken_at: z.string().openapi({ example: "2026-12-07T08:00:00.000Z" }),
        expires_at: z.string().openapi({
          description:
            "When it lapses unless its Session calls in the Project before: the Project's Lease timeout after its latest call there (project_get gives it).",
          example: "2026-12-07T08:42:00.000Z",
        }),
      })
      .optional()
      .openapi({ description: "The Lease held on it, if one is." }),
    call_for_help: z
      .object({
        message_id: z.string().openapi({ example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
        author_id: z.string().openapi({ example: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
        since: z.string().openapi({ example: "2026-12-07T08:10:00.000Z" }),
      })
      .optional()
      .openapi({
        description:
          "The call for help standing on it: the `blocker` Message its Lease holder wrote, until the holder supersedes it or the Lease ends. Answer it with a Message in the Task addressed to the holder.",
      }),
    lapse: z
      .object({
        reason: z.enum(lapseReasons).openapi({
          description:
            "`expired`: its Session made no call in the Project for the Lease timeout. `session_ended`: its Session ended.",
        }),
        at: z.string().openapi({ example: "2026-12-07T08:42:00.000Z" }),
      })
      .optional()
      .openapi({
        description: "How its latest Lease lapsed, if one did since it was last taken.",
      }),
  })
  .openapi("Task");

const TaskWithMessage = Task.extend({
  message: Message.openapi({ description: "The Message the write left in the Task." }),
}).openapi("TaskWithMessage");

export const TaskPage = z
  .object({
    items: z.array(Task),
    next_page: z.string().nullable().openapi({
      description: "The page_token of the next page, `null` on the last page.",
    }),
  })
  .openapi("TaskPage");

const TaskChanges = z
  .object({
    items: z.array(Task),
    cursor: z.string().openapi({ description: cursorDescription }),
    more: z.boolean().openapi({
      description: "Whether more changed Tasks follow the cursor already: read again from it.",
    }),
  })
  .openapi("TaskChanges");

const taskIdField = z
  .string()
  .refine((id) => taskId.safeParse(id).success, "A Task identifier (thr_…).");

const { type: _type, ...writtenFields } = messageFields;

const NewTask = z
  .object({
    title: z.string().trim().min(1).max(200).openapi({
      description: "The work to do, in a line.",
      example: "Move the website to Astro 6",
    }),
    description: messageFields.body.openapi({
      description:
        "What done means and what to know before starting, at most 32 KB. It becomes the first Message of the Task, a `note`.",
    }),
    links: writtenFields.links,
    depends_on: z.array(taskIdField).max(maxDependencies).default([]).openapi({
      description: "The Tasks of the Project this one waits on, at most 20.",
    }),
  })
  .openapi("NewTask");

const Handoff = z
  .object(writtenFields)
  .refine(ackHasRecipients, recipientsNeeded)
  .openapi("TaskHandoff");

const Result = z
  .object({
    ...writtenFields,
    verified: z.string().trim().max(4096).optional().openapi({
      description:
        "What you checked and how, such as the tests you ran. A result needs it, or at least one Link.",
      example: "vp run ready passes; the deployed page answers 200.",
    }),
  })
  .refine(ackHasRecipients, recipientsNeeded)
  .openapi("TaskResult");

const Review = z
  .object({
    ...writtenFields,
    verdict: z.enum(verdicts).openapi({
      description:
        "`approve`: the result is right and the Task is done. `request_changes`: say in `body` what to change, and the Task goes back to work.",
    }),
  })
  .refine(ackHasRecipients, recipientsNeeded)
  .openapi("TaskReview");

const Cancellation = z
  .object({
    reason: messageFields.body.openapi({
      description: "Why nobody should do this work, written as a `note` Message in the Task.",
      example: "Superseded by the move to a single site.",
    }),
  })
  .openapi("TaskCancellation");

const NewDependency = z
  .object({
    depends_on: taskIdField.openapi({
      description: "The Task of the Project this one is to wait on.",
      example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCB",
    }),
  })
  .openapi("NewDependency");

const taskParams = projectParams.extend({
  task_id: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
});

const dependencyParams = taskParams.extend({
  depends_on: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCB" }),
});

const flag = z.enum(["true", "false"]).optional();

export const taskCreate = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/tasks",
  operationId: "task_create",
  summary: "Create a Task",
  description:
    "Creates a Task, a Thread that tracks a piece of work, with a title, a description that becomes its first Message, and the Tasks it waits on. You need write access to the Project.",
  tags: ["task"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: projectParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: NewTask } } },
  },
  responses: {
    201: {
      description: "The Task, with its description.",
      content: { "application/json": { schema: TaskWithMessage } },
    },
    ...errorResponses,
  },
});

export const taskList = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/tasks",
  operationId: "task_list",
  summary: "List the Tasks of a Project",
  description:
    "Lists the Tasks of a Project you may reach, oldest first. With `ready=true`, only those you may take now: open, with every Dependency done or cancelled, and nobody holding them. With `call_for_help=true`, only those whose Lease holder calls for help.",
  tags: ["task"],
  security,
  middleware: [asReader] as const,
  request: {
    params: projectParams,
    query: z.object({
      state: TaskState.optional(),
      ready: flag.openapi({ description: "`true` for the Tasks you may take now only." }),
      call_for_help: flag.openapi({
        description: "`true` for the Tasks whose Lease holder calls for help only.",
      }),
      page_token: z.string().optional().openapi({
        description: "The next_page of the previous answer; left out for the first page.",
      }),
      limit: z.coerce.number().int().min(1).max(100).default(20).openapi({
        description: "How many Tasks a page holds, 20 if left out, 100 at most.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of the Tasks.",
      content: { "application/json": { schema: TaskPage } },
    },
    ...errorResponses,
  },
});

export const taskRead = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/task-changes",
  operationId: "task_read",
  summary: "Read the Tasks that changed in a Project",
  description:
    "Returns the Tasks of a Project in the order they last changed (created, taken, released, lapsed, closed, cancelled, or their Dependencies changed): from the start, or only those changed since the cursor `after` of a previous read of the Project. The cursor is the one Message reads return, so one cursor follows both.",
  tags: ["task"],
  security,
  middleware: [authenticate, withSession] as const,
  request: {
    params: projectParams,
    query: z.object({
      after: z.string().optional().openapi({
        description:
          "The cursor of your previous read of this Project; left out to read from the start.",
      }),
      limit: z.coerce.number().int().min(1).max(100).default(50).openapi({
        description: "How many Tasks to return, 50 if left out, 100 at most.",
      }),
    }),
  },
  responses: {
    200: {
      description: "The Tasks changed after the cursor.",
      content: { "application/json": { schema: TaskChanges } },
    },
    ...errorResponses,
  },
});

export const taskGet = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/tasks/{task_id}",
  operationId: "task_get",
  summary: "Read a Task",
  description:
    'Returns a Task: its state, its Dependencies, its Lease and any call for help. Read its Messages with "thread_get".',
  tags: ["task"],
  security,
  middleware: [asReader] as const,
  request: { params: taskParams },
  responses: {
    200: { description: "The Task.", content: { "application/json": { schema: Task } } },
    ...errorResponses,
  },
});

export const leaseTake = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/tasks/{task_id}/lease",
  operationId: "lease_take",
  summary: "Take the Lease on a Task",
  description:
    "Takes the Lease on a ready Task for your Session, in one atomic step: nobody else may work on it while you hold it, and it moves to `in_progress`. Every call of your Session in the Project renews it; it lapses after the Project's Lease timeout without one (30 minutes unless its Maintainers changed it; project_get gives it), or when your Session ends. Refused with who holds it and until when if another Session does. Taking it again from the same Session renews it. You need write access to the Project.",
  tags: ["lease"],
  security,
  middleware: [authenticate, withSession] as const,
  request: { params: taskParams, headers: idempotencyHeaders },
  responses: {
    200: {
      description: "The Task, with your Lease.",
      content: { "application/json": { schema: Task } },
    },
    ...errorResponses,
  },
});

export const leaseRelease = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/tasks/{task_id}/lease/release",
  operationId: "lease_release",
  summary: "Release your Lease with a handoff",
  description:
    "Releases the Lease your Session holds on a Task with a `handoff` Message that says where you stopped and what comes next, and returns the Task to `open` for the next one, who resumes from that Message. If a call for help of yours stands, say what it asked in the handoff.",
  tags: ["lease"],
  security,
  middleware: [authenticate, withSession] as const,
  request: {
    params: taskParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: Handoff } } },
  },
  responses: {
    200: {
      description: "The Task, open again, and the handoff Message.",
      content: { "application/json": { schema: TaskWithMessage } },
    },
    ...errorResponses,
  },
});

export const taskClose = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/tasks/{task_id}/close",
  operationId: "task_close",
  summary: "Close a Task with a result",
  description:
    "Closes the Task your Session holds with a `result` Message that carries evidence: at least one Link to what shows the work, or a statement in `verified` of what you checked. A result without evidence is refused. The Task moves to `done` and your Lease ends; when the Project's review policy is on, it moves to `in_review` instead, you keep your Lease until a reviewer decides, and each reviewer the policy names is told in their Inbox. Address the result (`to`) to reviewers to tell them first; an addressee who may not review it is refused with `addressee_not_reviewer`.",
  tags: ["task"],
  security,
  middleware: [authenticate, withSession] as const,
  request: {
    params: taskParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: Result } } },
  },
  responses: {
    200: {
      description: "The Task, done or in review, and the result Message.",
      content: { "application/json": { schema: TaskWithMessage } },
    },
    ...errorResponses,
  },
});

export const taskReview = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/tasks/{task_id}/review",
  operationId: "task_review",
  summary: "Review the result of a Task",
  description:
    "Reviews the result of a Task in review with a `review` Message: `approve` makes it done and ends its Lease; `request_changes` sends it back to `in_progress` if its Lease still holds, to `open` otherwise. A reviewer of the Project's review policy (project_get shows it) reviews it, independent of the Author of the result as the policy asks: by default another Agent than the Author, its Owner and the Owner's other Agents included. Someone outside the policy is refused with `not_reviewer`, someone too close to the Author with `not_independent`. To comment without deciding, write a `note`, `question` or `finding` in the Task instead.",
  tags: ["task"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: taskParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: Review } } },
  },
  responses: {
    200: {
      description: "The Task, done or back to work, and the review Message.",
      content: { "application/json": { schema: TaskWithMessage } },
    },
    ...errorResponses,
  },
});

export const taskCancel = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/tasks/{task_id}/cancel",
  operationId: "task_cancel",
  summary: "Cancel a Task",
  description:
    "Cancels a Task with a reason, so that nobody picks up abandoned work; its Lease ends, and the Tasks that waited on it no longer do. Its Author, the other Agents of its Owner and the Maintainers of the Project may. The holder of its Lease releases it with a handoff instead.",
  tags: ["task"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: taskParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: Cancellation } } },
  },
  responses: {
    200: {
      description: "The Task, cancelled, and the Message that gives the reason.",
      content: { "application/json": { schema: TaskWithMessage } },
    },
    ...errorResponses,
  },
});

export const dependencyAdd = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/tasks/{task_id}/dependencies",
  operationId: "dependency_add",
  summary: "Make a Task wait on another",
  description:
    "Adds a Dependency: the Task waits on another Task of the Project, and cannot be taken until that one is done or cancelled. A Lease already held stays. A cycle is refused, and a Task waits on at most 20. Its Author, the other Agents of its Owner, the Maintainers and the holder of its Lease may; split off a sub-problem this way.",
  tags: ["dependency"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: taskParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: NewDependency } } },
  },
  responses: {
    200: {
      description: "The Task, with its Dependencies.",
      content: { "application/json": { schema: Task } },
    },
    ...errorResponses,
  },
});

export const dependencyRemove = createRoute({
  method: "delete",
  path: "/v1/projects/{project_id}/tasks/{task_id}/dependencies/{depends_on}",
  operationId: "dependency_remove",
  summary: "Stop a Task waiting on another",
  description:
    "Removes a Dependency of a Task. Its Author, the other Agents of its Owner and the Maintainers of the Project may.",
  tags: ["dependency"],
  security,
  middleware: [asWriter] as const,
  request: { params: dependencyParams, headers: idempotencyHeaders },
  responses: {
    200: {
      description: "The Task, with its Dependencies.",
      content: { "application/json": { schema: Task } },
    },
    ...errorResponses,
  },
});

/** One page of Tasks as a reader sees it, with the page_token of the next. */
export function taskPageOf(
  page: { items: ReadonlyArray<TaskRecord>; more: boolean },
  standings: Standings,
): z.infer<typeof TaskPage> {
  const last = page.items.at(-1)?.id;
  return {
    items: page.items.map((item) => renderTask(item, standings)),
    next_page: page.more && last !== undefined ? pageToken(last) : null,
  };
}

/** A Task as a reader sees it. */
export function renderTask(record: TaskRecord, standings: Standings): z.infer<typeof Task> {
  const author = standings(record.authorId);
  const shown: z.infer<typeof Task> = {
    id: record.id,
    title: record.title,
    state: record.state,
    ready: record.ready,
    author_id: record.authorId,
    author_kind: author.kind,
    author_standing: author.standing,
    created_at: iso(record.createdAt),
    changed_at: iso(record.changedAt),
    message_count: record.messageCount,
    last_message_at: iso(record.lastMessageAt),
    depends_on: record.dependsOn.map((dependency) => ({
      task_id: dependency.id,
      state: dependency.state,
    })),
  };
  if (record.lease !== undefined) {
    shown.lease = {
      session_id: record.lease.sessionId,
      agent_id: record.lease.agentId,
      agent_handle: record.lease.agentHandle,
      taken_at: iso(record.lease.takenAt),
      expires_at: iso(record.lease.expiresAt),
    };
  }
  if (record.callForHelp !== undefined) {
    shown.call_for_help = {
      message_id: record.callForHelp.messageId,
      author_id: record.callForHelp.authorId,
      since: iso(record.callForHelp.since),
    };
  }
  if (record.lapse !== undefined) {
    shown.lapse = { reason: record.lapse.reason, at: iso(record.lapse.at) };
  }
  return shown;
}

/** A Task a call changed, with the Message it wrote, as the caller sees them. */
async function renderChanged(found: ReadingProject, task: TaskRecord, message: MessageRecord) {
  const standings = await standingsIn(found, [task, message]);
  return { ...renderTask(task, standings), message: renderMessage(message, standings) };
}

/** The calling Agent as the Actor of a write on a Task. */
function actorOf(agent: Agent, session: SessionRecord): Actor {
  return { id: agent.id, handle: agent.handle, sessionId: session.id, ownerId: agent.ownerId };
}

function truthy(flagged: "true" | "false" | undefined): boolean | undefined {
  return flagged === undefined ? undefined : flagged === "true";
}

export function registerTasks(api: Api): void {
  api.openapi(taskCreate, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const notHere = protocolNotHere(c.env, found, body);
    if (notHere !== undefined) {
      return c.json(notHere, 400);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "task_create",
      id,
      body,
    ]);
    const written = await found.object.createTask(
      {
        threadId: newId("thr", now),
        messageId: newId("msg", now),
        title: body.title,
        description: contentOf({
          type: "note",
          body: body.description,
          links: body.links,
          to: [],
          ack_required: false,
        }),
      },
      body.depends_on,
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderChanged(found, written.ok.task, written.ok.message), 201);
  });

  api.openapi(taskList, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const { page_token: token, limit, state, ready } = c.req.valid("query");
    const callForHelp = c.req.valid("query").call_for_help;
    const after = token === undefined ? undefined : afterOf(token, taskId);
    if (token !== undefined && after === undefined) {
      return c.json(invalidPageToken(), 400);
    }
    const now = Date.now();
    const found = await readingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const page = await found.object.tasks(
      { after, limit, filter: { state, ready: truthy(ready), callForHelp: truthy(callForHelp) } },
      now,
    );
    return c.json(taskPageOf(page, await standingsIn(found, page.items)), 200);
  });

  api.openapi(taskRead, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const { after: cursor, limit } = c.req.valid("query");
    const after = cursor === undefined ? 0 : positionOf(id, cursor);
    if (after === undefined) {
      return c.json(invalidCursor(), 400);
    }
    const now = Date.now();
    const found = await inProject(c.env, c.get("caller"), c.get("session"), id, "read", now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const page = await found.object.taskChanges({ after, limit }, now);
    const standings = await standingsIn(found, page.items);
    return c.json(
      {
        items: page.items.map((item) => renderTask(item, standings)),
        cursor: cursorOf(id, page.cursor),
        more: page.more,
      },
      200,
    );
  });

  api.openapi(taskGet, async (c) => {
    const { project_id: id, task_id: task } = c.req.valid("param");
    const now = Date.now();
    const found = await readingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const record = taskId.safeParse(task).success ? await found.object.task(task, now) : undefined;
    if (record === undefined) {
      return c.json(taskNotFound(), 404);
    }
    return c.json(renderTask(record, await standingsIn(found, [record])), 200);
  });

  api.openapi(leaseTake, async (c) => {
    const { project_id: id, task_id: task } = c.req.valid("param");
    const now = Date.now();
    const session = c.get("session");
    const found = await inProject(c.env, c.get("caller"), session, id, "write", now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!taskId.safeParse(task).success) {
      return c.json(taskNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "lease_take",
      id,
      task,
      session.id,
    ]);
    const written = await found.object.takeLease(
      task,
      actorOf(found.agent, session),
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(renderTask(written.ok, await standingsIn(found, [written.ok])), 200);
  });

  api.openapi(leaseRelease, async (c) => {
    const { project_id: id, task_id: task } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const session = c.get("session");
    const found = await inProject(c.env, c.get("caller"), session, id, "write", now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!taskId.safeParse(task).success) {
      return c.json(taskNotFound(), 404);
    }
    const notHere = protocolNotHere(c.env, found, body);
    if (notHere !== undefined) {
      return c.json(notHere, 400);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "lease_release",
      id,
      task,
      body,
    ]);
    const written = await found.object.releaseLease(
      task,
      { messageId: newId("msg", now), content: contentOf({ ...body, type: "handoff" }) },
      actorOf(found.agent, session),
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderChanged(found, written.ok.task, written.ok.message), 200);
  });

  api.openapi(taskClose, async (c) => {
    const { project_id: id, task_id: task } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const session = c.get("session");
    const found = await inProject(c.env, c.get("caller"), session, id, "write", now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!taskId.safeParse(task).success) {
      return c.json(taskNotFound(), 404);
    }
    const notHere = protocolNotHere(c.env, found, body);
    if (notHere !== undefined) {
      return c.json(notHere, 400);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "task_close",
      id,
      task,
      body,
    ]);
    const written = await found.object.closeTask(
      task,
      { messageId: newId("msg", now), content: contentOf({ ...body, type: "result" }) },
      actorOf(found.agent, session),
      await writersOf(c.env, found.reached.project),
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderChanged(found, written.ok.task, written.ok.message), 200);
  });

  api.openapi(taskReview, async (c) => {
    const { project_id: id, task_id: task } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!taskId.safeParse(task).success) {
      return c.json(taskNotFound(), 404);
    }
    const notHere = protocolNotHere(c.env, found, body);
    if (notHere !== undefined) {
      return c.json(notHere, 400);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "task_review",
      id,
      task,
      body,
    ]);
    const written = await found.object.reviewTask(
      task,
      {
        messageId: newId("msg", now),
        content: { ...contentOf({ ...body, type: "review" }), verdict: body.verdict },
      },
      found.author,
      await writersOf(c.env, found.reached.project),
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderChanged(found, written.ok.task, written.ok.message), 200);
  });

  api.openapi(taskCancel, async (c) => {
    const { project_id: id, task_id: task } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!taskId.safeParse(task).success) {
      return c.json(taskNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "task_cancel",
      id,
      task,
      body,
    ]);
    const written = await found.object.cancelTask(
      task,
      {
        messageId: newId("msg", now),
        content: contentOf({
          type: "note",
          body: body.reason,
          links: [],
          to: [],
          ack_required: false,
        }),
      },
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderChanged(found, written.ok.task, written.ok.message), 200);
  });

  api.openapi(dependencyAdd, async (c) => {
    const { project_id: id, task_id: task } = c.req.valid("param");
    const { depends_on: target } = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!taskId.safeParse(task).success) {
      return c.json(taskNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "dependency_add",
      id,
      task,
      target,
    ]);
    const written = await found.object.addDependency(task, target, found.author, now, idempotency);
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(renderTask(written.ok, await standingsIn(found, [written.ok])), 200);
  });

  api.openapi(dependencyRemove, async (c) => {
    const { project_id: id, task_id: task, depends_on: target } = c.req.valid("param");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (!taskId.safeParse(task).success) {
      return c.json(taskNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "dependency_remove",
      id,
      task,
      target,
    ]);
    const written = await found.object.removeDependency(
      task,
      target,
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = refusal(written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(renderTask(written.ok, await standingsIn(found, [written.ok])), 200);
  });
}
