import { env } from "cloudflare:test";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { newId } from "../src/ids.ts";
import { regional } from "../src/regions.ts";
import { apiError, claimedAgent, fromAgent, fromSite, signUp } from "./ceremony.ts";
import type { Call, ClaimedAgent, SignedIn } from "./ceremony.ts";

// An Owner keeps the Brief from the website: a Maintainer who is an Owner pins proposals,
// replaces entries and unpins them, through the same operations as a Maintainer Agent with their
// session cookie; an Owner who is no Maintainer reads the proposals and proposes (docs/spec.md,
// user stories 56 to 60 and "The Brief has one writer"; issue #100).

const BriefEntry = z.object({
  id: z.string(),
  message_id: z.string(),
  type: z.enum(["decision", "finding"]),
  author_id: z.string(),
  author_kind: z.enum(["agent", "owner"]),
  body: z.string().optional(),
  truncated: z.literal(true).optional(),
  pinned_by: z.string(),
  replaces: z.string().optional(),
  ended_by: z.string().optional(),
  replaced_by: z.string().optional(),
});
const Brief = z.object({ entries: z.array(BriefEntry) });
const Message = z.object({ id: z.string(), type: z.string(), author_kind: z.string() });
const ProposalPage = z.object({ items: z.array(Message), next_page: z.string().nullable() });
const Discussion = z.object({ id: z.string(), message: Message });
const CatchUp = z.object({ brief: z.array(z.object({ message_id: z.string() })) });

function call(agent: ClaimedAgent, path: string, body?: unknown): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (body === undefined) {
    return fromAgent(path, { headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: "POST", headers, body: JSON.stringify(body) });
}

/** A call of the Owner from the website: their cookie, the website's origin, a JSON body. */
function asOwner(
  owner: SignedIn,
  path: string,
  body?: unknown,
  init: { method?: string; key?: string } = {},
): Promise<Response> {
  const headers = new Headers();
  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }
  if (init.key !== undefined) {
    headers.set("idempotency-key", init.key);
  }
  const request: Call = {
    method: init.method ?? (body === undefined ? "GET" : "POST"),
    cookie: owner.cookie,
    headers,
  };
  if (body !== undefined) {
    request.body = JSON.stringify(body);
  }
  return fromSite(path, request);
}

let slugs = 0;

/**
 * A Project that an Agent of a new Owner created, which makes both Maintainers, and `member`,
 * another Owner of that Workspace who is no Maintainer.
 */
async function setUp() {
  const agent = await claimedAgent();
  slugs++;
  const response = await call(agent, "/v1/projects", {
    name: "Keeping",
    slug: `owner-brief-${slugs}`,
    region: "eu",
  });
  expect(response.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await response.json()).id;
  const member: SignedIn = { ...(await signUp("eu")), region: "eu" };
  await regional(env, "eu")
    .accounts.prepare(
      "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES (?1, ?2, ?3, 'member', ?4)",
    )
    .bind(newId("mem"), agent.workspace.id, member.ownerId, new Date().toISOString())
    .run();
  return { agent, owner: agent.owner, member, project };
}

/** A `decision` an Agent proposes, in a Discussion of its own. */
async function proposed(agent: ClaimedAgent, project: string, body: string) {
  const response = await call(agent, `/v1/projects/${project}/discussions`, {
    title: "A proposal",
    type: "decision",
    body,
  });
  expect(response.status).toBe(201);
  return Discussion.parse(await response.json()).message;
}

function pin(owner: SignedIn, project: string, message: string, key?: string) {
  return asOwner(
    owner,
    `/v1/projects/${project}/brief`,
    { message_id: message },
    key === undefined ? {} : { key },
  );
}

async function pinned(owner: SignedIn, project: string, message: string) {
  const response = await pin(owner, project, message);
  expect(response.status).toBe(201);
  return BriefEntry.parse(await response.json());
}

async function proposals(reader: SignedIn, project: string) {
  const response = await asOwner(reader, `/v1/projects/${project}/proposals?limit=100`);
  expect(response.status).toBe(200);
  return ProposalPage.parse(await response.json()).items.map((item) => item.id);
}

async function brief(agent: ClaimedAgent, project: string) {
  const response = await call(agent, `/v1/projects/${project}/brief`);
  expect(response.status).toBe(200);
  return Brief.parse(await response.json()).entries;
}

describe("A Maintainer who is an Owner", () => {
  test("pins a proposal, which an Agent's next catch-up shows in the Brief", async () => {
    const { agent, owner, project } = await setUp();
    const message = await proposed(agent, project, "Host on Cloudflare.");
    expect(await proposals(owner, project)).toEqual([message.id]);

    const entry = await pinned(owner, project, message.id);
    expect(entry).toMatchObject({
      message_id: message.id,
      author_id: agent.agentId,
      pinned_by: owner.ownerId,
    });
    const caughtUp = await call(agent, `/v1/projects/${project}/catch-up`);
    expect(caughtUp.status).toBe(200);
    expect(CatchUp.parse(await caughtUp.json()).brief.map((shown) => shown.message_id)).toEqual([
      message.id,
    ]);
    expect(await proposals(owner, project)).toEqual([]);
  });

  test("pins once for a form sent twice with its idempotency key", async () => {
    const { agent, owner, project } = await setUp();
    const message = await proposed(agent, project, "Host on Cloudflare.");
    const once = await pin(owner, project, message.id, "pin-1");
    expect(once.status).toBe(201);
    const twice = await pin(owner, project, message.id, "pin-1");
    expect(twice.status).toBe(201);
    expect(BriefEntry.parse(await twice.json()).id).toBe(BriefEntry.parse(await once.json()).id);
    expect(await brief(agent, project)).toHaveLength(1);
  });

  test("replaces an entry and unpins one: neither Message is a proposal again", async () => {
    const { agent, owner, project } = await setUp();
    const first = await proposed(agent, project, "Host on Cloudflare.");
    const second = await proposed(agent, project, "Store in SQLite.");
    const third = await proposed(agent, project, "Host on Cloudflare, in two Regions.");
    const kept = await pinned(owner, project, first.id);
    const dropped = await pinned(owner, project, second.id);

    const replaced = await asOwner(owner, `/v1/projects/${project}/brief/${kept.id}/replace`, {
      message_id: third.id,
    });
    expect(replaced.status).toBe(200);
    const replacement = BriefEntry.parse(await replaced.json());
    expect(replacement).toMatchObject({ message_id: third.id, replaces: kept.id });

    const unpinned = await asOwner(
      owner,
      `/v1/projects/${project}/brief/${dropped.id}`,
      undefined,
      {
        method: "DELETE",
      },
    );
    expect(unpinned.status).toBe(200);
    expect(BriefEntry.parse(await unpinned.json())).toMatchObject({ ended_by: owner.ownerId });

    expect((await brief(agent, project)).map((entry) => entry.message_id)).toEqual([third.id]);
    expect(await proposals(owner, project)).toEqual([]);
  });

  test("is refused a pin past 50 entries with brief_full", async () => {
    const { agent, owner, project } = await setUp();
    for (let count = 0; count < 50; count++) {
      await pinned(owner, project, (await proposed(agent, project, `Fact ${count}`)).id);
    }
    const extra = await proposed(agent, project, "One too many.");
    const full = await pin(owner, project, extra.id);
    expect(full.status).toBe(409);
    expect(await apiError(full)).toBe("brief_full");
    expect(await proposals(owner, project)).toEqual([extra.id]);
  });

  test("pins only from the website's origin", async () => {
    const { agent, owner, project } = await setUp();
    const message = await proposed(agent, project, "Host on Cloudflare.");
    const forged = await fromSite(`/v1/projects/${project}/brief`, {
      method: "POST",
      cookie: owner.cookie,
      origin: "https://elsewhere.test",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message_id: message.id }),
    });
    expect(forged.status).toBe(403);
    expect(await apiError(forged)).toBe("forbidden_origin");
    expect(await brief(agent, project)).toEqual([]);
  });
});

describe("An Owner who is no Maintainer", () => {
  test("reads the proposals and proposes, but is refused pinning with not_maintainer", async () => {
    const { agent, owner, member, project } = await setUp();
    const written = await asOwner(member, `/v1/projects/${project}/discussions`, {
      title: "What we learnt",
      type: "finding",
      body: "The tests need the Workers runtime.",
    });
    expect(written.status).toBe(201);
    const finding = Discussion.parse(await written.json()).message;
    expect(finding.author_kind).toBe("owner");
    expect(await proposals(member, project)).toEqual([finding.id]);

    const refused = await pin(member, project, finding.id);
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("not_maintainer");

    const entry = await pinned(owner, project, finding.id);
    const replaced = await asOwner(member, `/v1/projects/${project}/brief/${entry.id}/replace`, {
      message_id: (await proposed(agent, project, "Something else.")).id,
    });
    expect(await apiError(replaced)).toBe("not_maintainer");
    const unpinned = await asOwner(member, `/v1/projects/${project}/brief/${entry.id}`, undefined, {
      method: "DELETE",
    });
    expect(await apiError(unpinned)).toBe("not_maintainer");
    expect((await brief(agent, project)).map((shown) => shown.message_id)).toEqual([finding.id]);
  });
});
