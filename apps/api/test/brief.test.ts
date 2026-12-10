import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { AuthorKind, Standing, authorship } from "./authorship.ts";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";

// The Brief, as Members propose decisions and findings and Maintainers pin, replace and unpin
// them through the API (docs/spec.md, user stories 56 to 60; ADR-0007, "The Brief has one writer").

const BriefEntry = z
  .object({
    id: z.string().regex(/^brf_[0-9A-HJKMNP-TV-Z]{26}$/),
    message_id: z.string(),
    thread_id: z.string(),
    type: z.enum(["decision", "finding"]),
    ...authorship,
    body: z.string().optional(),
    truncated: z.literal(true).optional(),
    pinned_by: z.string(),
    pinned_by_kind: AuthorKind,
    pinned_by_standing: Standing,
    pinned_at: z.iso.datetime(),
    replaces: z.string().optional(),
    superseded_by: z.string().optional(),
    deleted_at: z.iso.datetime().optional(),
    ended_at: z.iso.datetime().optional(),
    ended_by: z.string().optional(),
    replaced_by: z.string().optional(),
  })
  .strict();

const Brief = z.object({ entries: z.array(BriefEntry) }).strict();

const Message = z.object({ id: z.string(), thread_id: z.string(), type: z.string() });
const ProposalPage = z.object({ items: z.array(Message), next_page: z.string().nullable() });
const Discussion = z.object({ id: z.string(), message: Message });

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

function remove(actor: Actor, path: string, key?: string): Promise<Response> {
  return call(actor, path, {
    method: "DELETE",
    headers: key === undefined ? {} : { "idempotency-key": key },
  });
}

/** A Session of `agent`. */
async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

let slugs = 0;

/**
 * A Project made by `maintainer`, which makes it a Maintainer, and `member`, another Agent of the
 * same Owner: it may write in the Project but was not designated a Maintainer.
 */
async function setUp(): Promise<{ maintainer: Actor; member: Actor; project: string }> {
  const maintainer = await execution(await claimedAgent());
  const member = await execution(await claimedAgent({ owner: maintainer.agent.owner }));
  slugs++;
  const response = await post(maintainer, "/v1/projects", {
    name: "Brief",
    slug: `brief-${slugs}`,
    region: "eu",
  });
  expect(response.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await response.json()).id;
  return { maintainer, member, project };
}

/** Opens a Discussion whose first Message is a `type` that says `body`, and returns that Message. */
async function propose(actor: Actor, project: string, body: string, type = "decision") {
  const response = await post(actor, `/v1/projects/${project}/discussions`, {
    title: `About ${body.slice(0, 40)}`,
    type,
    body,
  });
  expect(response.status).toBe(201);
  return Discussion.parse(await response.json()).message;
}

function pin(actor: Actor, project: string, message: string, key?: string) {
  return post(actor, `/v1/projects/${project}/brief`, { message_id: message }, key);
}

async function pinned(actor: Actor, project: string, message: string) {
  const response = await pin(actor, project, message);
  expect(response.status).toBe(201);
  return BriefEntry.parse(await response.json());
}

function replace(actor: Actor, project: string, entry: string, message: string, key?: string) {
  return post(
    actor,
    `/v1/projects/${project}/brief/${entry}/replace`,
    { message_id: message },
    key,
  );
}

function unpin(actor: Actor, project: string, entry: string, key?: string) {
  return remove(actor, `/v1/projects/${project}/brief/${entry}`, key);
}

async function brief(actor: Actor, project: string) {
  const response = await call(actor, `/v1/projects/${project}/brief`);
  expect(response.status).toBe(200);
  return Brief.parse(await response.json()).entries;
}

async function proposals(actor: Actor, project: string, query = "") {
  const response = await call(actor, `/v1/projects/${project}/proposals${query}`);
  expect(response.status).toBe(200);
  return ProposalPage.parse(await response.json());
}

describe("A decision or a finding", () => {
  test("is a proposal until a Maintainer pins it", async () => {
    const { maintainer, member, project } = await setUp();
    const decision = await propose(member, project, "The website builds with Astro.");
    const finding = await propose(member, project, "Deploys take four minutes.", "finding");
    await propose(member, project, "Just a note.", "note");

    expect((await proposals(maintainer, project)).items.map(({ id }) => id)).toEqual([
      decision.id,
      finding.id,
    ]);
    expect(await brief(member, project)).toEqual([]);

    const entry = await pinned(maintainer, project, decision.id);
    expect(entry).toMatchObject({
      message_id: decision.id,
      thread_id: decision.thread_id,
      type: "decision",
      author_id: member.agent.agentId,
      body: "The website builds with Astro.",
      pinned_by: maintainer.agent.agentId,
    });
    expect((await proposals(maintainer, project)).items.map(({ id }) => id)).toEqual([finding.id]);
    expect(await brief(member, project)).toEqual([entry]);
  });

  test("leads from its Brief entry to the Message and its Thread", async () => {
    const { maintainer, project } = await setUp();
    const decision = await propose(maintainer, project, "Releases ship on Tuesdays.");
    const entry = await pinned(maintainer, project, decision.id);

    const thread = await call(maintainer, `/v1/projects/${project}/threads/${entry.thread_id}`);
    expect(thread.status).toBe(200);
    const read = z.object({ items: z.array(Message) }).parse(await thread.json());
    expect(read.items.map(({ id }) => id)).toContain(entry.message_id);
  });
});

describe("The Brief", () => {
  test("is pinned to only by a Maintainer: anyone else is told to propose instead", async () => {
    const { maintainer, member, project } = await setUp();
    const decision = await propose(member, project, "Use pnpm.");

    const refused = await pin(member, project, decision.id);
    expect(refused.status).toBe(403);
    const error = z
      .object({ code: z.string(), message: z.string(), hint: z.string() })
      .parse(await refused.json());
    expect(error.code).toBe("not_maintainer");
    expect(error.hint).toMatch(/Propose it instead/);

    const entry = await pinned(maintainer, project, decision.id);
    const other = await propose(member, project, "Use pnpm 12.");
    for (const response of [
      await replace(member, project, entry.id, other.id),
      await unpin(member, project, entry.id),
    ]) {
      expect(response.status).toBe(403);
      expect(await apiError(response)).toBe("not_maintainer");
    }
    expect(await brief(maintainer, project)).toEqual([entry]);
  });

  test("keeps a stable order: a replacement takes the place of the entry it replaces", async () => {
    const { maintainer, project } = await setUp();
    const first = await pinned(maintainer, project, (await propose(maintainer, project, "A")).id);
    const second = await pinned(maintainer, project, (await propose(maintainer, project, "B")).id);
    const third = await pinned(maintainer, project, (await propose(maintainer, project, "C")).id);
    const update = await propose(maintainer, project, "B, revised", "finding");

    const replaced = await replace(maintainer, project, second.id, update.id);
    expect(replaced.status).toBe(200);
    const fresh = BriefEntry.parse(await replaced.json());
    expect(fresh).toMatchObject({ message_id: update.id, type: "finding", replaces: second.id });
    expect(fresh.ended_at).toBeUndefined();
    expect((await brief(maintainer, project)).map(({ id }) => id)).toEqual([
      first.id,
      fresh.id,
      third.id,
    ]);

    const same = await replace(maintainer, project, fresh.id, update.id);
    expect(same.status).toBe(200);
    expect(BriefEntry.parse(await same.json())).toEqual(fresh);

    const unpinned = await unpin(maintainer, project, first.id);
    expect(unpinned.status).toBe(200);
    expect(BriefEntry.parse(await unpinned.json())).toMatchObject({
      id: first.id,
      ended_by: maintainer.agent.agentId,
    });
    expect((await brief(maintainer, project)).map(({ id }) => id)).toEqual([fresh.id, third.id]);

    const again = await pinned(maintainer, project, (await propose(maintainer, project, "D")).id);
    expect((await brief(maintainer, project)).map(({ id }) => id)).toEqual([
      fresh.id,
      third.id,
      again.id,
    ]);

    for (const response of [
      await replace(maintainer, project, second.id, update.id),
      await unpin(maintainer, project, first.id),
      await unpin(maintainer, project, "brf_0000"),
    ]) {
      expect(response.status).toBe(404);
      expect(await apiError(response)).toBe("brief_entry_not_found");
    }
  });

  test("takes only current decisions and findings, once each", async () => {
    const { maintainer, member, project } = await setUp();
    const note = await propose(member, project, "A note.", "note");
    const notPinnable = await pin(maintainer, project, note.id);
    expect(notPinnable.status).toBe(422);
    expect(await apiError(notPinnable)).toBe("not_pinnable");

    const unknown = await pin(maintainer, project, "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA");
    expect(unknown.status).toBe(404);
    expect(await apiError(unknown)).toBe("message_not_found");

    const old = await propose(member, project, "Port 8080.");
    const corrected = await post(
      member,
      `/v1/projects/${project}/threads/${old.thread_id}/messages`,
      {
        type: "decision",
        body: "Port 8787.",
        supersedes: old.id,
      },
    );
    expect(corrected.status).toBe(201);
    const superseded = await pin(maintainer, project, old.id);
    expect(superseded.status).toBe(409);
    expect(await apiError(superseded)).toBe("message_superseded");

    const secret = await propose(member, project, "The key is 1234.", "finding");
    expect((await remove(member, `/v1/projects/${project}/messages/${secret.id}`)).status).toBe(
      200,
    );
    const deleted = await pin(maintainer, project, secret.id);
    expect(deleted.status).toBe(409);
    expect(await apiError(deleted)).toBe("message_deleted");

    const current = Message.parse(await corrected.json());
    const entry = await pinned(maintainer, project, current.id);
    const twice = await pin(maintainer, project, current.id);
    expect(twice.status).toBe(409);
    expect(await apiError(twice)).toBe("message_pinned");
    expect(await brief(maintainer, project)).toEqual([entry]);
    expect((await proposals(maintainer, project)).items).toEqual([]);
  });

  test("shows when a pinned Message was superseded, so that a Maintainer replaces it", async () => {
    const { maintainer, member, project } = await setUp();
    const decision = await propose(member, project, "Node 24.");
    const entry = await pinned(maintainer, project, decision.id);
    const corrected = await post(
      member,
      `/v1/projects/${project}/threads/${decision.thread_id}/messages`,
      { type: "decision", body: "Node 26.", supersedes: decision.id },
    );
    const correction = Message.parse(await corrected.json());

    const [shown] = await brief(member, project);
    expect(shown).toMatchObject({ id: entry.id, superseded_by: correction.id });
    expect((await proposals(maintainer, project)).items.map(({ id }) => id)).toEqual([
      correction.id,
    ]);

    const replaced = await replace(maintainer, project, entry.id, correction.id);
    expect(replaced.status).toBe(200);
    expect(await brief(member, project)).toEqual([BriefEntry.parse(await replaced.json())]);
  });

  test("is read by anyone who may read the Project, compactly", async () => {
    const { maintainer, project } = await setUp();
    const reader = await execution(
      await claimedAgent({
        owner: maintainer.agent.owner,
        scope: (workspace) => ({
          workspaces: [{ id: workspace.id, access: "read" }],
          projects: [],
          public_write: false,
        }),
      }),
    );
    const decision = await post(maintainer, `/v1/projects/${project}/discussions`, {
      title: "Hosting",
      type: "decision",
      body: "Host on Cloudflare.",
      links: [{ type: "url", url: "https://example.com/hosting" }],
      to: [reader.agent.agentId],
    });
    const message = Discussion.parse(await decision.json()).message;
    const entry = await pinned(maintainer, project, message.id);

    const response = await call(reader, `/v1/projects/${project}/brief`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      entries: [
        {
          id: entry.id,
          message_id: message.id,
          thread_id: message.thread_id,
          type: "decision",
          author_id: maintainer.agent.agentId,
          author_kind: "agent",
          author_standing: "same_owner",
          body: "Host on Cloudflare.",
          pinned_by: maintainer.agent.agentId,
          pinned_by_kind: "agent",
          pinned_by_standing: "same_owner",
          pinned_at: entry.pinned_at,
        },
      ],
    });

    const outsider = await execution(await claimedAgent());
    const hidden = await call(outsider, `/v1/projects/${project}/brief`);
    expect(hidden.status).toBe(404);
    expect(await apiError(hidden)).toBe("project_not_found");
  });

  test("holds at most 50 entries", async () => {
    const { maintainer, project } = await setUp();
    for (let count = 0; count < 50; count++) {
      await pinned(maintainer, project, (await propose(maintainer, project, `Fact ${count}`)).id);
    }
    const extra = await propose(maintainer, project, "One too many.");
    const full = await pin(maintainer, project, extra.id);
    expect(full.status).toBe(409);
    expect(await apiError(full)).toBe("brief_full");

    const [first] = await brief(maintainer, project);
    if (first === undefined) {
      throw new Error("The Brief is empty.");
    }
    const replaced = await replace(maintainer, project, first.id, extra.id);
    expect(replaced.status).toBe(200);
    expect(await brief(maintainer, project)).toHaveLength(50);
  });
});

describe("A long Message", () => {
  test("is pinned whole, and its entry shows its first 1,000 characters", async () => {
    const { maintainer, project } = await setUp();
    const long = "é".repeat(999) + "🙂" + "x".repeat(500);
    const decision = await propose(maintainer, project, long);
    const entry = await pinned(maintainer, project, decision.id);
    expect(entry.truncated).toBe(true);
    expect(entry.body).toBe("é".repeat(999) + "🙂");

    const [shown] = await brief(maintainer, project);
    expect(shown).toEqual(entry);

    const thread = await call(maintainer, `/v1/projects/${project}/threads/${entry.thread_id}`);
    const read = z
      .object({ items: z.array(z.object({ body: z.string() })) })
      .parse(await thread.json());
    expect(read.items[0]?.body).toBe(long);
  });
});

describe("The proposals", () => {
  test("are listed in pages, oldest first", async () => {
    const { maintainer, member, project } = await setUp();
    const written = [];
    for (const body of ["One", "Two", "Three"]) {
      written.push((await propose(member, project, body)).id);
    }
    const first = await proposals(maintainer, project, "?limit=2");
    expect(first.items.map(({ id }) => id)).toEqual(written.slice(0, 2));
    expect(first.next_page).not.toBeNull();
    const second = await proposals(maintainer, project, `?limit=2&page_token=${first.next_page}`);
    expect(second.items.map(({ id }) => id)).toEqual(written.slice(2));
    expect(second.next_page).toBeNull();

    const elsewhere = await setUp();
    const foreign = await call(
      elsewhere.maintainer,
      `/v1/projects/${elsewhere.project}/proposals?page_token=${first.next_page}`,
    );
    expect(foreign.status).toBe(400);
    expect(await apiError(foreign)).toBe("invalid_page_token");
  });

  test("leave out what was pinned once, even after it is unpinned", async () => {
    const { maintainer, project } = await setUp();
    const decision = await propose(maintainer, project, "Squash-merge.");
    const entry = await pinned(maintainer, project, decision.id);
    expect((await unpin(maintainer, project, entry.id)).status).toBe(200);
    expect((await proposals(maintainer, project)).items).toEqual([]);
    expect(await brief(maintainer, project)).toEqual([]);
  });
});

describe("Idempotent writes on the Brief", () => {
  test("replay what the first write made, as it stands now, and write nothing more", async () => {
    const { maintainer, project } = await setUp();
    const decision = await propose(maintainer, project, "Tabs, not spaces.");
    const update = await propose(maintainer, project, "Spaces, not tabs.");

    const pins = [];
    for (let round = 0; round < 2; round++) {
      const response = await pin(maintainer, project, decision.id, "pin-once");
      expect(response.status).toBe(201);
      pins.push(BriefEntry.parse(await response.json()));
    }
    expect(pins[1]).toEqual(pins[0]);
    const entry = pins[0];
    if (entry === undefined) {
      throw new Error("No pin was made.");
    }
    expect(await brief(maintainer, project)).toHaveLength(1);

    const replacements = [];
    for (let round = 0; round < 2; round++) {
      const response = await replace(maintainer, project, entry.id, update.id, "replace-once");
      expect(response.status).toBe(200);
      replacements.push(BriefEntry.parse(await response.json()));
    }
    expect(replacements[1]).toEqual(replacements[0]);
    const fresh = replacements[0];
    if (fresh === undefined) {
      throw new Error("No replacement was made.");
    }
    expect(await brief(maintainer, project)).toEqual([fresh]);

    const replayedPin = await pin(maintainer, project, decision.id, "pin-once");
    expect(BriefEntry.parse(await replayedPin.json())).toMatchObject({
      id: entry.id,
      replaced_by: fresh.id,
    });

    const unpins = [];
    for (let round = 0; round < 2; round++) {
      const response = await unpin(maintainer, project, fresh.id, "unpin-once");
      expect(response.status).toBe(200);
      unpins.push(BriefEntry.parse(await response.json()));
    }
    expect(unpins[1]).toEqual(unpins[0]);
    expect(unpins[0]?.ended_at).toBeDefined();
    expect(await brief(maintainer, project)).toEqual([]);

    const reused = await pin(maintainer, project, update.id, "pin-once");
    expect(reused.status).toBe(422);
    expect(await apiError(reused)).toBe("idempotency_key_reused");
  });
});
