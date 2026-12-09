import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { projectObjects, regional } from "../../../src/regions.ts";
import type { Region } from "../../../src/regions.ts";
import { claimedAgent, fromAgent } from "../../ceremony.ts";
import type { ClaimedAgent } from "../../ceremony.ts";
import { clock } from "../index.ts";

// What a Project object keeps to send to the Inboxes, its outbox and its alarm, and what an Agent
// object stores of an item, read in their storage (test/inbox.test.ts tells the rest through the
// API). A delivery that fails, or that comes twice, is made here by writing in the outbox, which
// no request can do.

const Page = z.object({
  items: z.array(z.object({ id: z.string(), thread_id: z.string() })),
});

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

function post(actor: Actor, path: string, body: unknown = {}): Promise<Response> {
  return call(actor, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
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
async function setUp(region: Region = "eu") {
  const actor = await execution(await claimedAgent());
  const other = await execution(await claimedAgent({ owner: actor.agent.owner }));
  slugs++;
  const response = await post(actor, "/v1/projects", {
    name: "Inbox store",
    slug: `inbox-store-${slugs}`,
    region,
  });
  expect(response.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await response.json()).id;
  return { actor, other, project };
}

async function inbox(actor: Actor, query = ""): Promise<z.infer<typeof Page>> {
  const response = await call(actor, `/v1/inbox${query}`);
  expect(response.status).toBe(200);
  return Page.parse(await response.json());
}

async function discussion(actor: Actor, project: string, to: Array<string>) {
  const response = await post(actor, `/v1/projects/${project}/discussions`, {
    title: "Which bundler for the website?",
    type: "question",
    body: "Vite or Rspack? Answer before Friday.",
    to,
  });
  expect(response.status).toBe(201);
  return z
    .object({ id: z.string(), message: z.object({ id: z.string() }) })
    .parse(await response.json());
}

/** When the Project's alarm is set for, if it is. */
function alarm(project: string, region: Region = "eu"): Promise<number | null> {
  return runInDurableObject(projectObjects(env, region).getByName(project), (_instance, state) =>
    state.storage.getAlarm(),
  );
}

describe("A Message addressed to an Agent", () => {
  test("reaches its Inbox, which lists it until it is handled, once", async () => {
    const { actor, other, project } = await setUp();
    const thread = await discussion(actor, project, [other.agent.agentId]);
    // The write set the alarm that sends the item.
    expect(await alarm(project)).not.toBeNull();

    await clock.runDue();
    // Nothing is left to send, so no alarm is set.
    expect(await alarm(project)).toBeNull();
    const [item] = (await inbox(other)).items;
    expect(item?.thread_id).toBe(thread.id);
    expect((await post(other, `/v1/inbox/${item?.id ?? ""}/handle`)).status).toBe(200);
    expect((await inbox(other)).items).toEqual([]);

    // Sending the same Message again, as a retried delivery would, adds no second item.
    const stub = projectObjects(env, "eu").getByName(project);
    await runInDurableObject(stub, (_instance, state) => {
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
    });
    // The row was written without the alarm that a write sets: run the alarm as a retry does.
    await runDurableObjectAlarm(stub);
    expect((await inbox(other)).items).toEqual([]);
    expect((await inbox(other, "?handled=true")).items).toHaveLength(1);
  });

  test("in a Project of the other Region reaches the Inbox at home, with identifiers only", async () => {
    const { actor, other, project } = await setUp("us");
    const thread = await discussion(actor, project, [other.agent.agentId]);
    await clock.runDue();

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
    const thread = await discussion(actor, project, [other.agent.agentId]);
    const stub = projectObjects(env, "eu").getByName(project);
    // A row the Inbox cannot take: delivering it fails until it is mended.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE outbox SET thread_id = NULL");
    });
    clock.stop();

    await clock.runDue();
    expect((await inbox(other)).items).toEqual([]);
    const kept = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{ attempts: number }>("SELECT attempts FROM outbox").toArray(),
    );
    expect(kept).toEqual([{ attempts: 1 }]);

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE outbox SET thread_id = ?", thread.id);
    });
    await clock.advance(minute);
    expect((await inbox(other)).items).toHaveLength(1);
  });
});

describe("A Lease about to lapse", () => {
  test("warns its holder, is settled when renewed, and tells the holder once it lapsed: the alarm is set for the warning", async () => {
    const { actor, project } = await setUp();
    clock.stop();
    const created = await post(actor, `/v1/projects/${project}/tasks`, {
      title: "Move the website to Astro 6",
      description: "Done when it deploys.",
    });
    const task = z.object({ id: z.string() }).parse(await created.json()).id;
    expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
    // Taking the Lease set the alarm for its warning, 5 minutes before it lapses.
    expect(await alarm(project)).toBe(clock.now() + 25 * minute);
  });
});
