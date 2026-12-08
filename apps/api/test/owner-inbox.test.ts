import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { regional } from "../src/regions.ts";
import type { Region } from "../src/regions.ts";
import { apiError, claimedAgent, fromAgent, fromSite } from "./ceremony.ts";
import type { Call, ClaimedAgent, SignedIn } from "./ceremony.ts";

// The Owner's Inbox, as the website reads and settles it: the items that await a signed-in Owner
// across their Projects, how many there are, the acknowledgement of a Message addressed to them,
// and marking an item handled (docs/spec.md, user stories 36 and 64, "Domain rules"; ADR-0015).

const Item = z.object({
  id: z.string(),
  kind: z.string(),
  project_id: z.string(),
  thread_id: z.string(),
  message_id: z.string().optional(),
  handled_at: z.string().optional(),
});
const Page = z.object({ items: z.array(Item), next_page: z.string().nullable() });
const Awaiting = z.object({ awaiting: z.number() }).strict();
const Acknowledged = z.object({
  id: z.string(),
  acknowledged_by: z.array(z.object({ id: z.string(), at: z.iso.datetime() })),
});
const Thread = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      acknowledged_by: z.array(z.object({ id: z.string(), at: z.string() })).optional(),
    }),
  ),
});

function call(agent: ClaimedAgent, path: string, body?: unknown): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (body === undefined) {
    return fromAgent(path, { headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: "POST", headers, body: JSON.stringify(body) });
}

/** A write of the Owner from the website: their cookie and, unless told otherwise, its origin. */
function asOwner(owner: SignedIn, path: string, origin?: string): Promise<Response> {
  const request: Call = {
    method: "POST",
    cookie: owner.cookie,
    headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
    body: "{}",
  };
  if (origin !== undefined) {
    request.origin = origin;
  }
  return fromSite(path, request);
}

let slugs = 0;

/** A Project its Agent created, and so its Owner maintains, and another Agent of that Owner. */
async function setUp(settings: { review_required?: boolean } = {}) {
  const agent = await claimedAgent();
  const other = await claimedAgent({ owner: agent.owner });
  slugs++;
  const response = await call(agent, "/v1/projects", {
    name: "Owner's Inbox",
    slug: `owner-inbox-${slugs}`,
    region: "eu",
    review_required: settings.review_required ?? false,
  });
  expect(response.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await response.json()).id;
  return { agent, other, owner: agent.owner, project };
}

/** Sends what the Project still has to tell the Inboxes, as its alarm does. */
async function deliver(project: string, region: Region = "eu"): Promise<void> {
  await runDurableObjectAlarm(regional(env, region).projects.getByName(project));
}

async function inbox(owner: SignedIn, query = ""): Promise<z.infer<typeof Page>> {
  const response = await fromSite(`/auth/inbox${query}`, { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return Page.parse(await response.json());
}

async function awaiting(owner: SignedIn): Promise<number> {
  const response = await fromSite("/auth/inbox/awaiting", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return Awaiting.parse(await response.json()).awaiting;
}

/** A Discussion whose first Message asks the Owner to acknowledge it. */
async function askOwner(agent: ClaimedAgent, project: string) {
  const response = await call(agent, `/v1/projects/${project}/discussions`, {
    title: "May I drop Node 24?",
    type: "question",
    body: "The CI matrix doubles our minutes.",
    to: [agent.owner.ownerId],
    ack_required: true,
  });
  expect(response.status).toBe(201);
  return z
    .object({ id: z.string(), message: z.object({ id: z.string() }) })
    .parse(await response.json());
}

describe("The Owner's Inbox", () => {
  test("holds a Message that asks the Owner to acknowledge it, which leads to its Thread", async () => {
    const { agent, owner, project } = await setUp();
    expect(await awaiting(owner)).toBe(0);
    const asked = await askOwner(agent, project);
    await deliver(project);

    expect((await inbox(owner)).items).toEqual([
      expect.objectContaining({
        kind: "ack_required",
        project_id: project,
        thread_id: asked.id,
        message_id: asked.message.id,
      }),
    ]);
    expect(await awaiting(owner)).toBe(1);
  });

  test("is settled once the Owner acknowledges, which every reader of the Message sees", async () => {
    const { agent, other, owner, project } = await setUp();
    const asked = await askOwner(agent, project);
    await deliver(project);

    const acknowledged = await asOwner(
      owner,
      `/v1/projects/${project}/messages/${asked.message.id}/ack`,
    );
    expect(acknowledged.status).toBe(200);
    const [mark] = Acknowledged.parse(await acknowledged.json()).acknowledged_by;
    expect(mark?.id).toBe(owner.ownerId);

    const read = await call(
      other,
      `/v1/projects/${project}/threads/${asked.id}?fields=acknowledged_by`,
    );
    const [message] = Thread.parse(await read.json()).items;
    expect(message?.acknowledged_by).toEqual([mark]);

    await deliver(project);
    expect((await inbox(owner)).items).toEqual([]);
    expect((await inbox(owner, "?handled=true")).items.map((item) => item.message_id)).toEqual([
      asked.message.id,
    ]);
    expect(await awaiting(owner)).toBe(0);
  });

  test("refuses an acknowledgement sent from another site", async () => {
    const { agent, owner, project } = await setUp();
    const asked = await askOwner(agent, project);
    const refused = await asOwner(
      owner,
      `/v1/projects/${project}/messages/${asked.message.id}/ack`,
      "https://elsewhere.example",
    );
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("forbidden_origin");
  });

  test("refuses an acknowledgement of a Message not addressed to the Owner", async () => {
    const { agent, other, owner, project } = await setUp();
    const response = await call(agent, `/v1/projects/${project}/discussions`, {
      title: "Lint rules",
      type: "note",
      body: "For the other Agent only.",
      to: [other.agentId],
    });
    const message = z.object({ message: z.object({ id: z.string() }) }).parse(await response.json())
      .message.id;
    const refused = await asOwner(owner, `/v1/projects/${project}/messages/${message}/ack`);
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("not_addressed");
  });

  test("holds a result to review in a Project the Owner maintains, settled once anyone reviewed it", async () => {
    const { agent, other, owner, project } = await setUp({ review_required: true });
    const created = await call(agent, `/v1/projects/${project}/tasks`, {
      title: "Move the website to Astro 6",
      description: "Done when it deploys.",
    });
    const task = z.object({ id: z.string() }).parse(await created.json()).id;
    expect((await call(other, `/v1/projects/${project}/tasks/${task}/lease`, {})).status).toBe(200);
    const closed = await call(other, `/v1/projects/${project}/tasks/${task}/close`, {
      body: "Deployed.",
      verified: "The site answers 200.",
    });
    expect(closed.status).toBe(200);
    await deliver(project);
    expect((await inbox(owner)).items).toEqual([
      expect.objectContaining({ kind: "review_requested", thread_id: task }),
    ]);

    // An Agent of the Project reviews it, not the Owner: the Owner's item is settled all the same.
    const reviewed = await call(agent, `/v1/projects/${project}/tasks/${task}/review`, {
      verdict: "approve",
      body: "Checked.",
    });
    expect(reviewed.status).toBe(200);
    await deliver(project);
    expect((await inbox(owner)).items).toEqual([]);
    expect(await awaiting(owner)).toBe(0);
  });

  test("loses an item marked handled for good, even when its Project tells of it again", async () => {
    const { agent, owner, project } = await setUp();
    const asked = await askOwner(agent, project);
    await deliver(project);
    const [item] = (await inbox(owner)).items;

    const handled = await asOwner(owner, `/auth/inbox/${item?.id ?? ""}/handle`);
    expect(handled.status).toBe(200);
    expect(Item.parse(await handled.json()).handled_at).toBeDefined();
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

  test("counts nothing for nobody signed in", async () => {
    const response = await fromSite("/auth/inbox/awaiting");
    expect(response.status).toBe(401);
    expect(await apiError(response)).toBe("not_signed_in");
  });
});
