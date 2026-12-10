import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import {
  errorResponses,
  idempotencyKeyReused,
  inboxItemNotFound,
  invalidPageToken,
  projectNotFound,
  websocketRequired,
} from "../errors.ts";
import { failure, ownerOfChange } from "../identity/claim-page.ts";
import { authenticate } from "../identity/authenticate.ts";
import type { Reader as Writer } from "../identity/reader.ts";
import type { Caller } from "../identity/authenticate.ts";
import { idempotencyHeaders, idempotencyOf } from "../idempotency.ts";
import { currentOwner } from "../owners/routes.ts";
import { holderPrefix } from "../project/holders.ts";
import { projectForAgent } from "../project/projects.ts";
import { afterOf, claimedCaller, pageToken, projectId } from "../project/routes.ts";
import { writingProject } from "../project/thread-routes.ts";
import { regional } from "../regions.ts";
import { sessionIdentity, withSession } from "../sessions/sessions.ts";
import { standingsFor } from "../project/standing.ts";
import type { Reader as StandingReader, Seen, Standings } from "../project/standing.ts";
import { ShownItem, renderItem } from "./inbox.ts";
import type { InboxItem as ItemRecord } from "./inbox.ts";

/**
 * The Inbox of the calling Agent (`inbox_list`, `inbox_handle`), and the same for a signed-in
 * Owner on the website's origin (`GET /auth/inbox`, `GET /auth/inbox/awaiting`,
 * `POST /auth/inbox/:id/handle`), outside
 * `/v1` and the OpenAPI document like the Owner's other pages.
 */

const itemId = z.string().regex(/^itm_[0-9A-HJKMNP-TV-Z]{26}$/);

export const InboxItem = ShownItem;

export const InboxPage = z
  .object({
    items: z.array(InboxItem),
    next_page: z.string().nullable().openapi({
      description: "The page_token of the next page, `null` on the last page.",
    }),
  })
  .openapi("InboxPage");

const pageQuery = z.object({
  handled: z.enum(["true", "false"]).default("false").openapi({
    description:
      "`false`, the default: the items that still await you. `true`: those marked handled.",
  }),
  page_token: z.string().optional().openapi({
    description: "The next_page of the previous answer; left out for the first page.",
  }),
  limit: z.coerce.number().int().min(1).max(100).default(20).openapi({
    description: "How many items a page holds, 20 if left out, 100 at most.",
  }),
  project_id: z.string().optional().openapi({
    description: "The items of this Project only; left out, those of every Project.",
  }),
});

export const inboxList = createRoute({
  method: "get",
  path: "/v1/inbox",
  operationId: "inbox_list",
  summary: "List what awaits you",
  description:
    "Lists the items of your Inbox across every Project, oldest first: Messages addressed to you, acknowledgements asked of you, results to review in Projects you maintain, and Leases of yours about to lapse or lapsed. An item points at what it is about; read that in its Project. Those still awaiting you by default.",
  tags: ["inbox"],
  security: [{ bearer: [], session: [] }],
  middleware: [authenticate, withSession] as const,
  request: { query: pageQuery },
  responses: {
    200: {
      description: "One page of your Inbox.",
      content: { "application/json": { schema: InboxPage } },
    },
    ...errorResponses,
  },
});

export const inboxHandle = createRoute({
  method: "post",
  path: "/v1/inbox/{item_id}/handle",
  operationId: "inbox_handle",
  summary: "Mark an item of your Inbox handled",
  description:
    "Marks an item of your Inbox handled, so that it no longer comes back. Marking it again changes nothing. Acknowledging a Message, reviewing a result or renewing a Lease marks its item handled for you.",
  tags: ["inbox"],
  security: [{ bearer: [], session: [] }],
  middleware: [authenticate, withSession] as const,
  request: {
    params: z.object({
      item_id: z.string().openapi({ example: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    }),
    headers: idempotencyHeaders,
  },
  responses: {
    200: {
      description: "The item, handled.",
      content: { "application/json": { schema: InboxItem } },
    },
    ...errorResponses,
  },
});

/** The Inbox of the calling Agent, as its Session `sessionId` reads it, in its identity's Region. */
export function agentInbox(env: Cloudflare.Env, caller: Caller, sessionId: string) {
  const identity = sessionIdentity(caller);
  return {
    inboxes: regional(env, identity).inboxes,
    reader: { agent: identity.id, sessionId },
  };
}

/**
 * What the parties of each item, its sender (#102) and whom it was meant for (#241), are to its
 * reader, where it is known (ADR-0008).
 */
export type Parties = (item: ItemRecord, id: string) => Seen | undefined;

/** The parties of `item` whose Standing its reader is told: its sender, and whom it was meant for. */
export function partiesOf(item: ItemRecord): Array<string> {
  return [item.senderId, item.meantForId].filter((id) => id !== undefined);
}

export function inboxPageOf(
  page: { items: ReadonlyArray<ItemRecord>; more: boolean },
  parties: Parties,
) {
  const last = page.items.at(-1);
  return {
    items: page.items.map((item) => renderItem(item, (id) => parties(item, id))),
    next_page: page.more && last !== undefined ? pageToken(last.id) : null,
  };
}

/**
 * What the parties of `items`, their senders and whom they were meant for, are to `reader`, each
 * in the Project of its item: the Project is read where it lives, and a party of a Project gone
 * since is left unsaid.
 */
export async function partiesSeen(
  env: Cloudflare.Env,
  reader: StandingReader,
  items: ReadonlyArray<ItemRecord>,
): Promise<Parties> {
  const byProject = new Map<string, Array<ItemRecord>>();
  for (const item of items) {
    if (partiesOf(item).length > 0) {
      byProject.set(item.projectId, [...(byProject.get(item.projectId) ?? []), item]);
    }
  }
  const seen = new Map<string, Standings>();
  await Promise.all(
    [...byProject.values()].map(async (sent) => {
      const [first] = sent;
      if (first === undefined) {
        return;
      }
      const project = await regional(env, first.projectRegion).projects.of(first.projectId).read();
      if (project !== undefined) {
        const ids = sent.flatMap(partiesOf);
        seen.set(first.projectId, await standingsFor(env, reader, project, ids));
      }
    }),
  );
  return (item, id) => seen.get(item.projectId)?.(id);
}

/** The calling Agent as the reader of Standings: itself and its Owner, once claimed. */
async function agentReader(env: Cloudflare.Env, caller: Caller): Promise<StandingReader> {
  const claimed = await claimedCaller(env, caller);
  const id = sessionIdentity(caller).id;
  return claimed === undefined
    ? { id, ownerId: id }
    : { id: claimed.agent.id, ownerId: claimed.agent.ownerId };
}

/**
 * Whether the calling Agent may wait on the Project `id`: it reaches it, and the Project stands,
 * which records the Agent as one whose wait a deletion closes (ADR-0017).
 */
async function reachable(env: Cloudflare.Env, caller: Caller, id: string): Promise<boolean> {
  if (!projectId.safeParse(id).success) {
    return false;
  }
  const claimed = await claimedCaller(env, caller);
  const reached =
    claimed === undefined ? undefined : await projectForAgent(env, claimed.home, claimed.agent, id);
  return (
    reached !== undefined &&
    claimed !== undefined &&
    (await regional(env, reached.project).projects.of(reached.project.id).listen(claimed.agent.id))
  );
}

/**
 * Acknowledges the Message of `item`, which `writer` just marked handled, when it asked for that
 * (ADR-0023): its Author then sees who acknowledged it, and when. Acknowledging again changes
 * nothing, so a handle sent again acknowledges again, which completes one that failed halfway. A
 * Message that no longer stands, corrected or deleted since, or a Project `writer` may no longer
 * write in, asks for nothing: the item stays handled.
 */
async function acknowledgeHandled(
  env: Cloudflare.Env,
  writer: Writer,
  item: ItemRecord,
  now: number,
): Promise<void> {
  // A Maintainer's item in place of someone who lost access acknowledges nothing for them (#241).
  if (
    item.kind !== "ack_required" ||
    item.messageId === undefined ||
    item.meantForId !== undefined
  ) {
    return;
  }
  const found = await writingProject(env, writer, item.projectId, now);
  if (!("error" in found)) {
    await found.object.acknowledge(item.messageId, found.author, now, undefined);
  }
}

export function registerInbox(api: Api): void {
  // The wait is a WebSocket, which OpenAPI does not describe: `batzar wait` is written by hand
  // (ADR-0003, ADR-0009). The Inbox store holds it: on the Workers runtime, an Agent object that
  // hibernates while the wait is idle.
  api.get("/v1/inbox/wait", authenticate, withSession, async (c) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return c.json(websocketRequired(), 426);
    }
    const project = c.req.query("project_id");
    if (project !== undefined && !(await reachable(c.env, c.get("caller"), project))) {
      // A Project deleted while a wait was open on it closes that wait; opened again, it ends here.
      return c.json(projectNotFound(), 404);
    }
    const { inboxes, reader } = agentInbox(c.env, c.get("caller"), c.get("session").id);
    return inboxes.wait(reader, project);
  });

  api.openapi(inboxList, async (c) => {
    const { handled, page_token: token, limit, project_id: project } = c.req.valid("query");
    if (project !== undefined && !projectId.safeParse(project).success) {
      return c.json(projectNotFound(), 404);
    }
    const after = token === undefined ? undefined : afterOf(token, itemId);
    if (token !== undefined && after === undefined) {
      return c.json(invalidPageToken(), 400);
    }
    const { inboxes, reader } = agentInbox(c.env, c.get("caller"), c.get("session").id);
    const page = await inboxes.list(reader, {
      handled: handled === "true",
      after,
      limit,
      projectId: project,
    });
    const self = await agentReader(c.env, c.get("caller"));
    return c.json(inboxPageOf(page, await partiesSeen(c.env, self, page.items)), 200);
  });

  api.openapi(inboxHandle, async (c) => {
    const { item_id: id } = c.req.valid("param");
    if (!itemId.safeParse(id).success) {
      return c.json(inboxItemNotFound(), 404);
    }
    const idempotency = await idempotencyOf(c.req.valid("header")["idempotency-key"], [
      "inbox_handle",
      id,
    ]);
    const { inboxes, reader } = agentInbox(c.env, c.get("caller"), c.get("session").id);
    const now = Date.now();
    const handled = await inboxes.handle(reader, id, now, idempotency);
    if (handled === "idempotency_key_reused") {
      return c.json(idempotencyKeyReused(), 422);
    }
    if (handled === undefined) {
      return c.json(inboxItemNotFound(), 404);
    }
    await acknowledgeHandled(
      c.env,
      { kind: "agent", caller: c.get("caller"), session: c.get("session") },
      handled,
      now,
    );
    const agent = c.get("caller").agent;
    if (handled.key.startsWith(holderPrefix) && agent !== undefined) {
      // An item for the holder of a Task, once handled, follows the Lease no more (ADR-0019).
      await regional(c.env, handled.projectRegion)
        .projects.of(handled.projectId)
        .holderHandled(handled.key, agent.id);
    }
    const parties = await partiesSeen(c.env, await agentReader(c.env, c.get("caller")), [handled]);
    return c.json(
      renderItem(handled, (id) => parties(handled, id)),
      200,
    );
  });

  api.get("/auth/inbox", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const query = pageQuery.safeParse(c.req.query());
    const after =
      query.data?.page_token === undefined ? undefined : afterOf(query.data.page_token, itemId);
    const project = query.data?.project_id;
    if (
      !query.success ||
      (query.data.page_token !== undefined && after === undefined) ||
      (project !== undefined && !projectId.safeParse(project).success)
    ) {
      return failure(
        c,
        400,
        "invalid_request",
        "The query of this request is not one the Inbox reads.",
        "Send handled=true or handled=false, a limit from 1 to 100, a page_token from the previous answer and a Project identifier.",
      );
    }
    const page = await regional(c.env, owner.region).inboxes.list(
      { owner: owner.ownerId },
      {
        handled: query.data.handled === "true",
        after,
        limit: query.data.limit,
        projectId: query.data.project_id,
      },
    );
    c.header("Cache-Control", "no-store");
    const self = { id: owner.ownerId, ownerId: owner.ownerId };
    return c.json(inboxPageOf(page, await partiesSeen(c.env, self, page.items)));
  });

  // How many items await the signed-in Owner: the count every signed-in page of the website shows.
  api.get("/auth/inbox/awaiting", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const awaiting = await regional(c.env, owner.region).inboxes.awaiting(
      { owner: owner.ownerId },
      undefined,
    );
    c.header("Cache-Control", "no-store");
    return c.json({ awaiting });
  });

  api.post("/auth/inbox/:id/handle", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const id = c.req.param("id");
    const now = Date.now();
    const handled = itemId.safeParse(id).success
      ? await regional(c.env, owner.region).inboxes.handle(
          { owner: owner.ownerId },
          id,
          now,
          undefined,
        )
      : undefined;
    c.header("Cache-Control", "no-store");
    // No idempotency key goes with it, so none is found reused.
    if (handled === undefined || handled === "idempotency_key_reused") {
      const error = inboxItemNotFound();
      return failure(c, 404, error.code, error.message, error.hint);
    }
    await acknowledgeHandled(
      c.env,
      { kind: "owner", ownerId: owner.ownerId, region: owner.region },
      handled,
      now,
    );
    const self = { id: owner.ownerId, ownerId: owner.ownerId };
    const parties = await partiesSeen(c.env, self, [handled]);
    return c.json(renderItem(handled, (id) => parties(handled, id)));
  });
}
