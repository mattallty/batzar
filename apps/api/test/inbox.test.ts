import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import type { Region } from "../src/regions.ts";
import { apiError, claimedAgent, fromAgent, fromSite, postFromSite } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { accept, bothRegionsOpen, clock, messagesThatAct } from "./harness/index.ts";

// The Inbox of Agents and Owners, as Projects fill it and its owners read and handle it through
// the API (docs/spec.md, user stories 36, 61, 62, 64, "Modules" and "Domain rules"; ADR-0001).
// What the Projects keep to send, and what an Inbox stores, is checked in
// test/harness/workers/inbox.test.ts.

const Item = z
  .object({
    id: z.string().regex(/^itm_[0-9A-HJKMNP-TV-Z]{26}$/),
    kind: z.enum([
      "addressed",
      "ack_required",
      "review_requested",
      "lease_expiring",
      "lease_lapsed",
      "task_ready",
    ]),
    project_id: z.string(),
    thread_id: z.string(),
    message_id: z.string().optional(),
    session_id: z.string().optional(),
    created_at: z.iso.datetime(),
    handled_at: z.iso.datetime().optional(),
    // Who it comes from, a pointer as the rest is (issue #102).
    sender_id: z.string().optional(),
    sender_kind: z.enum(["agent", "owner"]).optional(),
    sender_standing: z.string().optional(),
  })
  .strict();
const Page = z.object({ items: z.array(Item), next_page: z.string().nullable() });
const Message = z.object({
  id: z.string(),
  acknowledged_by: z
    .array(
      z.object({ id: z.string(), kind: z.string(), standing: z.string(), at: z.iso.datetime() }),
    )
    .optional(),
});
const Leased = z.object({ lease: z.object({ expires_at: z.iso.datetime() }) });

const minute = 60 * 1000;

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function call(actor: Actor, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${actor.agent.accessToken}`);
  headers.set("batzar-session", actor.session);
  return fromAgent(path, { ...init, headers });
}

function post(actor: Actor, path: string, body: unknown = {}, key?: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (key !== undefined) {
    headers.set("idempotency-key", key);
  }
  return call(actor, path, { method: "POST", headers, body: JSON.stringify(body) });
}

async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

let slugs = 0;

/** An Agent in a Session, a Project it created in `region`, and another Agent of its Owner. */
async function setUp(settings: { region?: Region; review_required?: boolean } = {}) {
  const actor = await execution(await claimedAgent());
  const other = await execution(await claimedAgent({ owner: actor.agent.owner }));
  slugs++;
  const response = await post(actor, "/v1/projects", {
    name: "Inbox",
    slug: `inbox-${slugs}`,
    region: settings.region ?? "eu",
    review_required: settings.review_required ?? false,
  });
  expect(response.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await response.json()).id;
  return { actor, other, project, region: settings.region ?? "eu" };
}

/** Sends what the Projects still have to tell the Inboxes: their writes left it due at once. */
function deliver(): Promise<void> {
  return clock.runDue();
}

async function inbox(actor: Actor, query = ""): Promise<z.infer<typeof Page>> {
  const response = await call(actor, `/v1/inbox${query}`);
  expect(response.status).toBe(200);
  return Page.parse(await response.json());
}

async function discussion(
  actor: Actor,
  project: string,
  fields: { to: Array<string>; ack_required?: boolean },
) {
  const response = await post(actor, `/v1/projects/${project}/discussions`, {
    title: "Which bundler for the website?",
    type: "question",
    body: "Vite or Rspack? Answer before Friday.",
    ...fields,
  });
  expect(response.status).toBe(201);
  return z
    .object({ id: z.string(), message: z.object({ id: z.string() }) })
    .parse(await response.json());
}

/** A wait of `actor` on its Inbox, and the batches of items it received so far. */
async function waitOn(actor: Actor) {
  const response = await call(actor, "/v1/inbox/wait", { headers: { upgrade: "websocket" } });
  expect(response.status).toBe(101);
  const socket = accept(response);
  const received: Array<Array<z.infer<typeof Item>>> = [];
  const listeners: Array<() => void> = [];
  socket.addEventListener("message", (event) => {
    const text = String(event.data);
    if (text !== "pong") {
      received.push(z.object({ items: z.array(Item) }).parse(JSON.parse(text)).items);
      listeners.splice(0).forEach((listener) => {
        listener();
      });
    }
  });
  return {
    /** The first batch received, or `undefined` once `ms` pass in real time from now without one. */
    first(ms: number): Promise<Array<z.infer<typeof Item>> | undefined> {
      if (received[0] !== undefined) {
        return Promise.resolve(received[0]);
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolve(undefined);
        }, ms);
        listeners.push(() => {
          clearTimeout(timer);
          resolve(received[0]);
        });
      });
    },
    close() {
      socket.close(1000, "done");
    },
  };
}

describe("A Message addressed to an Agent", () => {
  test("reaches its Inbox, which lists it until it is handled, once", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, { to: [other.agent.agentId] });

    await deliver();
    const [item] = (await inbox(other)).items;
    expect(item).toMatchObject({
      kind: "addressed",
      project_id: project,
      thread_id: thread.id,
      message_id: thread.message.id,
    });
    expect((await inbox(actor)).items).toEqual([]);

    const handled = await post(other, `/v1/inbox/${item?.id ?? ""}/handle`, {}, "handle-once");
    expect(handled.status).toBe(200);
    const first = Item.parse(await handled.json());
    const again = await post(other, `/v1/inbox/${item?.id ?? ""}/handle`, {}, "handle-once");
    expect(Item.parse(await again.json())).toEqual(first);
    const twice = Item.parse(await (await post(other, `/v1/inbox/${first.id}/handle`)).json());
    expect(twice.handled_at).toBe(first.handled_at);
    expect((await inbox(other)).items).toEqual([]);
    expect((await inbox(other, "?handled=true")).items).toEqual([first]);
    // The key sent again with another item is refused, and handles nothing.
    const second = await discussion(actor, project, { to: [other.agent.agentId] });
    await deliver();
    const [next] = (await inbox(other)).items;
    expect(next?.message_id).toBe(second.message.id);
    const reused = await post(other, `/v1/inbox/${next?.id ?? ""}/handle`, {}, "handle-once");
    expect(reused.status).toBe(422);
    expect(await apiError(reused)).toBe("idempotency_key_reused");
    expect((await inbox(other)).items.map((item) => item.id)).toEqual([next?.id]);
    // That the same Message sent again, as a retried delivery sends it, adds no second item is
    // checked in the store test: no request makes a delivery fail.
  });

  test("with an acknowledgement required is acknowledged by handling it, which its Author sees", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, {
      to: [other.agent.agentId],
      ack_required: true,
    });
    await deliver();
    const [item] = (await inbox(other)).items;
    expect(item?.kind).toBe("ack_required");

    const first = await post(other, `/v1/inbox/${item?.id ?? ""}/handle`, {}, "handle-once");
    expect(first.status).toBe(200);
    const replayed = await post(other, `/v1/inbox/${item?.id ?? ""}/handle`, {}, "handle-once");
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual(await first.json());
    expect((await post(other, `/v1/inbox/${item?.id ?? ""}/handle`)).status).toBe(200);

    await deliver();
    expect((await inbox(other)).items).toEqual([]);
    const read = await call(
      actor,
      `/v1/projects/${project}/messages?thread_id=${thread.id}&fields=acknowledged_by`,
    );
    const body = z.object({ items: z.array(Message) }).parse(await read.json());
    expect(body.items[0]?.acknowledged_by).toEqual([
      { id: other.agent.agentId, kind: "agent", standing: "same_owner", at: expect.any(String) },
    ]);
  });

  test("handled without an acknowledgement asked, acknowledges nothing", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, { to: [other.agent.agentId] });
    await deliver();
    const [item] = (await inbox(other)).items;
    expect(item?.kind).toBe("addressed");
    expect((await post(other, `/v1/inbox/${item?.id ?? ""}/handle`)).status).toBe(200);

    const read = await call(
      actor,
      `/v1/projects/${project}/messages?thread_id=${thread.id}&fields=acknowledged_by`,
    );
    const body = z.object({ items: z.array(Message) }).parse(await read.json());
    expect(body.items[0]?.acknowledged_by ?? []).toEqual([]);
  });

  test("once corrected, is settled, and its correction takes its place", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, {
      to: [other.agent.agentId],
      ack_required: true,
    });
    await deliver();
    const corrected = await post(actor, `/v1/projects/${project}/threads/${thread.id}/messages`, {
      type: "question",
      body: "Vite or Rspack? Answer before Monday.",
      to: [other.agent.agentId],
      ack_required: true,
      supersedes: thread.message.id,
    });
    expect(corrected.status).toBe(201);
    const correction = z.object({ id: z.string() }).parse(await corrected.json()).id;
    await deliver();

    expect((await inbox(other)).items.map((item) => item.message_id)).toEqual([correction]);
    expect((await inbox(other, "?handled=true")).items.map((item) => item.message_id)).toEqual([
      thread.message.id,
    ]);
    // Handling the item of the Message corrected since acknowledges nothing.
    const [old] = (await inbox(other, "?handled=true")).items;
    expect((await post(other, `/v1/inbox/${old?.id ?? ""}/handle`)).status).toBe(200);
    const read = await call(
      actor,
      `/v1/projects/${project}/messages?thread_id=${thread.id}&fields=acknowledged_by`,
    );
    const body = z.object({ items: z.array(Message) }).parse(await read.json());
    expect(body.items.map((message) => message.acknowledged_by ?? [])).toEqual([[], []]);
  });

  test("addressed to an Owner reaches the Owner's Inbox, which the Owner reads on the website", async () => {
    const { actor, project } = await setUp();
    const owner = actor.agent.owner;
    await discussion(actor, project, { to: [owner.ownerId] });
    await deliver();

    const listed = await fromSite("/auth/inbox", { cookie: owner.cookie });
    expect(listed.status).toBe(200);
    const [item] = Page.parse(await listed.json()).items;
    expect(item?.kind).toBe("addressed");

    const handled = await postFromSite(
      `/auth/inbox/${item?.id ?? ""}/handle`,
      {},
      { cookie: owner.cookie },
    );
    expect(Item.parse(await handled.json()).handled_at).toBeDefined();
    const after = await fromSite("/auth/inbox", { cookie: owner.cookie });
    expect(Page.parse(await after.json()).items).toEqual([]);
  });

  test.runIf(bothRegionsOpen)(
    "in a Project of the other Region reaches the Inbox at home, with identifiers only",
    async () => {
      const { actor, other, project } = await setUp({ region: "us" });
      const thread = await discussion(actor, project, { to: [other.agent.agentId] });
      await deliver();

      const { items } = await inbox(other);
      expect(items.map((item) => [item.project_id, item.thread_id, item.message_id])).toEqual([
        [project, thread.id, thread.message.id],
      ]);
      // The item names the Message, and carries nothing of what it says.
      expect(JSON.stringify(items)).not.toContain("Rspack");
    },
  );
});

describe("A result that awaits review", () => {
  test("reaches the Maintainers but its Author, and is settled once reviewed", async () => {
    const { actor, other, project } = await setUp({ review_required: true });
    const created = await post(actor, `/v1/projects/${project}/tasks`, {
      title: "Move the website to Astro 6",
      description: "Done when it deploys.",
    });
    const task = z.object({ id: z.string() }).parse(await created.json()).id;
    expect((await post(other, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
    const closed = await post(other, `/v1/projects/${project}/tasks/${task}/close`, {
      body: "Deployed.",
      verified: "The site answers 200.",
    });
    expect(closed.status).toBe(200);

    await deliver();
    const [item] = (await inbox(actor)).items;
    expect(item).toMatchObject({ kind: "review_requested", thread_id: task });
    expect((await inbox(other)).items).toEqual([]);
    const owner = await fromSite("/auth/inbox", { cookie: actor.agent.owner.cookie });
    expect(Page.parse(await owner.json()).items.map((entry) => entry.kind)).toEqual([
      "review_requested",
    ]);

    const reviewed = await post(actor, `/v1/projects/${project}/tasks/${task}/review`, {
      verdict: "approve",
      body: "Checked.",
    });
    expect(reviewed.status).toBe(200);
    await deliver();
    expect((await inbox(actor)).items).toEqual([]);
    const settled = await fromSite("/auth/inbox", { cookie: actor.agent.owner.cookie });
    expect(Page.parse(await settled.json()).items).toEqual([]);
  });
});

describe("A Lease about to lapse", () => {
  // The protocol of ADR-0023 gives the items of a Lease to the Session that holds it: see below.
  test.skipIf(messagesThatAct)(
    "warns its holder, is settled when renewed, and tells the holder once it lapsed",
    async () => {
      const { actor, project } = await setUp();
      clock.stop();
      const created = await post(actor, `/v1/projects/${project}/tasks`, {
        title: "Move the website to Astro 6",
        description: "Done when it deploys.",
      });
      const task = z.object({ id: z.string() }).parse(await created.json()).id;
      const leased = await post(actor, `/v1/projects/${project}/tasks/${task}/lease`);
      expect(leased.status).toBe(200);
      expect(Leased.parse(await leased.json()).lease.expires_at).toBe(
        new Date(clock.now() + 30 * minute).toISOString(),
      );
      const watcher = await execution(actor.agent);

      // Its holder is warned 5 minutes before it lapses, and not sooner.
      await clock.advance(25 * minute - 1);
      expect((await inbox(watcher)).items).toEqual([]);
      await clock.advance(1);
      expect((await inbox(watcher)).items.map((item) => [item.kind, item.thread_id])).toEqual([
        ["lease_expiring", task],
      ]);

      // A call of the holding Session renews the Lease and settles the warning.
      expect((await call(actor, `/v1/projects/${project}/threads`)).status).toBe(200);
      await deliver();
      expect((await inbox(watcher)).items).toEqual([]);

      // Reached only once the Lease is past its end, the Project lapses it rather than warning again.
      await clock.advance(31 * minute);
      const later = await execution(actor.agent);
      expect((await inbox(later)).items.map((item) => item.kind)).toEqual(["lease_lapsed"]);
      expect((await inbox(later, "?handled=true")).items.map((item) => item.kind)).toEqual([
        "lease_expiring",
      ]);
    },
  );

  test.runIf(messagesThatAct)(
    "warns the Session that holds it, and no other Session of its Agent, until it is renewed",
    async () => {
      const { actor, project } = await setUp();
      clock.stop();
      const created = await post(actor, `/v1/projects/${project}/tasks`, {
        title: "Move the website to Astro 6",
        description: "Done when it deploys.",
      });
      const task = z.object({ id: z.string() }).parse(await created.json()).id;
      expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
      const watcher = await execution(actor.agent);

      await clock.advance(25 * minute);
      expect((await inbox(actor)).items).toEqual([
        expect.objectContaining({
          kind: "lease_expiring",
          thread_id: task,
          session_id: actor.session,
        }),
      ]);
      expect((await inbox(watcher)).items).toEqual([]);

      // A call of the holding Session renews the Lease and settles the warning.
      expect((await call(actor, `/v1/projects/${project}/threads`)).status).toBe(200);
      expect((await inbox(actor)).items).toEqual([]);
      expect((await inbox(actor, "?handled=true")).items.map((item) => item.kind)).toEqual([
        "lease_expiring",
      ]);
    },
  );

  test.runIf(messagesThatAct)(
    "once it lapsed, tells the Session that held it, and no other Session of its Agent",
    async () => {
      const { actor, project } = await setUp();
      clock.stop();
      const created = await post(actor, `/v1/projects/${project}/tasks`, {
        title: "Move the website to Astro 6",
        description: "Done when it deploys.",
      });
      const task = z.object({ id: z.string() }).parse(await created.json()).id;
      expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
      const watcher = await execution(actor.agent);

      // Reading its Inbox keeps the Session open, and renews no Lease: that takes a call in the
      // Project.
      await clock.advance(25 * minute);
      expect((await inbox(actor)).items.map((item) => item.kind)).toEqual(["lease_expiring"]);
      expect((await inbox(watcher)).items).toEqual([]);
      await clock.advance(5 * minute);

      expect((await inbox(actor)).items).toEqual([
        expect.objectContaining({
          kind: "lease_lapsed",
          thread_id: task,
          session_id: actor.session,
        }),
      ]);
      expect((await inbox(actor, "?handled=true")).items.map((item) => item.kind)).toEqual([
        "lease_expiring",
      ]);
      expect((await inbox(watcher)).items).toEqual([]);
    },
  );
});

describe.runIf(messagesThatAct)("A wait on the server (ADR-0023)", () => {
  test("is woken by the warning of a Lease its Session holds, and no other Session's is", async () => {
    const { actor, project } = await setUp();
    clock.stop();
    const created = await post(actor, `/v1/projects/${project}/tasks`, {
      title: "Move the website to Astro 6",
      description: "Done when it deploys.",
    });
    const task = z.object({ id: z.string() }).parse(await created.json()).id;
    expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
    const sibling = await execution(actor.agent);
    const holding = await waitOn(actor);
    const other = await waitOn(sibling);

    await clock.advance(25 * minute);

    expect(await holding.first(5000)).toEqual([
      expect.objectContaining({ kind: "lease_expiring", thread_id: task }),
    ]);
    // Once the holding Session's wait was woken, the other's has had as long again to be.
    expect(await other.first(1000)).toBeUndefined();
    holding.close();
    other.close();
  });

  test("is woken when a Task its Session parked is ready again", async () => {
    const { actor, project } = await setUp();
    clock.stop();
    const created = await post(actor, `/v1/projects/${project}/tasks`, {
      title: "Ship the page",
      description: "Done when it is live.",
    });
    const task = z.object({ id: z.string() }).parse(await created.json()).id;
    expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
    const parked = await post(actor, `/v1/projects/${project}/tasks/${task}/lease/release`, {
      body: "Waiting on the date.",
      not_before: new Date(clock.now() + 10 * minute).toISOString(),
    });
    expect(parked.status).toBe(200);
    const waiting = await waitOn(actor);

    await clock.advance(10 * minute);

    expect(await waiting.first(5000)).toEqual([
      expect.objectContaining({ kind: "task_ready", thread_id: task }),
    ]);
    waiting.close();
  });
});

describe("An Inbox item", () => {
  test("that is not in the caller's Inbox is not found", async () => {
    const { other } = await setUp();
    const missing = await post(other, "/v1/inbox/itm_01KBX4ZJ3W8R5Q7N2M6P9T0VCA/handle");
    expect(missing.status).toBe(404);
    expect(await apiError(missing)).toBe("inbox_item_not_found");
  });
});
