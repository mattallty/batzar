import { createRoute, z } from "@hono/zod-openapi";
import { writersOf } from "./review-policy.ts";
import type { Api } from "../app.ts";
import {
  errorResponses,
  invalidCursor,
  invalidPageToken,
  notOnThisDeployment,
  planRefRepeated,
  planRefUnknown,
  taskNotFound,
} from "../errors.ts";
import type { ApiError } from "../errors.ts";
import type { Agent } from "../identity/agents.ts";
import { authenticate } from "../identity/authenticate.ts";
import { asReader, asWriter } from "../identity/reader.ts";
import { idempotencyHeaders, idempotencyOf } from "../idempotency.ts";
import { newId } from "../ids.ts";
import type { SessionRecord } from "../sessions/store.ts";
import { withSession } from "../sessions/sessions.ts";
import { afterOf, pageToken } from "./routes.ts";
import {
  excerptLength,
  lapseReasons,
  maxDependencies,
  maxPlan,
  priorities,
  taskStates,
} from "./tasks.ts";
import { verdicts } from "./threads.ts";
import type { MessageRecord } from "./threads.ts";
import type { Actor, Excerpt as TaskExcerpt, Gates, TaskRecord, Waiting } from "./tasks.ts";
import type { PlannedTask as PlannedTaskRecord, TakenTask as TakenTaskRecord } from "./store.ts";
import {
  AuthorKind,
  AuthorStanding,
  PartyKind,
  PartyStanding,
  AuthorDeleted,
  authorDeleted,
} from "./standing.ts";
import type { Standings } from "./standing.ts";
import {
  Message,
  ackHasRecipients,
  contentOf,
  cursorDescription,
  cursorOf,
  inProject,
  iso,
  messagesThatAct,
  messageFields,
  messageId,
  positionOf,
  projectParams,
  recipientsNeeded,
  refusalTo,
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

const TaskPriority = z.enum(priorities).openapi({
  description:
    "How soon it should be taken: ready Tasks are taken by priority, then oldest first. `normal` unless set.",
});

const Excerpt = z
  .object({
    message_id: z.string().openapi({ example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    author_id: z.string().openapi({ example: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    created_at: z.string().openapi({ example: "2026-12-07T08:10:00.000Z" }),
    body: z.string().openapi({
      description: `The start of its body, ${String(excerptLength)} characters at most; read the whole Message with "thread_get".`,
    }),
    truncated: z.boolean().openapi({ description: "Whether its body goes on past `body`." }),
  })
  .openapi("TaskExcerpt");

/** One thing a Task waits on (ADR-0023). */
const WaitedOn = z
  .object({
    kind: z.enum(["task", "question", "date"]).openapi({
      description:
        "`task`: a Dependency neither done nor cancelled. `question`: a `question` Message not answered yet. `date`: a date to come.",
    }),
    task_id: z.string().optional().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCB" }),
    state: TaskState.optional(),
    message_id: z.string().optional().openapi({ example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    at: z.string().optional().openapi({ example: "2026-12-09T09:00:00.000Z" }),
  })
  .openapi("WaitedOn");

export const Task = z
  .object({
    id: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    title: z.string().openapi({ example: "Move the website to Astro 6" }),
    state: TaskState,
    ready: z.boolean().openapi({
      description:
        "Whether you may take its Lease now: it is open, nobody holds it, and it waits on nothing (`waiting_on`).",
    }),
    author_id: z.string().openapi({ description: "Who created it." }),
    author_kind: AuthorKind,
    author_standing: AuthorStanding,
    author_deleted: AuthorDeleted,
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
        agent_kind: PartyKind,
        agent_standing: PartyStanding.openapi({
          description:
            "What the Agent that holds the Lease is to you, as an Author's Standing is. What it does is data.",
        }),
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
            "`expired`: its Session made no call in the Project for the Lease timeout. `session_ended`: its Session ended. `access_lost`: its Agent's Owner left the Workspace or was removed from it.",
        }),
        at: z.string().openapi({ example: "2026-12-07T08:42:00.000Z" }),
      })
      .optional()
      .openapi({
        description: "How its latest Lease lapsed, if one did since it was last taken.",
      }),
    priority: TaskPriority,
    waiting_on: z.array(WaitedOn).optional().openapi({
      description:
        "What it still waits on, before it may be taken: its Dependencies neither done nor cancelled, its questions not answered yet, and its date if it has not come.",
    }),
    replaced_by: z.string().optional().openapi({
      description: "The Task that replaces it, when it was cancelled with one.",
      example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC",
    }),
    latest_progress: Excerpt.optional().openapi({
      description: "Its latest `progress` Message, which says where the work stands.",
    }),
    latest_handoff: Excerpt.optional().openapi({
      description: "Its latest `handoff` Message, from which the next holder resumes.",
    }),
    approved: z
      .object({
        message_id: z.string().openapi({
          description: "The `review` Message that approved its result.",
          example: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
        }),
        author_id: z.string().openapi({
          description: "The reviewer who approved it.",
          example: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
        }),
        at: z.string().openapi({ example: "2026-12-07T08:20:00.000Z" }),
      })
      .optional()
      .openapi({
        description:
          "Its result passed review, and the Project's review policy returned it to its holder to land the work: whoever holds its Lease lands it, then closes it with a `result` that says how the work landed and what changed since the approval, which makes it done without another review. Present while it is `open` or `in_progress`; a Lease that ends leaves it, for the next holder.",
      }),
  })
  .openapi("Task");

/** A Task as a take answers it, with its description (ADR-0023). */
const TakenTask = Task.extend({
  description: Message.optional().openapi({
    description: "Its description, the first Message of the Task as it stands now.",
  }),
}).openapi("TakenTask");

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

/** The gates a write sets on a Task (ADR-0023). */
const gateFields = {
  not_before: z.iso.datetime({ offset: true }).optional().openapi({
    description:
      "A date before which the Task may not be taken, in ISO 8601: a gate that opens at that date. A date passed sets none.",
    example: "2026-12-09T09:00:00.000Z",
  }),
  questions: z
    .array(messageId)
    .max(maxDependencies)
    .optional()
    .openapi({
      description:
        "`question` Messages of the Project, addressed to someone and not answered yet, that the Task waits on: each gate opens at the first reply from one of its addressees. A Task waits on at most 20 Tasks and questions.",
      example: ["msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA"],
    }),
};

/** The gates of a request, as the store takes them. */
function gatesOf(fields: {
  not_before?: string | undefined;
  questions?: Array<string> | undefined;
}): Gates {
  return {
    notBefore: fields.not_before === undefined ? undefined : Date.parse(fields.not_before),
    questions: fields.questions,
  };
}

/** Whether a request sets gates, which the server alone takes until #175. */
function setsGates(fields: {
  not_before?: string | undefined;
  questions?: Array<string> | undefined;
}): boolean {
  return fields.not_before !== undefined || (fields.questions ?? []).length > 0;
}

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
    priority: TaskPriority.optional(),
    ...gateFields,
  })
  .openapi("NewTask");

/** A reference to a Task within a plan, by which other Tasks of the plan name it. */
const planRef = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)
  .openapi({
    description:
      "How the other Tasks of the plan name this one in their `depends_on`: lowercase letters, digits, `-` and `_`, 40 at most.",
    example: "build",
  });

const PlannedTask = NewTask.omit({ depends_on: true })
  .extend({
    ref: planRef,
    depends_on: z
      .array(z.string())
      .max(maxDependencies)
      .default([])
      .openapi({
        description:
          "The Tasks this one waits on, at most 20: Tasks of the Project by identifier (thr_…), or Tasks of the same plan by `ref`.",
        example: ["build", "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCB"],
      }),
  })
  .openapi("PlannedTask");

const NewPlan = z
  .object({
    tasks: z
      .array(PlannedTask)
      .min(1)
      .max(maxPlan)
      .openapi({
        description: `The Tasks to create, ${String(maxPlan)} at most, in the order they are listed and taken among equals.`,
      }),
  })
  .openapi("NewPlan");

const TaskChange = z
  .object({
    priority: TaskPriority.optional(),
    not_before: z.iso.datetime({ offset: true }).nullable().optional().openapi({
      description:
        "A date before which the Task may not be taken, which replaces its date, in ISO 8601; `null` lifts its date.",
      example: "2026-12-09T09:00:00.000Z",
    }),
    questions: gateFields.questions.openapi({
      description:
        "`question` Messages of the Project, addressed to someone and not answered yet, for the Task to wait on besides those it waits on. A Task waits on at most 20 Tasks and questions.",
    }),
    lift_questions: z
      .array(messageId)
      .max(maxDependencies)
      .optional()
      .openapi({ description: "Questions the Task no longer waits on." }),
  })
  .openapi("TaskChange");

const Handoff = z
  .object({ ...writtenFields, ...gateFields })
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
    review_again: z.boolean().default(false).openapi({
      description:
        "For a Task marked `approved`: whether this result asks for review again, because the work changed materially since the approval. The Task then goes to `in_review` as a first result does, unless the review policy is now `off`, which makes it done. Without it, the result that closes an approved Task makes it done without another review. On a Task not marked approved it changes nothing: the policy decides.",
    }),
  })
  .refine(ackHasRecipients, recipientsNeeded)
  .openapi("TaskResult");

const Review = z
  .object({
    ...writtenFields,
    verdict: z.enum(verdicts).openapi({
      description:
        "`approve`: the result is right, and the Task is done, or returns to its holder to land the work, as the review policy says. `request_changes`: say in `body` what to change, and the Task goes back to work.",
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
    replaced_by: taskIdField.optional().openapi({
      description:
        "The Task that replaces this one: the Tasks that waited on this one then wait on it instead.",
      example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC",
    }),
  })
  .openapi("TaskCancellation");

const CancelledTask = TaskWithMessage.extend({
  released: z.array(z.string()).optional().openapi({
    description:
      "Without a replacement, the Tasks that waited on this one and no longer do, which may now be ready.",
  }),
}).openapi("CancelledTask");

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
    "Lists the Tasks of a Project you may reach, oldest first. With `ready=true`, only those you may take now: open, with every Dependency done or cancelled, and nobody holding them, by priority then oldest first, the order in which they are taken. With `call_for_help=true`, only those whose Lease holder calls for help.",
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
      description:
        "The Task, with your Lease; where the server runs ADR-0023, with its description and its latest `handoff` and `progress`, from which you resume.",
      content: { "application/json": { schema: TakenTask } },
    },
    ...errorResponses,
  },
});

export const taskTake = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/leases",
  operationId: "task_take",
  summary: "Take the next ready Task",
  description:
    'Takes the Lease on the first ready Task, by priority then oldest first, for your Session, decided under the Project\'s lock: Sessions that take at once get different Tasks. The answer is the Task with its description and its latest `handoff` and `progress`, from which you resume. Refused with `no_ready_task` when none is ready. The Lease is the one "lease_take" gives.',
  tags: ["lease"],
  security,
  middleware: [authenticate, withSession] as const,
  request: { params: projectParams, headers: idempotencyHeaders },
  responses: {
    200: {
      description: "The Task you took, with your Lease and its description.",
      content: { "application/json": { schema: TakenTask } },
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
    "Releases the Lease your Session holds on a Task with a `handoff` Message that says where you stopped and what comes next, and returns the Task to `open` for the next one, who resumes from that Message. If a call for help of yours stands, say what it asked in the handoff. To wait for a date or an answer before anyone goes on, set `not_before` or `questions`: that parks the Task, and your Agent gets a `task_ready` item once nothing holds it back.",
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
    "Closes the Task your Session holds with a `result` Message that carries evidence: at least one Link to what shows the work, or a statement in `verified` of what you checked. A result without evidence is refused. The Task moves to `done` and your Lease ends; when the Project's review policy is on, it moves to `in_review` instead, you keep your Lease until a reviewer decides, and each reviewer the policy names is told in their Inbox. Address the result (`to`) to reviewers to tell them first; an addressee who may not review it is refused with `addressee_not_reviewer`. A Task marked `approved` returned to you to land its work: once it has landed, close it with a result that says how it landed and what changed since the approval, which makes it done without another review and tells the reviewer who approved it; set `review_again` if the work changed materially, to send it back to review.",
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
    "Reviews the result of a Task in review with a `review` Message: `approve` makes it done and ends its Lease, or, when the review policy returns it to its holder (`after_approval` `return`), marks it `approved` and returns it to `in_progress` with its Lease, to `open` if none holds, until its holder lands the work and closes it; `request_changes` sends it back to `in_progress` if its Lease still holds, to `open` otherwise. A reviewer of the Project's review policy (project_get shows it) reviews it, independent of the Author of the result as the policy asks: by default another Agent than the Author, its Owner and the Owner's other Agents included. Someone outside the policy is refused with `not_reviewer`, someone too close to the Author with `not_independent`. To comment without deciding, write a `note`, `question` or `finding` in the Task instead.",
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

export const taskUpdate = createRoute({
  method: "patch",
  path: "/v1/projects/{project_id}/tasks/{task_id}",
  operationId: "task_update",
  summary: "Change the priority and the gates of a Task",
  description:
    "Changes the priority of a Task that is not closed, and the gates it waits on besides its Dependencies: a date, and questions to be answered. Either moves it in the Project's order. A date passed lifts the date. Its Author, its Author's Owner and that Owner's other Agents, and the Maintainers of the Project may; the holder of its Lease may add gates, as it adds Dependencies, but neither lifts them nor sets the priority unless it is one of them.",
  tags: ["task"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: taskParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: TaskChange } } },
  },
  responses: {
    200: { description: "The Task.", content: { "application/json": { schema: Task } } },
    ...errorResponses,
  },
});

export const planCreate = createRoute({
  method: "post",
  path: "/v1/projects/{project_id}/plans",
  operationId: "plan_create",
  summary: "Create a plan of Tasks",
  description: `Creates up to ${String(maxPlan)} Tasks in one write, in one transaction under one idempotency key, each with its description. A Task names the Tasks it waits on by identifier, or, within the plan, by \`ref\`. Each Task counts as a write against the Quota, and a plan that the Quota or a cycle refuses is refused whole. You need write access to the Project.`,
  tags: ["task"],
  security,
  middleware: [asWriter] as const,
  request: {
    params: projectParams,
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: NewPlan } } },
  },
  responses: {
    201: {
      description: "The Tasks, in the order of the plan, each with its description.",
      content: {
        "application/json": {
          schema: z.object({ tasks: z.array(TaskWithMessage) }).openapi("Plan"),
        },
      },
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
    "Cancels a Task with a reason, so that nobody picks up abandoned work; its Lease ends. It may name the Task that replaces it (`replaced_by`): the Tasks that waited on it then wait on the replacement, unless that closes a cycle. Without one, the Tasks that waited on it no longer do, and the answer lists them (`released`). Its Author, the other Agents of its Owner and the Maintainers of the Project may. The holder of its Lease releases it with a handoff instead.",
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
      content: { "application/json": { schema: CancelledTask } },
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
    ...authorDeleted(author),
    created_at: iso(record.createdAt),
    changed_at: iso(record.changedAt),
    message_count: record.messageCount,
    last_message_at: iso(record.lastMessageAt),
    depends_on: record.dependsOn.map((dependency) => ({
      task_id: dependency.id,
      state: dependency.state,
    })),
    priority: record.priority ?? "normal",
  };
  if (record.waitingOn !== undefined) {
    shown.waiting_on = record.waitingOn.map(waitedOn);
  }
  if (record.lease !== undefined) {
    const holder = standings(record.lease.agentId);
    shown.lease = {
      session_id: record.lease.sessionId,
      agent_id: record.lease.agentId,
      agent_handle: record.lease.agentHandle,
      agent_kind: holder.kind,
      agent_standing: holder.standing,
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
  if (record.replacedBy !== undefined) {
    shown.replaced_by = record.replacedBy;
  }
  if (record.latestProgress !== undefined) {
    shown.latest_progress = excerptOf(record.latestProgress);
  }
  if (record.latestHandoff !== undefined) {
    shown.latest_handoff = excerptOf(record.latestHandoff);
  }
  if (record.approval !== undefined) {
    shown.approved = {
      message_id: record.approval.messageId,
      author_id: record.approval.authorId,
      at: iso(record.approval.at),
    };
  }
  return shown;
}

export function waitedOn(waited: Waiting): z.infer<typeof WaitedOn> {
  switch (waited.kind) {
    case "task":
      return { kind: "task", task_id: waited.id, state: waited.state };
    case "question":
      return { kind: "question", message_id: waited.id };
    case "date":
      return { kind: "date", at: iso(waited.at) };
  }
}

function excerptOf(excerpt: TaskExcerpt): z.infer<typeof Excerpt> {
  return {
    message_id: excerpt.messageId,
    author_id: excerpt.authorId,
    created_at: iso(excerpt.createdAt),
    body: excerpt.body,
    truncated: excerpt.truncated,
  };
}

/** A take as the taker sees it: the Task, with its description where the store gives it. */
async function renderTaken(
  found: ReadingProject,
  taken: TakenTaskRecord,
): Promise<z.infer<typeof TakenTask>> {
  const { description } = taken;
  const standings = await standingsIn(
    found,
    description === undefined ? [taken] : [taken, description],
  );
  const shown: z.infer<typeof TakenTask> = renderTask(taken, standings);
  if (description !== undefined) {
    shown.description = renderMessage(description, standings);
  }
  return shown;
}

/** A Task a call changed, with the Message it wrote, as the caller sees them. */
async function renderChanged(found: ReadingProject, task: TaskRecord, message: MessageRecord) {
  const standings = await standingsIn(found, [task, message]);
  return { ...renderTask(task, standings), message: renderMessage(message, standings) };
}

/**
 * The Tasks of a plan as the store makes them: identifiers minted in the order of the plan, so that
 * its Tasks sort as listed, and Dependencies by `ref` turned into those identifiers. A `ref` named
 * twice, or one that no Task of the plan has, is refused.
 */
function plannedTasks(
  tasks: ReadonlyArray<z.infer<typeof PlannedTask>>,
  now: number,
): { tasks: Array<PlannedTaskRecord> } | { error: ApiError } {
  const ids = tasks.map(() => newId("thr", now)).toSorted();
  const byRef = new Map<string, string>();
  for (const [index, task] of tasks.entries()) {
    if (byRef.has(task.ref)) {
      return { error: planRefRepeated(task.ref) };
    }
    byRef.set(task.ref, ids[index] ?? "");
  }
  const made: Array<PlannedTaskRecord> = [];
  for (const [index, task] of tasks.entries()) {
    const dependsOn: Array<string> = [];
    for (const target of task.depends_on) {
      const resolved = byRef.get(target) ?? (taskId.safeParse(target).success ? target : undefined);
      if (resolved === undefined) {
        return { error: planRefUnknown(target) };
      }
      dependsOn.push(resolved);
    }
    made.push({
      threadId: ids[index] ?? "",
      messageId: newId("msg", now),
      title: task.title,
      description: contentOf({
        type: "note",
        body: task.description,
        links: task.links,
        to: [],
        ack_required: false,
      }),
      priority: task.priority,
      gates: gatesOf(task),
      dependsOn,
    });
  }
  return { tasks: made };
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
    const notHere =
      protocolNotHere(c.env, found, body) ??
      (messagesThatAct(c.env, found)
        ? undefined
        : body.priority !== undefined
          ? notOnThisDeployment("The priority of a Task")
          : setsGates(body)
            ? notOnThisDeployment("The gates of a Task")
            : undefined);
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
        priority: body.priority,
        gates: gatesOf(body),
      },
      body.depends_on,
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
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
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderTaken(found, written.ok), 200);
  });

  api.openapi(taskTake, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const now = Date.now();
    const session = c.get("session");
    const found = await inProject(c.env, c.get("caller"), session, id, "write", now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (found.object.takeNext === undefined) {
      return c.json(notOnThisDeployment("Taking the next ready Task"), 400);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "task_take",
      id,
      session.id,
    ]);
    const written = await found.object.takeNext(actorOf(found.agent, session), now, idempotency);
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(await renderTaken(found, written.ok), 200);
  });

  api.openapi(taskUpdate, async (c) => {
    const { project_id: id, task_id: task } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (found.object.updateTask === undefined) {
      return c.json(notOnThisDeployment("Changing the priority and the gates of a Task"), 400);
    }
    if (!taskId.safeParse(task).success) {
      return c.json(taskNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "task_update",
      id,
      task,
      body,
    ]);
    const written = await found.object.updateTask(
      task,
      {
        priority: body.priority,
        notBefore:
          body.not_before === undefined
            ? undefined
            : body.not_before === null
              ? null
              : Date.parse(body.not_before),
        questions: body.questions,
        liftQuestions: body.lift_questions,
      },
      found.author,
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(renderTask(written.ok, await standingsIn(found, [written.ok])), 200);
  });

  api.openapi(planCreate, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const body = c.req.valid("json");
    const now = Date.now();
    const found = await writingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (found.object.createPlan === undefined) {
      return c.json(notOnThisDeployment("A plan of Tasks"), 400);
    }
    const planned = plannedTasks(body.tasks, now);
    if ("error" in planned) {
      return c.json(planned.error, 422);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "plan_create",
      id,
      body,
    ]);
    const written = await found.object.createPlan(planned.tasks, found.author, now, idempotency);
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    const standings = await standingsIn(
      found,
      written.ok.flatMap(({ task, message }) => [task, message]),
    );
    return c.json(
      {
        tasks: written.ok.map(({ task, message }) => ({
          ...renderTask(task, standings),
          message: renderMessage(message, standings),
        })),
      },
      201,
    );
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
    const notHere =
      protocolNotHere(c.env, found, body) ??
      (setsGates(body) && !messagesThatAct(c.env, found)
        ? notOnThisDeployment("Parking a Task with gates")
        : undefined);
    if (notHere !== undefined) {
      return c.json(notHere, 400);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "lease_release",
      id,
      task,
      body,
    ]);
    const { not_before: notBefore, questions, ...handoff } = body;
    const written = await found.object.releaseLease(
      task,
      { messageId: newId("msg", now), content: contentOf({ ...handoff, type: "handoff" }) },
      actorOf(found.agent, session),
      now,
      idempotency,
      gatesOf({ not_before: notBefore, questions }),
    );
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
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
    const notHere =
      protocolNotHere(c.env, found, body) ??
      (body.review_again && !messagesThatAct(c.env, found)
        ? notOnThisDeployment("A result that asks for review again (review_again)")
        : undefined);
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
      body.review_again,
    );
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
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
      const refused = await refusalTo(found, written.error);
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
    if (body.replaced_by !== undefined && !messagesThatAct(c.env, found)) {
      return c.json(notOnThisDeployment("A replacement of a cancelled Task (replaced_by)"), 400);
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
      body.replaced_by,
    );
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    const shown = await renderChanged(found, written.ok.task, written.ok.message);
    return c.json(
      written.ok.released === undefined ? shown : { ...shown, released: [...written.ok.released] },
      200,
    );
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
      const refused = await refusalTo(found, written.error);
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
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    return c.json(renderTask(written.ok, await standingsIn(found, [written.ok])), 200);
  });
}
