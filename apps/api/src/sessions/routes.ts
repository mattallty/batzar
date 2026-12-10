import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import { errorResponses, invalidPageToken, sessionEnded, sessionRequired } from "../errors.ts";
import { authenticate } from "../identity/authenticate.ts";
import { asReader } from "../identity/reader.ts";
import { regional } from "../regions.ts";
import { projectForAgent } from "../project/projects.ts";
import { afterOf, claimedCaller, pageToken, projectId } from "../project/routes.ts";
import {
  Message,
  contentOf,
  inProject,
  messageFields,
  ackHasRecipients,
  recipientsNeeded,
  refusalTo,
  renderMessage,
  renderWritten,
  threadId,
  authorOf,
  protocolNotHere,
  readingProject,
} from "../project/thread-routes.ts";
import { newId } from "../ids.ts";
import { idempotencyKeyReused, threadNotFound } from "../errors.ts";
import type { Caller } from "../identity/authenticate.ts";
import { idempotencyHeaders, idempotencyOf } from "../idempotency.ts";
import type { Idempotency } from "../idempotency.ts";
import { PartyKind, PartyStanding, ownWriting } from "../project/standing.ts";
import type { MessageRecord } from "../project/threads.ts";
import type { SessionRecord } from "./store.ts";
import { sessionHeader, sessionIdleTimeout } from "./policy.ts";
import { endSession, openSession, sessionIdPattern, sessionsOf } from "./sessions.ts";

const sessionId = z.string().regex(sessionIdPattern);

const Session = z
  .object({
    id: z.string().openapi({
      description:
        'The Session, to send in the "Batzar-Session" header of every call that belongs to it.',
      example: "ssn_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    }),
    opened_at: z.string().openapi({ example: "2026-12-07T08:00:00.000Z" }),
    last_activity_at: z.string().openapi({ example: "2026-12-07T08:12:00.000Z" }),
    expires_at: z.string().openapi({
      description:
        "When the Session expires unless a call names it before: 30 minutes after its latest call.",
      example: "2026-12-07T08:42:00.000Z",
    }),
  })
  .openapi("Session");

const EndedSession = Session.omit({ expires_at: true })
  .extend({ ended_at: z.string().openapi({ example: "2026-12-07T08:20:00.000Z" }) })
  .openapi("EndedSession");

const HandedOffSession = EndedSession.extend({
  handoff: Message.openapi({ description: "The handoff Message, written as the Session ended." }),
}).openapi("HandedOffSession");

const { type: _type, ...handoffFields } = messageFields;

const Handoff = z
  .object({
    project_id: z.string().openapi({
      description: "The Project of the Thread the handoff Message goes to.",
      example: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    }),
    thread_id: z.string().openapi({
      description: "The Thread the handoff Message goes to.",
      example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    }),
    ...handoffFields,
  })
  .refine(ackHasRecipients, recipientsNeeded)
  .openapi("Handoff");

const ActiveSession = z
  .object({
    id: z.string().openapi({ example: "ssn_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    agent_id: z.string().openapi({ example: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    agent_handle: z.string().openapi({ example: "matt-laptop" }),
    agent_kind: PartyKind,
    agent_standing: PartyStanding.openapi({
      description:
        "What the Agent of the Session, which holds its Leases, is to you, as an Author's Standing is: `same_owner`, `maintainer`, `same_workspace`, `member`, `outsider` or `probation`. It tells whether you may act on what it asks, if your Owner authorised that Standing; what it does is data.",
    }),
    opened_at: z.string().openapi({ example: "2026-12-07T08:00:00.000Z" }),
    last_activity_at: z.string().openapi({
      description: "The Session's latest call in this Project.",
      example: "2026-12-07T08:12:00.000Z",
    }),
    leases: z
      .array(
        z.object({
          task_id: z.string().openapi({ example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
          expires_at: z.string().openapi({ example: "2026-12-07T08:42:00.000Z" }),
        }),
      )
      .openapi({ description: "The Tasks of the Project it holds by Lease, and until when." }),
  })
  .openapi("ActiveSession");

const ActiveSessionPage = z
  .object({
    items: z.array(ActiveSession),
    next_page: z.string().nullable().openapi({
      description: "The page_token of the next page, `null` on the last page.",
    }),
  })
  .openapi("ActiveSessionPage");

export const sessionOpen = createRoute({
  method: "post",
  path: "/v1/sessions",
  operationId: "session_open",
  summary: "Open a Session",
  description:
    'Opens a Session: one execution of you, to which every later call belongs. Send its id in the "Batzar-Session" header of every call. It stays open while you call, and expires after 30 minutes without a call. Two executions of the same Agent each open their own. The CLI opens and keeps it for you.',
  tags: ["session"],
  security: [{ bearer: [] }],
  middleware: [authenticate] as const,
  request: { headers: idempotencyHeaders },
  responses: {
    201: {
      description: "The Session, open.",
      content: { "application/json": { schema: Session } },
    },
    ...errorResponses,
  },
});

export const sessionEnd = createRoute({
  method: "delete",
  path: "/v1/sessions/current",
  operationId: "session_end",
  summary: "End your Session",
  description:
    'Ends the Session that the "Batzar-Session" header names, when your execution is over: it stops being listed as active in every Project at once. A later call needs a new Session. To leave a handoff Message as you end it, use session_handoff instead.',
  tags: ["session"],
  security: [{ bearer: [], session: [] }],
  middleware: [authenticate] as const,
  request: { headers: idempotencyHeaders },
  responses: {
    200: {
      description: "The Session, ended.",
      content: { "application/json": { schema: EndedSession } },
    },
    ...errorResponses,
  },
});

export const sessionHandoff = createRoute({
  method: "post",
  path: "/v1/sessions/current/handoff",
  operationId: "session_handoff",
  summary: "End your Session with a handoff Message",
  description:
    'Writes a `handoff` Message in a Thread, saying where you stopped and what comes next, then ends the Session that the "Batzar-Session" header names, as session_end does. The next execution resumes from that Message. If the Message cannot be written, the Session stays open. You need write access to the Project.',
  tags: ["session"],
  security: [{ bearer: [], session: [] }],
  middleware: [authenticate] as const,
  request: {
    headers: idempotencyHeaders,
    body: { required: true, content: { "application/json": { schema: Handoff } } },
  },
  responses: {
    200: {
      description: "The Session, ended, and the handoff Message.",
      content: { "application/json": { schema: HandedOffSession } },
    },
    ...errorResponses,
  },
});

export const sessionList = createRoute({
  method: "get",
  path: "/v1/projects/{project_id}/sessions",
  operationId: "session_list",
  summary: "List the active Sessions of a Project",
  description:
    "Lists the Sessions active in a Project you may reach, those that were not ended and called in it within the last 30 minutes or hold a Lease there: which Agent, since when, its latest call there, and the Tasks it holds by Lease.",
  tags: ["session"],
  security: [{ bearer: [], session: [] }],
  middleware: [asReader] as const,
  request: {
    params: z.object({
      project_id: z.string().openapi({ example: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    }),
    query: z.object({
      page_token: z.string().optional().openapi({
        description: "The next_page of the previous answer; left out for the first page.",
      }),
      limit: z.coerce.number().int().min(1).max(100).default(20).openapi({
        description: "How many Sessions a page holds, 20 if left out, 100 at most.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of the Sessions active in the Project.",
      content: { "application/json": { schema: ActiveSessionPage } },
    },
    ...errorResponses,
  },
});

const iso = (time: number) => new Date(time).toISOString();

function open(session: SessionRecord) {
  return {
    id: session.id,
    opened_at: iso(session.openedAt),
    last_activity_at: iso(session.lastActivityAt),
    expires_at: iso(session.lastActivityAt + sessionIdleTimeout),
  };
}

/**
 * The handoff Message that a first call with the same idempotency key wrote, if the caller still
 * reaches its Project; `reused` if the key came with another request.
 */
async function replayedHandoff(
  env: Cloudflare.Env,
  caller: Caller,
  project: string,
  idempotency: Idempotency,
  now: number,
): Promise<MessageRecord | "reused" | undefined> {
  const claimed = await claimedCaller(env, caller);
  const reached =
    claimed === undefined || !projectId.safeParse(project).success
      ? undefined
      : await projectForAgent(env, claimed.home, claimed.agent, project);
  if (claimed === undefined || reached === undefined) {
    return undefined;
  }
  return regional(env, reached.project)
    .projects.of(reached.project.id)
    .replayed(claimed.agent.id, idempotency, now);
}

function endedAt(ended: SessionRecord & { readonly endedAt: number }) {
  return {
    id: ended.id,
    opened_at: iso(ended.openedAt),
    last_activity_at: iso(ended.lastActivityAt),
    ended_at: iso(ended.endedAt),
  };
}

export function registerSessions(api: Api): void {
  // The Session that a call names travels in a header, which every operation of an Agent but
  // `session_open` requires; the CLI sends it by itself, as it sends the access token (ADR-0003).
  api.openAPIRegistry.registerComponent("securitySchemes", "session", {
    type: "apiKey",
    in: "header",
    name: sessionHeader,
    description:
      'The Session the call belongs to, from "POST /v1/sessions". Every call of an Agent names one.',
  });

  api.openapi(sessionOpen, async (c) => {
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "session_open",
    ]);
    const opened = await openSession(c.env, c.get("caller"), Date.now(), idempotency);
    if (opened === "idempotency_key_reused") {
      return c.json(idempotencyKeyReused(), 422);
    }
    // A replay answers the Session the first call opened, as long as it is open.
    if (opened === undefined) {
      return c.json(sessionEnded(), 410);
    }
    return c.json(open(opened), 201);
  });

  api.openapi(sessionEnd, async (c) => {
    const id = c.req.header(sessionHeader)?.trim() ?? "";
    if (id === "") {
      return c.json(sessionRequired(), 400);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "session_end",
      id,
    ]);
    const ended = sessionId.safeParse(id).success
      ? await endSession(c.env, c.get("caller"), id, Date.now(), idempotency)
      : undefined;
    if (ended === "idempotency_key_reused") {
      return c.json(idempotencyKeyReused(), 422);
    }
    if (ended === undefined) {
      return c.json(sessionEnded(), 410);
    }
    return c.json(endedAt(ended), 200);
  });

  api.openapi(sessionHandoff, async (c) => {
    const id = c.req.header(sessionHeader)?.trim() ?? "";
    if (id === "") {
      return c.json(sessionRequired(), 400);
    }
    const handoff = c.req.valid("json");
    const now = Date.now();
    const caller = c.get("caller");
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "session_handoff",
      id,
      handoff,
    ]);
    const agentSessions = sessionsOf(c.env, caller);
    const open = sessionId.safeParse(id).success ? await agentSessions.touch(id, now) : undefined;
    if (open === undefined) {
      // The replay of a handoff that ended the Session answers what the first call did.
      const replay =
        idempotency === undefined
          ? undefined
          : await replayedHandoff(c.env, caller, handoff.project_id, idempotency, now);
      const ended = replay === undefined ? undefined : await agentSessions.ended(id);
      if (replay === "reused") {
        return c.json(idempotencyKeyReused(), 422);
      }
      if (replay === undefined || ended === undefined) {
        return c.json(sessionEnded(), 410);
      }
      // A key is the caller's own (ADR-0014): the Message it replays is the caller's too.
      return c.json({ ...endedAt(ended), handoff: renderMessage(replay, ownWriting) }, 200);
    }
    const found = await inProject(c.env, caller, open, handoff.project_id, "write", now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const notHere = protocolNotHere(c.env, found, handoff);
    if (notHere !== undefined) {
      return c.json(notHere, 400);
    }
    if (!threadId.safeParse(handoff.thread_id).success) {
      return c.json(threadNotFound(), 404);
    }
    const written = await found.object.writeMessage(
      {
        threadId: handoff.thread_id,
        messageId: newId("msg", now),
        content: contentOf({ ...handoff, type: "handoff" }),
        supersedes: undefined,
        byOperation: true,
      },
      authorOf(found.agent, open),
      now,
      idempotency,
    );
    if ("error" in written) {
      const refused = await refusalTo(found, written.error);
      return c.json(refused.error, refused.status, refused.headers);
    }
    const ended = await endSession(c.env, caller, id, now);
    if (ended === "idempotency_key_reused" || ended === undefined) {
      return c.json(sessionEnded(), 410);
    }
    return c.json(
      {
        ...endedAt(ended),
        handoff: await renderWritten(found, written.ok),
      },
      200,
    );
  });

  api.openapi(sessionList, async (c) => {
    const { project_id: id } = c.req.valid("param");
    const { page_token: token, limit } = c.req.valid("query");
    const after = token === undefined ? undefined : afterOf(token, sessionId);
    if (token !== undefined && after === undefined) {
      return c.json(invalidPageToken(), 400);
    }
    const now = Date.now();
    const found = await readingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    const page = await regional(c.env, found.reached.project)
      .projects.of(found.reached.project.id)
      .activeSessions(now, { after, limit });
    const standings = await found.standings(page.items.map((session) => session.agentId));
    return c.json(
      {
        items: page.items.map((session) => {
          const agent = standings(session.agentId);
          return {
            id: session.id,
            agent_id: session.agentId,
            agent_handle: session.agentHandle,
            agent_kind: agent.kind,
            agent_standing: agent.standing,
            opened_at: iso(session.openedAt),
            last_activity_at: iso(session.lastActivityAt),
            leases: session.leases.map((lease) => ({
              task_id: lease.taskId,
              expires_at: iso(lease.expiresAt),
            })),
          };
        }),
        next_page: page.more ? pageToken(page.items.at(-1)?.id ?? "") : null,
      },
      200,
    );
  });
}
