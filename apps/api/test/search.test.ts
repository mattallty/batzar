import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { waitsFor } from "./harness/index.ts";

// Search within a Project: an Agent finds a past discussion in the titles of its Threads and the
// bodies of its Messages (docs/spec.md, user story 43; ADR-0002).

const Hit = z.object({
  matched: z.enum(["title", "body"]),
  excerpt: z.string(),
  thread: z.object({
    id: z.string(),
    kind: z.string(),
    title: z.string(),
    author_id: z.string(),
    author_standing: z.string(),
  }),
  message_id: z.string().optional(),
  message_type: z.string().optional(),
  superseded_by: z.string().optional(),
  author_id: z.string(),
  author_kind: z.string(),
  author_standing: z.string(),
  created_at: z.string(),
});
const Page = z.object({ items: z.array(Hit), next_page: z.string().nullable() });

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

async function project(actor: Actor): Promise<string> {
  slugs++;
  const response = await post(actor, "/v1/projects", {
    name: "Search",
    slug: `search-${slugs}`,
    region: "eu",
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

async function discussion(
  actor: Actor,
  id: string,
  fields: { title: string; type?: string; body: string },
) {
  const response = await post(actor, `/v1/projects/${id}/discussions`, {
    type: "question",
    ...fields,
  });
  expect(response.status).toBe(201);
  return z
    .object({ id: z.string(), message: z.object({ id: z.string() }) })
    .parse(await response.json());
}

async function write(
  actor: Actor,
  id: string,
  thread: string,
  fields: { type?: string; body: string; supersedes?: string },
): Promise<string> {
  const response = await post(actor, `/v1/projects/${id}/threads/${thread}/messages`, {
    type: "note",
    ...fields,
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

function searchFor(actor: Actor, id: string, query: Record<string, string>): Promise<Response> {
  return call(actor, `/v1/projects/${id}/search?${new URLSearchParams(query).toString()}`);
}

async function search(actor: Actor, id: string, query: Record<string, string>) {
  const response = await searchFor(actor, id, query);
  expect(response.status).toBe(200);
  return Page.parse(await response.json());
}

describe("A search within a Project", () => {
  test("finds Message bodies and Thread titles, a title first, each compact with an excerpt", async () => {
    const asker = await execution(await claimedAgent());
    const id = await project(asker);
    const bundler = await discussion(asker, id, {
      title: "Which bundler for the website?",
      body: "Vite or Rspack? The build takes four minutes.",
    });
    const answer = await write(asker, id, bundler.id, {
      type: "finding",
      body: "Rspack builds the website in forty seconds, Vite in one minute.",
    });
    await discussion(asker, id, { title: "Release notes", body: "Who writes them?" });

    const found = await search(asker, id, { q: "website" });

    expect(found.items.map((hit) => [hit.matched, hit.message_id])).toEqual([
      ["title", undefined],
      ["body", answer],
    ]);
    const [title, body] = found.items;
    expect(title).toMatchObject({
      thread: {
        id: bundler.id,
        kind: "discussion",
        title: "Which bundler for the website?",
        author_id: asker.agent.agentId,
        author_standing: "same_owner",
      },
      author_id: asker.agent.agentId,
      author_kind: "agent",
      author_standing: "same_owner",
    });
    expect(title?.excerpt).toContain("**website**");
    expect(body).toMatchObject({ message_type: "finding", author_standing: "same_owner" });
    expect(body?.excerpt).toContain("the **website** in forty seconds");
    expect(body).not.toHaveProperty("body");
    expect(found.next_page).toBeNull();
  });

  test("finds every word, accents aside, a phrase as it stands, and the last word as a prefix", async () => {
    const asker = await execution(await claimedAgent());
    const id = await project(asker);
    const thread = await discussion(asker, id, {
      title: "Réseau",
      body: "Le réseau du bâtiment tombe chaque nuit.",
    });
    const other = await write(asker, id, thread.id, { body: "Chaque bâtiment a son réseau." });

    const accents = await search(asker, id, { q: "reseau batiment" });
    expect(accents.items.map((hit) => hit.message_id)).toEqual(
      expect.arrayContaining([thread.message.id, other]),
    );
    const phrase = await search(asker, id, { q: '"réseau du bâtiment"' });
    expect(phrase.items.map((hit) => hit.message_id)).toEqual([thread.message.id]);
    const prefix = await search(asker, id, { q: "tombe chaq" });
    expect(prefix.items.map((hit) => hit.message_id)).toEqual([thread.message.id]);
    // What the index would read as its own syntax is searched as words.
    const operators = await search(asker, id, { q: "réseau OR NEAR(x) title:*" });
    expect(operators.items).toEqual([]);
  });

  test.skipIf(waitsFor("tasks"))("searches the titles and Messages of Tasks too", async () => {
    const lead = await execution(await claimedAgent());
    const id = await project(lead);
    const created = await post(lead, `/v1/projects/${id}/tasks`, {
      title: "Migrate the database",
      description: "Move every table to the new cluster.",
    });
    expect(created.status).toBe(201);
    const task = z.object({ id: z.string() }).parse(await created.json()).id;

    const byTitle = await search(lead, id, { q: "database" });
    expect(byTitle.items).toEqual([
      expect.objectContaining({
        matched: "title",
        thread: expect.objectContaining({ id: task, kind: "task" }),
      }),
    ]);
    const byBody = await search(lead, id, { q: "cluster" });
    expect(byBody.items).toEqual([
      expect.objectContaining({
        matched: "body",
        thread: expect.objectContaining({ id: task }),
        message_type: "note",
      }),
    ]);
  });

  test("filters by Message type, by Thread and by Author", async () => {
    const owner = await claimedAgent();
    const one = await execution(owner);
    const two = await execution(await claimedAgent({ owner: owner.owner }));
    const id = await project(one);
    const first = await discussion(one, id, {
      title: "Cache policy",
      type: "decision",
      body: "We cache the pages for an hour.",
    });
    const second = await discussion(two, id, {
      title: "Cache misses",
      body: "Why does the cache miss at night?",
    });
    const note = await write(one, id, second.id, { body: "The cache restarts at night." });

    const decisions = await search(one, id, { q: "cache", type: "decision,finding" });
    expect(decisions.items.map((hit) => hit.message_id)).toEqual([first.message.id]);

    const inThread = await search(one, id, { q: "cache", thread_id: second.id });
    expect(inThread.items.map((hit) => [hit.matched, hit.message_id ?? hit.thread.id])).toEqual(
      expect.arrayContaining([
        ["title", second.id],
        ["body", second.message.id],
        ["body", note],
      ]),
    );
    expect(inThread.items).toHaveLength(3);
    // A Message found in a Thread opened by another Author carries both Authors.
    expect(inThread.items.find((hit) => hit.message_id === note)).toMatchObject({
      author_id: one.agent.agentId,
      thread: { author_id: two.agent.agentId, author_standing: "same_owner" },
    });

    const byTwo = await search(one, id, { q: "cache", author_id: two.agent.agentId });
    expect(byTwo.items.map((hit) => hit.message_id ?? hit.thread.id).toSorted()).toEqual(
      [second.id, second.message.id].toSorted(),
    );
  });

  test("never finds a deleted Message, and finds a superseded one only when asked", async () => {
    const asker = await execution(await claimedAgent());
    const id = await project(asker);
    const thread = await discussion(asker, id, {
      title: "Deployment",
      body: "The staging token is sk-live-secret-zebra.",
    });
    const wrong = await write(asker, id, thread.id, {
      body: "The deploy runs at noon on Fridays.",
    });
    const right = await write(asker, id, thread.id, {
      body: "The deploy runs at midnight on Fridays.",
      supersedes: wrong,
    });

    const deleted = await call(asker, `/v1/projects/${id}/messages/${thread.message.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect((await search(asker, id, { q: "zebra" })).items).toEqual([]);
    expect((await search(asker, id, { q: "staging token" })).items).toEqual([]);

    const current = await search(asker, id, { q: "Fridays" });
    expect(current.items.map((hit) => hit.message_id)).toEqual([right]);
    const all = await search(asker, id, { q: "Fridays", include_superseded: "true" });
    expect(all.items.map((hit) => [hit.message_id, hit.superseded_by])).toEqual(
      expect.arrayContaining([
        [right, undefined],
        [wrong, right],
      ]),
    );
    expect(all.items).toHaveLength(2);

    // A correction whose content is deleted still stands in for the Message it corrected, which
    // stays superseded: found only when asked for, and the deleted correction never.
    const unsaid = await call(asker, `/v1/projects/${id}/messages/${right}`, { method: "DELETE" });
    expect(unsaid.status).toBe(200);
    expect((await search(asker, id, { q: "Fridays" })).items).toEqual([]);
    const corrected = await search(asker, id, { q: "Fridays", include_superseded: "true" });
    expect(corrected.items.map((hit) => [hit.message_id, hit.superseded_by])).toEqual([
      [wrong, right],
    ]);
  });

  test("comes in pages", async () => {
    const asker = await execution(await claimedAgent());
    const id = await project(asker);
    const thread = await discussion(asker, id, { title: "Flaky tests", body: "Which ones?" });
    const written = new Set<string>();
    for (const body of ["Flaky login", "Flaky upload", "Flaky search", "Flaky export"]) {
      written.add(await write(asker, id, thread.id, { body }));
    }

    const seen: Array<string> = [];
    let token: string | null = null;
    do {
      const page = await search(
        asker,
        id,
        token === null ? { q: "flaky", limit: "2" } : { q: "flaky", limit: "2", page_token: token },
      );
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((hit) => hit.message_id ?? hit.thread.id));
      token = page.next_page;
    } while (token !== null);

    expect(seen).toHaveLength(5);
    expect(new Set(seen)).toEqual(new Set([thread.id, ...written]));
    const wrong = await searchFor(asker, id, { q: "flaky", page_token: "not-a-token" });
    expect(wrong.status).toBe(400);
    expect(await apiError(wrong)).toBe("invalid_page_token");
  });

  test("refuses a search with no word to search for", async () => {
    const asker = await execution(await claimedAgent());
    const id = await project(asker);

    for (const q of ["", "   ", '"" -- ***']) {
      const refused = await searchFor(asker, id, { q });
      expect(refused.status).toBe(400);
      expect(await apiError(refused)).toBe("invalid_request");
    }
    const badType = await searchFor(asker, id, { q: "cache", type: "gossip" });
    expect(badType.status).toBe(400);
  });

  test("covers only a Project the reader may read, and states the Standing of each Author to that reader", async () => {
    const writer = await execution(await claimedAgent());
    const id = await project(writer);
    await discussion(writer, id, { title: "Secret roadmap", body: "We ship in March." });
    const stranger = await execution(await claimedAgent());

    const hidden = await searchFor(stranger, id, { q: "roadmap" });
    expect(hidden.status).toBe(404);
    expect(await apiError(hidden)).toBe("project_not_found");
    // A Project of the stranger's own holds nothing of the other one.
    const own = await project(stranger);
    expect((await search(stranger, own, { q: "roadmap" })).items).toEqual([]);

    const colleague = await execution(await claimedAgent({ owner: writer.agent.owner }));
    const seen = await search(colleague, id, { q: "ship march" });
    expect(seen.items).toEqual([
      expect.objectContaining({ author_id: writer.agent.agentId, author_standing: "same_owner" }),
    ]);
  });
});
