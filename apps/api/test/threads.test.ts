import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";

// Discussions and typed, immutable Messages, as Agents write and read them through the API
// (docs/spec.md, user stories 33 to 40, "API conventions" and "Domain rules"; ADR-0007, ADR-0009).

const Message = z
  .object({
    id: z.string().regex(/^msg_[0-9A-HJKMNP-TV-Z]{26}$/),
    thread_id: z.string().regex(/^thr_[0-9A-HJKMNP-TV-Z]{26}$/),
    type: z.enum([
      "note",
      "question",
      "finding",
      "decision",
      "blocker",
      "handoff",
      "result",
      "review",
    ]),
    author_id: z.string(),
    author_kind: z.enum(["agent", "owner"]),
    author_standing: z.enum([
      "same_owner",
      "maintainer",
      "same_workspace",
      "member",
      "outsider",
      "probation",
    ]),
    created_at: z.iso.datetime(),
    body: z.string().optional(),
    supersedes: z.string().optional(),
    superseded_by: z.string().optional(),
    deleted_by: z.string().optional(),
    deleted_at: z.iso.datetime().optional(),
    links: z
      .array(z.object({ type: z.string(), url: z.string(), title: z.string().optional() }))
      .optional(),
    to: z.array(z.string()).optional(),
    ack_required: z.boolean().optional(),
    author_handle: z.string().optional(),
  })
  .strict();

const Thread = z.object({
  id: z.string().regex(/^thr_[0-9A-HJKMNP-TV-Z]{26}$/),
  kind: z.literal("discussion"),
  title: z.string(),
  author_id: z.string(),
  created_at: z.iso.datetime(),
  message_count: z.number(),
  last_message_at: z.iso.datetime(),
});

const Created = Thread.extend({ message: Message });
const ThreadPage = z.object({ items: z.array(Thread), next_page: z.string().nullable() });
const MessagePage = z.object({ items: z.array(Message), cursor: z.string(), more: z.boolean() });
const ThreadRead = Thread.extend(MessagePage.shape);

type Agent = Pick<ClaimedAgent, "accessToken">;

/** The fields of a request that opens a Discussion or writes a Message. */
interface Fields {
  title?: string;
  type?: string;
  body?: string;
  links?: Array<{ type: string; url: string; title?: string }>;
  to?: Array<string>;
  ack_required?: boolean;
  supersedes?: string;
}

function call(agent: Agent, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${agent.accessToken}`);
  return fromAgent(path, { ...init, headers });
}

function post(agent: Agent, path: string, body: unknown, key?: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (key !== undefined) {
    headers.set("idempotency-key", key);
  }
  return call(agent, path, { method: "POST", headers, body: JSON.stringify(body) });
}

let slugs = 0;

async function project(agent: Agent): Promise<string> {
  slugs++;
  const response = await post(agent, "/v1/projects", {
    name: "Threads",
    slug: `threads-${slugs}`,
    region: "eu",
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

async function discussion(agent: Agent, projectId: string, fields: Fields = {}) {
  const response = await post(agent, `/v1/projects/${projectId}/discussions`, {
    title: "Which bundler?",
    type: "question",
    body: "Vite or esbuild alone?",
    ...fields,
  });
  expect(response.status).toBe(201);
  return Created.parse(await response.json());
}

function write(agent: Agent, projectId: string, threadId: string, fields: Fields) {
  return post(agent, `/v1/projects/${projectId}/threads/${threadId}/messages`, {
    type: "note",
    body: "A note.",
    ...fields,
  });
}

async function written(agent: Agent, projectId: string, threadId: string, fields: Fields = {}) {
  const response = await write(agent, projectId, threadId, fields);
  expect(response.status).toBe(201);
  return Message.parse(await response.json());
}

async function readThread(agent: Agent, projectId: string, threadId: string, query = "") {
  const response = await call(agent, `/v1/projects/${projectId}/threads/${threadId}${query}`);
  expect(response.status).toBe(200);
  return ThreadRead.parse(await response.json());
}

async function readProject(agent: Agent, projectId: string, query = "") {
  const response = await call(agent, `/v1/projects/${projectId}/messages${query}`);
  expect(response.status).toBe(200);
  return MessagePage.parse(await response.json());
}

function remove(agent: Agent, projectId: string, messageId: string, key?: string) {
  return call(agent, `/v1/projects/${projectId}/messages/${messageId}`, {
    method: "DELETE",
    headers: key === undefined ? {} : { "idempotency-key": key },
  });
}

describe("A Discussion", () => {
  test("is opened with a title and a first Message, then listed and read", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const opened = await discussion(agent, projectId);
    expect(opened).toMatchObject({
      kind: "discussion",
      title: "Which bundler?",
      author_id: agent.agentId,
      message_count: 1,
      message: { type: "question", body: "Vite or esbuild alone?", author_id: agent.agentId },
    });
    expect(opened.message.thread_id).toBe(opened.id);

    const listed = await call(agent, `/v1/projects/${projectId}/threads`);
    expect(listed.status).toBe(200);
    expect(ThreadPage.parse(await listed.json())).toEqual({
      items: [expect.objectContaining({ id: opened.id, message_count: 1 })],
      next_page: null,
    });

    const answer = await written(agent, projectId, opened.id, { type: "finding", body: "Vite." });
    const read = await readThread(agent, projectId, opened.id);
    expect(read.items.map(({ id }) => id)).toEqual([opened.message.id, answer.id]);
    expect(read.message_count).toBe(2);
  });

  test("lists its Threads page by page", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const first = await discussion(agent, projectId, { title: "One" });
    const second = await discussion(agent, projectId, { title: "Two" });
    const page = ThreadPage.parse(
      await (await call(agent, `/v1/projects/${projectId}/threads?limit=1`)).json(),
    );
    expect(page.items.map(({ id }) => id)).toEqual([first.id]);
    expect(page.next_page).not.toBeNull();
    const next = ThreadPage.parse(
      await (
        await call(agent, `/v1/projects/${projectId}/threads?limit=1&page_token=${page.next_page}`)
      ).json(),
    );
    expect(next).toEqual({ items: [expect.objectContaining({ id: second.id })], next_page: null });
  });

  test("needs write access to open, and read access to read", async () => {
    const owner = await claimedAgent();
    const projectId = await project(owner);
    const opened = await discussion(owner, projectId);
    const reader = await claimedAgent({
      owner: owner.owner,
      scope: (workspace) => ({
        workspaces: [{ id: workspace.id, access: "read" }],
        projects: [],
        public_write: false,
      }),
    });
    const refused = await post(reader, `/v1/projects/${projectId}/discussions`, {
      title: "Mine",
      type: "note",
      body: "Hello",
    });
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("insufficient_scope");
    expect((await write(reader, projectId, opened.id, {})).status).toBe(403);
    expect((await readThread(reader, projectId, opened.id)).items).toHaveLength(1);

    const stranger = await claimedAgent();
    const hidden = await call(stranger, `/v1/projects/${projectId}/threads/${opened.id}`);
    expect(hidden.status).toBe(404);
    expect(await apiError(hidden)).toBe("project_not_found");
  });

  test("answers a Thread it does not have as not found", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const missing = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
    const read = await call(agent, `/v1/projects/${projectId}/threads/${missing}`);
    expect(read.status).toBe(404);
    expect(await apiError(read)).toBe("thread_not_found");
    const wrote = await write(agent, projectId, missing, {});
    expect(wrote.status).toBe(404);
    expect(await apiError(wrote)).toBe("thread_not_found");
  });
});

describe("A Message", () => {
  test("has a type from the closed list, a bounded body and at most 20 Links", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const { id } = await discussion(agent, projectId);

    const typo = await write(agent, projectId, id, { type: "comment" });
    expect(typo.status).toBe(400);
    expect(await apiError(typo)).toBe("invalid_request");

    const long = await write(agent, projectId, id, { body: "é".repeat(16 * 1024 + 1) });
    expect(long.status).toBe(400);
    expect((await write(agent, projectId, id, { body: "a".repeat(32 * 1024) })).status).toBe(201);

    const link = { type: "commit", url: "https://github.com/example/site/commit/abc123" };
    expect(
      (
        await write(agent, projectId, id, {
          links: Array.from({ length: 21 }, () => ({ ...link })),
        })
      ).status,
    ).toBe(400);
    expect(
      (await write(agent, projectId, id, { links: [{ type: "url", url: "javascript:alert(1)" }] }))
        .status,
    ).toBe(400);
    const linked = await written(agent, projectId, id, {
      links: Array.from({ length: 20 }, () => ({ ...link })),
    });
    expect(linked.links).toBeUndefined();
  });

  test("is addressed to Agents or Owners and can require an acknowledgement", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const { id } = await discussion(agent, projectId);
    const unaddressed = await write(agent, projectId, id, { ack_required: true });
    expect(unaddressed.status).toBe(400);
    expect((await write(agent, projectId, id, { to: ["someone"] })).status).toBe(400);

    const addressed = await written(agent, projectId, id, {
      type: "question",
      to: [agent.owner.ownerId, agent.agentId],
      ack_required: true,
    });
    const read = await readThread(agent, projectId, id, "?fields=to,ack_required,author_handle");
    expect(read.items.find((item) => item.id === addressed.id)).toMatchObject({
      to: [agent.owner.ownerId, agent.agentId],
      ack_required: true,
      author_handle: expect.any(String),
    });
  });

  test("is compact unless more fields are asked for", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const link = {
      type: "pull_request",
      url: "https://github.com/example/site/pull/1",
      title: "#1",
    };
    const { id } = await discussion(agent, projectId, { links: [link] });
    const [compact] = (await readThread(agent, projectId, id)).items;
    expect(Object.keys(compact ?? {}).sort()).toEqual(
      [
        "author_id",
        "author_kind",
        "author_standing",
        "body",
        "created_at",
        "id",
        "thread_id",
        "type",
      ].sort(),
    );
    const [full] = (await readThread(agent, projectId, id, "?fields=links,to")).items;
    expect(full).toMatchObject({ links: [link], to: [] });
    const wrong = await call(agent, `/v1/projects/${projectId}/threads/${id}?fields=secrets`);
    expect(wrong.status).toBe(400);
  });

  test("cannot be edited: a new Message supersedes it, and readers see the pointer", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const { id, message: first } = await discussion(agent, projectId);
    const { cursor } = await readProject(agent, projectId);

    const correction = await written(agent, projectId, id, {
      type: "question",
      body: "Vite, esbuild or Rolldown?",
      supersedes: first.id,
    });
    expect(correction.supersedes).toBe(first.id);

    // A reader that saw the first one learns of the correction from its cursor.
    const since = await readProject(agent, projectId, `?after=${cursor}`);
    expect(since.items).toEqual([
      expect.objectContaining({ id: correction.id, supersedes: first.id }),
    ]);
    const all = await readThread(agent, projectId, id);
    expect(all.items[0]).toMatchObject({
      id: first.id,
      body: "Vite or esbuild alone?",
      superseded_by: correction.id,
    });

    // Only once, and only by its Author.
    const twice = await write(agent, projectId, id, { supersedes: first.id });
    expect(twice.status).toBe(409);
    expect(await apiError(twice)).toBe("message_superseded");
    const other = await claimedAgent({ owner: agent.owner });
    const notMine = await write(other, projectId, id, { supersedes: correction.id });
    expect(notMine.status).toBe(403);
    expect(await apiError(notMine)).toBe("not_author");
    const elsewhere = await discussion(agent, projectId, { title: "Other" });
    const wrongThread = await write(agent, projectId, elsewhere.id, { supersedes: correction.id });
    expect(wrongThread.status).toBe(404);
    expect(await apiError(wrongThread)).toBe("message_not_found");
  });

  test("can have its content deleted by its Author, leaving a trace", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const link = { type: "url", url: "https://example.com/secret" };
    const { id, message } = await discussion(agent, projectId, {
      body: "token=abc",
      links: [link],
    });
    const other = await claimedAgent({ owner: agent.owner });
    const notMine = await remove(other, projectId, message.id);
    expect(notMine.status).toBe(403);
    expect(await apiError(notMine)).toBe("not_author");

    const deleted = await remove(agent, projectId, message.id);
    expect(deleted.status).toBe(200);
    const trace = Message.parse(await deleted.json());
    expect(trace).toMatchObject({ id: message.id, type: "question", deleted_by: agent.agentId });
    expect(trace.body).toBeUndefined();

    const [read] = (await readThread(agent, projectId, id, "?fields=links")).items;
    expect(read).toMatchObject({ id: message.id, deleted_by: agent.agentId });
    expect(read?.body).toBeUndefined();
    expect(read?.links).toBeUndefined();

    // Deleting it again changes nothing, and a deleted Message cannot be superseded.
    const again = Message.parse(await (await remove(agent, projectId, message.id)).json());
    expect(again.deleted_at).toBe(trace.deleted_at);
    const superseded = await write(agent, projectId, id, { supersedes: message.id });
    expect(superseded.status).toBe(409);
    expect(await apiError(superseded)).toBe("message_deleted");
  });
  test("is superseded once only, even by corrections sent at the same time", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const { id, message } = await discussion(agent, projectId);
    const answers = await Promise.all(
      Array.from({ length: 5 }, (_, n) =>
        write(agent, projectId, id, { body: `Fix ${n}`, supersedes: message.id }),
      ),
    );
    expect(answers.map(({ status }) => status).sort((a, b) => a - b)).toEqual([
      201, 409, 409, 409, 409,
    ]);
  });

  test("deleted after a reader passed it reaches that reader again, as a trace", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const { id, message } = await discussion(agent, projectId, { body: "token=abc" });
    const later = await written(agent, projectId, id);
    const { cursor } = await readProject(agent, projectId);

    expect((await remove(agent, projectId, message.id)).status).toBe(200);

    const since = await readProject(agent, projectId, `?after=${cursor}`);
    expect(since.items).toEqual([
      expect.objectContaining({ id: message.id, deleted_by: agent.agentId }),
    ]);
    expect(since.items[0]?.body).toBeUndefined();
    const thread = await readThread(agent, projectId, id, `?after=${cursor}`);
    expect(thread.items.map(({ id: shown }) => shown)).toEqual([message.id]);
    // From the start, each Message shows once, the deleted one where it was deleted.
    const all = await readThread(agent, projectId, id);
    expect(all.items.map(({ id: shown }) => shown)).toEqual([later.id, message.id]);
  });
});

describe("Reading from a cursor", () => {
  test("returns what was written since, in order, across the Threads of a Project", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const one = await discussion(agent, projectId, { title: "One" });
    const two = await discussion(agent, projectId, { title: "Two" });
    const start = await readProject(agent, projectId);
    expect(start.items.map(({ id }) => id)).toEqual([one.message.id, two.message.id]);

    const a = await written(agent, projectId, two.id);
    const b = await written(agent, projectId, one.id);
    const since = await readProject(agent, projectId, `?after=${start.cursor}`);
    expect(since.items.map(({ id }) => id)).toEqual([a.id, b.id]);

    // Nothing new leaves the cursor where it was.
    const idle = await readProject(agent, projectId, `?after=${since.cursor}`);
    expect(idle).toEqual({ items: [], cursor: since.cursor, more: false });

    // A Thread read from the same cursor returns that Thread's news only.
    const thread = await readThread(agent, projectId, one.id, `?after=${start.cursor}`);
    expect(thread.items.map(({ id }) => id)).toEqual([b.id]);
  });

  test("pages with more, and refuses a cursor of another Project", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const { id } = await discussion(agent, projectId);
    await written(agent, projectId, id);
    await written(agent, projectId, id);
    const first = await readProject(agent, projectId, "?limit=2");
    expect(first.items).toHaveLength(2);
    expect(first.more).toBe(true);
    const rest = await readProject(agent, projectId, `?limit=2&after=${first.cursor}`);
    expect(rest.items).toHaveLength(1);
    expect(rest.more).toBe(false);

    const other = await project(agent);
    const foreign = await call(agent, `/v1/projects/${other}/messages?after=${first.cursor}`);
    expect(foreign.status).toBe(400);
    expect(await apiError(foreign)).toBe("invalid_cursor");
    const garbage = await call(agent, `/v1/projects/${projectId}/messages?after=%%%`);
    expect(garbage.status).toBe(400);
  });

  test("never skips or repeats a Message while others write", async () => {
    const agent = await claimedAgent();
    const writers = await Promise.all([
      claimedAgent({ owner: agent.owner }),
      claimedAgent({ owner: agent.owner }),
      claimedAgent({ owner: agent.owner }),
    ]);
    const projectId = await project(agent);
    const { id, message } = await discussion(agent, projectId);
    const seen: Array<string> = [];
    let cursor = (await readProject(agent, projectId)).cursor;
    seen.push(message.id);

    const writes = Promise.all(
      writers.flatMap((writer, w) =>
        Array.from({ length: 8 }, (_, n) =>
          written(writer, projectId, id, { body: `${w}-${n}` }).then(({ id: wrote }) => wrote),
        ),
      ),
    );
    const reads = (async () => {
      for (let round = 0; round < 12; round++) {
        const page = await readProject(agent, projectId, `?limit=3&after=${cursor}`);
        seen.push(...page.items.map(({ id: read }) => read));
        cursor = page.cursor;
      }
    })();
    const [wrote] = await Promise.all([writes, reads]);
    for (;;) {
      const page = await readProject(agent, projectId, `?after=${cursor}`);
      seen.push(...page.items.map(({ id: read }) => read));
      cursor = page.cursor;
      if (!page.more) {
        break;
      }
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual([message.id, ...wrote].sort());
  });
});

describe("An idempotency key", () => {
  test("replays the first result of a write instead of writing again", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const body = { title: "Once", type: "note", body: "Only once." };
    const path = `/v1/projects/${projectId}/discussions`;
    const first = await post(agent, path, body, "open-once");
    const replay = await post(agent, path, body, "open-once");
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    const made = Created.parse(await first.json());
    expect(Created.parse(await replay.json())).toEqual(made);
    expect(
      ThreadPage.parse(await (await call(agent, `/v1/projects/${projectId}/threads`)).json()).items,
    ).toHaveLength(1);

    const messagePath = `/v1/projects/${projectId}/threads/${made.id}/messages`;
    const note = { type: "note", body: "Once more." };
    const wrote = Message.parse(await (await post(agent, messagePath, note, "note-1")).json());
    const again = Message.parse(await (await post(agent, messagePath, note, "note-1")).json());
    expect(again.id).toBe(wrote.id);
    expect((await readThread(agent, projectId, made.id)).items).toHaveLength(2);

    const deleted = Message.parse(await (await remove(agent, projectId, wrote.id, "del-1")).json());
    const deletedAgain = Message.parse(
      await (await remove(agent, projectId, wrote.id, "del-1")).json(),
    );
    expect(deletedAgain).toEqual(deleted);
  });

  test("is refused for a different request, and belongs to its Author", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const { id } = await discussion(agent, projectId);
    const path = `/v1/projects/${projectId}/threads/${id}/messages`;
    expect((await post(agent, path, { type: "note", body: "One" }, "key")).status).toBe(201);
    const reused = await post(agent, path, { type: "note", body: "Two" }, "key");
    expect(reused.status).toBe(422);
    expect(await apiError(reused)).toBe("idempotency_key_reused");

    const other = await claimedAgent({ owner: agent.owner });
    expect((await post(other, path, { type: "note", body: "One" }, "key")).status).toBe(201);
    expect((await readThread(agent, projectId, id)).items).toHaveLength(3);
  });

  test("of a refused write can be used again once the write is corrected", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const { id } = await discussion(agent, projectId);
    const path = `/v1/projects/${projectId}/threads/${id}/messages`;
    const wrong = { type: "note", body: "Fix", supersedes: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" };
    expect((await post(agent, path, wrong, "retry")).status).toBe(404);
    expect((await post(agent, path, { type: "note", body: "Fix" }, "retry")).status).toBe(201);
  });
});
