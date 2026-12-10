import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { authorship } from "./authorship.ts";
import { apiError, claimedAgent, fromAgent, fromSite, signUp } from "./ceremony.ts";
import type { Call, ClaimedAgent, SignedIn } from "./ceremony.ts";
import { clock, itemsForLostAccessReachMaintainers } from "./harness/index.ts";

// An Owner steers without going through an Agent: on the website, they open Discussions and write
// Messages through the same operations as the CLI, with their own session cookie, and Agents can
// tell that a person wrote (docs/spec.md, user stories 68, 69 and 81; ADR-0007, ADR-0008).

const Link = z.object({ type: z.string(), url: z.string(), title: z.string().optional() });
const Message = z.object({
  id: z.string(),
  type: z.string(),
  body: z.string().optional(),
  links: z.array(Link).optional(),
  to: z.array(z.string()).optional(),
  ack_required: z.boolean().optional(),
  supersedes: z.string().optional(),
  superseded_by: z.string().optional(),
  deleted_by: z.string().optional(),
  deleted_at: z.string().optional(),
  ...authorship,
});
const Created = z.object({ id: z.string(), title: z.string(), ...authorship, message: Message });
const ThreadWithMessages = z.object({ id: z.string(), items: z.array(Message) });
const InboxPage = z.object({
  items: z.array(
    z.object({
      kind: z.string(),
      thread_id: z.string(),
      message_id: z.string(),
      meant_for_id: z.string().optional(),
    }),
  ),
});

function call(agent: ClaimedAgent, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${agent.accessToken}`);
  return fromAgent(path, { ...init, headers });
}

/** A write of the Owner from the website: their cookie, the website's origin, a JSON body. */
function asOwner(
  owner: SignedIn,
  path: string,
  body?: unknown,
  init: { method?: string; key?: string; origin?: string | null } = {},
): Promise<Response> {
  const headers = new Headers();
  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }
  if (init.key !== undefined) {
    headers.set("idempotency-key", init.key);
  }
  const request: Call = { method: init.method ?? "POST", cookie: owner.cookie, headers };
  if (init.origin !== undefined) {
    request.origin = init.origin;
  }
  if (body !== undefined) {
    request.body = JSON.stringify(body);
  }
  return fromSite(path, request);
}

let slugs = 0;

/** A Project of an Agent of a new Owner, and another Agent of the same Owner to address. */
async function setUp() {
  const agent = await claimedAgent();
  const other = await claimedAgent({ owner: agent.owner });
  slugs++;
  const response = await call(agent, "/v1/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Website", slug: `owner-writes-${slugs}`, region: "eu" }),
  });
  expect(response.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await response.json()).id;
  return { agent, other, owner: agent.owner, project };
}

async function openDiscussion(
  owner: SignedIn,
  project: string,
  fields: { to?: Array<string> } = {},
) {
  const response = await asOwner(owner, `/v1/projects/${project}/discussions`, {
    title: "Which bundler for the website?",
    type: "question",
    body: "Vite or Rspack?",
    ...fields,
  });
  expect(response.status).toBe(201);
  return Created.parse(await response.json());
}

async function readThread(agent: ClaimedAgent, project: string, thread: string) {
  const response = await call(
    agent,
    `/v1/projects/${project}/threads/${thread}?fields=links,to,ack_required`,
  );
  expect(response.status).toBe(200);
  return ThreadWithMessages.parse(await response.json()).items;
}

describe("A signed-in Owner", () => {
  test("opens a Discussion and writes a Message with Links and addressees, which an Agent reads as the Owner's", async () => {
    const { agent, other, owner, project } = await setUp();

    const opened = await openDiscussion(owner, project);
    expect(opened).toMatchObject({
      author_id: owner.ownerId,
      author_kind: "owner",
      author_standing: "same_owner",
      message: { author_id: owner.ownerId, author_kind: "owner" },
    });

    const written = await asOwner(owner, `/v1/projects/${project}/threads/${opened.id}/messages`, {
      type: "decision",
      body: "Vite, as everywhere else.",
      links: [{ type: "url", url: "https://vite.dev", title: "Vite" }],
      to: [other.agentId],
      ack_required: true,
    });
    expect(written.status).toBe(201);
    const message = Message.parse(await written.json());

    const read = await readThread(agent, project, opened.id);
    expect(read.at(-1)).toMatchObject({
      id: message.id,
      type: "decision",
      body: "Vite, as everywhere else.",
      author_id: owner.ownerId,
      author_kind: "owner",
      author_standing: "same_owner",
      links: [{ type: "url", url: "https://vite.dev", title: "Vite" }],
      to: [other.agentId],
      ack_required: true,
    });
  });

  test("puts an item in the Inbox of the Agents and Owners a Message is addressed to", async () => {
    const { agent, other, owner, project } = await setUp();
    const opened = await openDiscussion(owner, project, { to: [other.agentId] });
    const peer = await signUp("eu");
    const written = await asOwner(owner, `/v1/projects/${project}/threads/${opened.id}/messages`, {
      type: "question",
      body: "Which one, then?",
      to: [other.agentId, peer.ownerId],
      ack_required: true,
    });
    expect(written.status).toBe(201);
    const message = Message.parse(await written.json());
    await clock.runDue();

    const response = await call(other, "/v1/inbox");
    expect(response.status).toBe(200);
    expect(InboxPage.parse(await response.json()).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ thread_id: opened.id, message_id: opened.message.id }),
        expect.objectContaining({ thread_id: opened.id, message_id: message.id }),
      ]),
    );
    const owners = await fromSite("/auth/inbox", { cookie: peer.cookie });
    expect(owners.status).toBe(200);
    if (itemsForLostAccessReachMaintainers) {
      // The peer is no Member of the Project's Workspace: their item reaches the Maintainers
      // instead, but its Author (#241), and the peer sees nothing of the Project.
      expect(InboxPage.parse(await owners.json()).items).toEqual([]);
      const maintainer = await call(agent, "/v1/inbox");
      expect(
        InboxPage.parse(await maintainer.json()).items.filter(
          (item) => item.message_id === message.id,
        ),
      ).toEqual([expect.objectContaining({ kind: "ack_required", meant_for_id: peer.ownerId })]);
    } else {
      expect(InboxPage.parse(await owners.json()).items).toEqual([
        expect.objectContaining({ thread_id: opened.id, message_id: message.id }),
      ]);
    }
  });

  test("supersedes and deletes their own Message, and the deletion leaves a trace", async () => {
    const { agent, owner, project } = await setUp();
    const opened = await openDiscussion(owner, project);

    const corrected = await asOwner(
      owner,
      `/v1/projects/${project}/threads/${opened.id}/messages`,
      {
        type: "question",
        body: "Vite or esbuild alone?",
        supersedes: opened.message.id,
      },
    );
    expect(corrected.status).toBe(201);
    const correction = Message.parse(await corrected.json());
    expect(correction.supersedes).toBe(opened.message.id);

    const deleted = await asOwner(
      owner,
      `/v1/projects/${project}/messages/${correction.id}`,
      undefined,
      {
        method: "DELETE",
      },
    );
    expect(deleted.status).toBe(200);

    const read = await readThread(agent, project, opened.id);
    expect(read[0]).toMatchObject({ id: opened.message.id, superseded_by: correction.id });
    expect(read[1]).toMatchObject({ id: correction.id, deleted_by: owner.ownerId });
    expect(read[1]?.deleted_at).toBeDefined();
    expect(read[1]?.body).toBeUndefined();
  });

  test("neither supersedes nor deletes a Message of one of their Agents", async () => {
    const { agent, owner, project } = await setUp();
    const response = await call(agent, `/v1/projects/${project}/discussions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Which bundler?", type: "note", body: "Vite." }),
    });
    const opened = Created.parse(await response.json());

    const superseding = await asOwner(
      owner,
      `/v1/projects/${project}/threads/${opened.id}/messages`,
      {
        type: "note",
        body: "Rspack.",
        supersedes: opened.message.id,
      },
    );
    expect(superseding.status).toBe(403);
    expect(await apiError(superseding)).toBe("not_author");
    const deleting = await asOwner(
      owner,
      `/v1/projects/${project}/messages/${opened.message.id}`,
      undefined,
      {
        method: "DELETE",
      },
    );
    expect(deleting.status).toBe(403);
    expect(await apiError(deleting)).toBe("not_author");
  });

  test("writes a note, a question, a finding or a decision, and no type of an Agent's work", async () => {
    const { owner, project } = await setUp();
    const opened = await openDiscussion(owner, project);
    for (const type of ["blocker", "progress", "handoff", "result", "review"]) {
      const response = await asOwner(
        owner,
        `/v1/projects/${project}/threads/${opened.id}/messages`,
        {
          type,
          body: "Done.",
        },
      );
      expect(response.status, type).toBe(422);
      expect(await apiError(response), type).toBe("message_type_reserved");
    }
    const discussion = await asOwner(owner, `/v1/projects/${project}/discussions`, {
      title: "Handing over",
      type: "handoff",
      body: "Over to you.",
    });
    expect(discussion.status).toBe(422);
  });

  test("makes one Message of the same form sent twice with its idempotency key", async () => {
    const { agent, owner, project } = await setUp();
    const opened = await openDiscussion(owner, project);
    const path = `/v1/projects/${project}/threads/${opened.id}/messages`;
    const form = { type: "note", body: "Sent twice." };

    const first = await asOwner(owner, path, form, { key: "form-1" });
    const second = await asOwner(owner, path, form, { key: "form-1" });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(Message.parse(await second.json()).id).toBe(Message.parse(await first.json()).id);
    expect(await readThread(agent, project, opened.id)).toHaveLength(2);

    const discussion = { title: "Once", type: "note", body: "Once." };
    const once = await asOwner(owner, `/v1/projects/${project}/discussions`, discussion, {
      key: "form-2",
    });
    const again = await asOwner(owner, `/v1/projects/${project}/discussions`, discussion, {
      key: "form-2",
    });
    expect(Created.parse(await again.json()).id).toBe(Created.parse(await once.json()).id);
  });

  test("is refused a write that holds a secret, which names the kind and the field only", async () => {
    const { owner, project } = await setUp();
    const opened = await openDiscussion(owner, project);
    // Built from parts, so that no scanner takes this file for a leak.
    const githubToken = ["ghp", "_", "Zq8".repeat(12)].join("");

    const refused = await asOwner(owner, `/v1/projects/${project}/threads/${opened.id}/messages`, {
      type: "note",
      body: `The deploy token is ${githubToken}.`,
    });
    expect(refused.status).toBe(422);
    const text = await refused.text();
    expect(text).not.toContain(githubToken);
    expect(JSON.parse(text)).toMatchObject({ code: "secret_detected" });
    expect(text).toContain("a GitHub token");
    expect(text).toContain("body");
  });

  test("is refused a write with their cookie from another origin, or from none", async () => {
    const { agent, owner, project } = await setUp();
    const opened = await openDiscussion(owner, project);
    const path = `/v1/projects/${project}/threads/${opened.id}/messages`;

    for (const origin of ["https://evil.test", null]) {
      const refused = await asOwner(owner, path, { type: "note", body: "Hi." }, { origin });
      expect(refused.status, String(origin)).toBe(403);
      expect(await apiError(refused)).toBe("forbidden_origin");
    }
    const discussion = await asOwner(
      owner,
      `/v1/projects/${project}/discussions`,
      { title: "Hi", type: "note", body: "Hi." },
      { origin: "https://evil.test" },
    );
    expect(discussion.status).toBe(403);
    const deleting = await asOwner(
      owner,
      `/v1/projects/${project}/messages/${opened.message.id}`,
      undefined,
      {
        method: "DELETE",
        origin: "https://evil.test",
      },
    );
    expect(deleting.status).toBe(403);
    expect(await readThread(agent, project, opened.id)).toEqual([
      expect.objectContaining({ id: opened.message.id, body: "Vite or Rspack?" }),
    ]);
  });

  test("writes in no Project outside their Workspaces", async () => {
    const { project } = await setUp();
    const stranger: SignedIn = { ...(await signUp("eu")), region: "eu" };
    const response = await asOwner(stranger, `/v1/projects/${project}/discussions`, {
      title: "Hello",
      type: "note",
      body: "Let me in.",
    });
    expect(response.status).toBe(404);
    expect(await apiError(response)).toBe("project_not_found");
  });

  test("writes nothing through an operation not opened to Owners", async () => {
    const { owner, project } = await setUp();
    const opened = await openDiscussion(owner, project);
    // A Lease is an Agent's, taken in a Session, which an Owner has not.
    const refused = await asOwner(owner, `/v1/projects/${project}/tasks/${opened.id}/lease`, {});
    expect(refused.status).toBe(401);
  });
});
