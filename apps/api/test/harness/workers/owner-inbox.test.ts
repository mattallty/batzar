import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { regional } from "../../../src/regions.ts";
import { claimedAgent, fromAgent, fromSite } from "../../ceremony.ts";
import type { ClaimedAgent, SignedIn } from "../../ceremony.ts";
import { clock } from "../index.ts";

// The Inbox of an Owner when its Project tells it again of an item it already has, as the
// outbox does after a delivery that failed once the Inbox had it: the delivery is called on the
// Owner object itself, which no request can do (test/owner-inbox.test.ts tells the rest).

const Page = z.object({ items: z.array(z.object({ id: z.string() })) });
const Awaiting = z.object({ awaiting: z.number() });

function call(agent: ClaimedAgent, path: string, body: unknown): Promise<Response> {
  return fromAgent(path, {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function inbox(owner: SignedIn): Promise<z.infer<typeof Page>> {
  const response = await fromSite("/auth/inbox", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return Page.parse(await response.json());
}

async function awaiting(owner: SignedIn): Promise<number> {
  const response = await fromSite("/auth/inbox/awaiting", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return Awaiting.parse(await response.json()).awaiting;
}

describe("The Owner's Inbox", () => {
  test("loses an item marked handled for good, even when its Project tells of it again", async () => {
    const agent = await claimedAgent();
    const owner = agent.owner;
    const created = await call(agent, "/v1/projects", {
      name: "Owner's Inbox store",
      slug: `owner-inbox-store-${Date.now().toString(36)}`,
      region: "eu",
    });
    expect(created.status).toBe(201);
    const project = z.object({ id: z.string() }).parse(await created.json()).id;
    const response = await call(agent, `/v1/projects/${project}/discussions`, {
      title: "May I drop Node 24?",
      type: "question",
      body: "The CI matrix doubles our minutes.",
      to: [owner.ownerId],
      ack_required: true,
    });
    expect(response.status).toBe(201);
    const asked = z
      .object({ id: z.string(), message: z.object({ id: z.string() }) })
      .parse(await response.json());
    await clock.runDue();
    const [item] = (await inbox(owner)).items;

    const handled = await fromSite(`/auth/inbox/${item?.id ?? ""}/handle`, {
      method: "POST",
      cookie: owner.cookie,
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: "{}",
    });
    expect(handled.status).toBe(200);
    expect((await inbox(owner)).items).toEqual([]);

    // The same key delivered again, as the outbox does after a failure, adds nothing.
    await runInDurableObject(regional(env, "eu").owners.getByName(owner.ownerId), (instance) => {
      instance.deliver({
        key: `message:${asked.message.id}`,
        kind: "ack_required",
        projectId: project,
        projectRegion: "eu",
        threadId: asked.id,
        messageId: asked.message.id,
        at: Date.now(),
      });
    });
    expect((await inbox(owner)).items).toEqual([]);
    expect(await awaiting(owner)).toBe(0);
  });
});
