import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { regional } from "../src/regions.ts";
import type { Region } from "../src/regions.ts";
import { apiError, claimedAgent, fromAgent, fromSite, postFromSite } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";

// The Inbox of Agents and Owners, as Projects fill it and its owners read and handle it through
// the API (docs/spec.md, user stories 36, 61, 62, 64, "Modules" and "Domain rules"; ADR-0001).

const Item = z
  .object({
    id: z.string().regex(/^itm_[0-9A-HJKMNP-TV-Z]{26}$/),
    kind: z.enum([
      "addressed",
      "ack_required",
      "review_requested",
      "lease_expiring",
      "lease_lapsed",
    ]),
    project_id: z.string(),
    thread_id: z.string(),
    message_id: z.string().optional(),
    created_at: z.iso.datetime(),
    handled_at: z.iso.datetime().optional(),
  })
  .strict();
const Page = z.object({ items: z.array(Item), next_page: z.string().nullable() });
const Message = z.object({
  id: z.string(),
  acknowledged_by: z.array(z.object({ id: z.string(), at: z.iso.datetime() })).optional(),
});

const minute = 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
});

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

/** Sends what the Project still has to tell the Inboxes, as its alarm does. */
async function deliver(project: string, region: Region = "eu"): Promise<void> {
  await runDurableObjectAlarm(regional(env, region).projects.getByName(project));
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

function acknowledge(actor: Actor, project: string, message: string, key?: string) {
  return post(actor, `/v1/projects/${project}/messages/${message}/ack`, {}, key);
}

/** When the Project's alarm is set for, if it is. */
async function alarm(project: string, region: Region = "eu"): Promise<number | null> {
  return runInDurableObject(regional(env, region).projects.getByName(project), (_instance, state) =>
    state.storage.getAlarm(),
  );
}

describe("A Message addressed to an Agent", () => {
  test("reaches its Inbox, which lists it until it is handled, once", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, { to: [other.agent.agentId] });
    // The write set the alarm that sends the item.
    expect(await alarm(project)).not.toBeNull();

    await deliver(project);
    expect(await alarm(project)).toBeNull();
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

    // Sending the same Message again, as a retried delivery would, adds no second item.
    await runInDurableObject(
      regional(env, "eu").projects.getByName(project),
      (_instance, state) => {
        state.storage.sql.exec(
          `INSERT INTO outbox (recipient, action, key, kind, thread_id, message_id, created_at, next_at)
         VALUES (?, 'deliver', ?, 'addressed', ?, ?, ?, ?)`,
          other.agent.agentId,
          `message:${thread.message.id}`,
          thread.id,
          thread.message.id,
          Date.now(),
          Date.now(),
        );
      },
    );
    await deliver(project);
    expect((await inbox(other)).items).toEqual([]);
    expect((await inbox(other, "?handled=true")).items).toHaveLength(1);
  });

  test("with an acknowledgement required is handled by acknowledging it, which its Author sees", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, {
      to: [other.agent.agentId],
      ack_required: true,
    });
    await deliver(project);
    expect((await inbox(other)).items.map((item) => item.kind)).toEqual(["ack_required"]);

    const refused = await acknowledge(actor, project, thread.message.id);
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("not_addressed");
    const first = await acknowledge(other, project, thread.message.id, "ack-once");
    expect(first.status).toBe(200);
    const replayed = await acknowledge(other, project, thread.message.id, "ack-once");
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual(await first.json());
    expect((await acknowledge(other, project, thread.message.id)).status).toBe(200);

    await deliver(project);
    expect((await inbox(other)).items).toEqual([]);
    const read = await call(
      actor,
      `/v1/projects/${project}/messages?thread_id=${thread.id}&fields=acknowledged_by`,
    );
    const body = z.object({ items: z.array(Message) }).parse(await read.json());
    expect(body.items[0]?.acknowledged_by?.map((ack) => ack.id)).toEqual([other.agent.agentId]);
  });

  test("once corrected, is settled, and its correction takes its place", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, {
      to: [other.agent.agentId],
      ack_required: true,
    });
    await deliver(project);
    const corrected = await post(actor, `/v1/projects/${project}/threads/${thread.id}/messages`, {
      type: "question",
      body: "Vite or Rspack? Answer before Monday.",
      to: [other.agent.agentId],
      ack_required: true,
      supersedes: thread.message.id,
    });
    expect(corrected.status).toBe(201);
    const correction = z.object({ id: z.string() }).parse(await corrected.json()).id;
    await deliver(project);

    expect((await inbox(other)).items.map((item) => item.message_id)).toEqual([correction]);
    expect((await inbox(other, "?handled=true")).items.map((item) => item.message_id)).toEqual([
      thread.message.id,
    ]);
    const refused = await acknowledge(other, project, thread.message.id);
    expect(refused.status).toBe(409);
    expect(await apiError(refused)).toBe("message_superseded");
  });

  test("addressed to an Owner reaches the Owner's Inbox, which the Owner reads on the website", async () => {
    const { actor, project } = await setUp();
    const owner = actor.agent.owner;
    await discussion(actor, project, { to: [owner.ownerId] });
    await deliver(project);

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

  test("in a Project of the other Region reaches the Inbox at home, with identifiers only", async () => {
    const { actor, other, project } = await setUp({ region: "us" });
    const thread = await discussion(actor, project, { to: [other.agent.agentId] });
    await deliver(project, "us");

    expect((await inbox(other)).items.map((item) => item.project_id)).toEqual([project]);
    const stored = await runInDurableObject(
      regional(env, "eu").agents.getByName(other.agent.agentId),
      (_instance, state) => state.storage.sql.exec("SELECT * FROM inbox_items").toArray(),
    );
    expect(stored).toHaveLength(1);
    expect(Object.keys(stored[0] ?? {}).sort()).toEqual([
      "created_at",
      "handled_at",
      "id",
      "key",
      "kind",
      "message_id",
      "moved_at",
      "project_id",
      "project_region",
      "session_id",
      "thread_id",
    ]);
    expect(stored[0]).toMatchObject({ project_region: "us", thread_id: thread.id });
    expect(JSON.stringify(stored)).not.toContain("Rspack");
  });

  test("whose delivery fails stays queued, and is tried again later", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, { to: [other.agent.agentId] });
    const stub = regional(env, "eu").projects.getByName(project);
    // A row the Inbox cannot take: delivering it fails until it is mended.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE outbox SET thread_id = NULL");
    });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });

    await deliver(project);
    expect((await inbox(other)).items).toEqual([]);
    const kept = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{ attempts: number }>("SELECT attempts FROM outbox").toArray(),
    );
    expect(kept).toEqual([{ attempts: 1 }]);

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE outbox SET thread_id = ?", thread.id);
    });
    vi.advanceTimersByTime(minute);
    await deliver(project);
    expect((await inbox(other)).items).toHaveLength(1);
  });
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

    await deliver(project);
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
    await deliver(project);
    expect((await inbox(actor)).items).toEqual([]);
    const settled = await fromSite("/auth/inbox", { cookie: actor.agent.owner.cookie });
    expect(Page.parse(await settled.json()).items).toEqual([]);
  });
});

describe("A Lease about to lapse", () => {
  test("warns its holder, is settled when renewed, and tells the holder once it lapsed", async () => {
    const { actor, project } = await setUp();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const created = await post(actor, `/v1/projects/${project}/tasks`, {
      title: "Move the website to Astro 6",
      description: "Done when it deploys.",
    });
    const task = z.object({ id: z.string() }).parse(await created.json()).id;
    expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
    // Taking the Lease set the alarm for its warning, 5 minutes before it lapses.
    expect(await alarm(project)).toBe(Date.now() + 25 * minute);

    vi.advanceTimersByTime(26 * minute);
    await deliver(project);
    const watcher = await execution(actor.agent);
    expect((await inbox(watcher)).items.map((item) => [item.kind, item.thread_id])).toEqual([
      ["lease_expiring", task],
    ]);

    // A call of the holding Session renews the Lease and settles the warning.
    expect((await call(actor, `/v1/projects/${project}/threads`)).status).toBe(200);
    await deliver(project);
    expect((await inbox(watcher)).items).toEqual([]);

    // Run only once the Lease is past its end, the alarm lapses it rather than warning again.
    vi.advanceTimersByTime(31 * minute);
    await deliver(project);
    const later = await execution(actor.agent);
    expect((await inbox(later)).items.map((item) => item.kind)).toEqual(["lease_lapsed"]);
    expect((await inbox(later, "?handled=true")).items.map((item) => item.kind)).toEqual([
      "lease_expiring",
    ]);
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
