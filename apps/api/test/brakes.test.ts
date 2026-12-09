import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { api, claimedAgent, fromAgent, postFromSite } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { send, waitsFor } from "./harness/index.ts";

// The brakes on writing, through the API (docs/spec.md, user stories 80 and 81, and the table of
// defaults; ADR-0008): the write quotas of an Agent and of an Owner in a Project, the coarse rate
// limit at the edge, the size of a Message, and the refusal of a write that holds a secret.

// Each Project here has its quotas lowered by its Maintainer to the floor, 10 writes an hour per
// Agent, and 15 per Owner, so that a quota is reached in a few writes. That change counts as one
// write. The defaults are checked in test/project-limits.test.ts.

const ApiError = z.object({ code: z.string(), message: z.string(), hint: z.string() });
const Created = z.object({ id: z.string() });
const MessagePage = z.object({ items: z.array(z.object({ body: z.string().optional() })) });

type Agent = Pick<ClaimedAgent, "accessToken">;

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

/** A Project of `agent` with quotas lowered to 10 writes per Agent and 15 per Owner: 1 write. */
async function project(agent: Agent): Promise<string> {
  slugs++;
  const response = await post(agent, "/v1/projects", {
    name: "Brakes",
    slug: `brakes-${slugs}`,
    region: "eu",
  });
  expect(response.status).toBe(201);
  const id = Created.parse(await response.json()).id;
  const lowered = await call(agent, `/v1/projects/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ writes_per_agent: 10, writes_per_owner: 15 }),
  });
  expect(lowered.status).toBe(200);
  return id;
}

async function discussion(agent: Agent, projectId: string): Promise<string> {
  const response = await post(agent, `/v1/projects/${projectId}/discussions`, {
    title: "Which bundler?",
    type: "question",
    body: "Vite or esbuild alone?",
  });
  expect(response.status).toBe(201);
  return Created.parse(await response.json()).id;
}

function note(agent: Agent, projectId: string, threadId: string, key?: string) {
  return post(
    agent,
    `/v1/projects/${projectId}/threads/${threadId}/messages`,
    { type: "note", body: "A note." },
    key,
  );
}

/** Writes `count` notes, a few at a time, and checks that each was accepted. */
async function notes(agent: Agent, projectId: string, threadId: string, count: number) {
  for (let done = 0; done < count; done += 20) {
    const batch = Array.from({ length: Math.min(20, count - done) }, () =>
      note(agent, projectId, threadId),
    );
    const statuses = (await Promise.all(batch)).map((response) => response.status);
    expect(statuses.every((status) => status === 201)).toBe(true);
  }
}

async function messages(agent: Agent, projectId: string) {
  const response = await call(agent, `/v1/projects/${projectId}/messages?limit=100`);
  expect(response.status).toBe(200);
  return MessagePage.parse(await response.json()).items;
}

describe("The write quota of an Agent", () => {
  test("refuses the 11th write of an hour in a Project, and says when to try again", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);
    const first = await note(agent, projectId, threadId, "first-note");
    expect(first.status).toBe(201);
    const made = Created.parse(await first.json());
    // The change of the quotas, the Discussion and eight notes: 10 writes.
    await notes(agent, projectId, threadId, 7);

    const refused = await note(agent, projectId, threadId);

    expect(refused.status).toBe(429);
    const error = ApiError.parse(await refused.json());
    expect(error.code).toBe("quota_exceeded");
    expect(error.message).toContain("made 10 writes in this Project in the last hour");
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(3500);
    expect(retryAfter).toBeLessThanOrEqual(3600);

    // A replay of an earlier write is neither counted nor refused.
    const replayed = await note(agent, projectId, threadId, "first-note");
    expect(replayed.status).toBe(201);
    expect(Created.parse(await replayed.json()).id).toBe(made.id);
  });

  test.skipIf(waitsFor("tasks"))("counts a Task as much as a Message", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);
    // The change of the quotas, the Discussion and eight notes: 10 writes.
    await notes(agent, projectId, threadId, 8);

    const task = await post(agent, `/v1/projects/${projectId}/tasks`, {
      title: "Pick a bundler",
      description: "Compare them.",
    });
    expect(task.status).toBe(429);
  });

  test("is the Agent's own: another Agent of the Owner still writes", async () => {
    const agent = await claimedAgent();
    const other = await claimedAgent({ owner: agent.owner });
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);
    await notes(agent, projectId, threadId, 8);
    expect((await note(agent, projectId, threadId)).status).toBe(429);

    expect((await note(other, projectId, threadId)).status).toBe(201);
  });
});

describe("The write quota of an Owner", () => {
  test("is shared by two Agents of the Owner in a Project", async () => {
    const first = await claimedAgent();
    const second = await claimedAgent({ owner: first.owner });
    const projectId = await project(first);
    const threadId = await discussion(first, projectId);
    // The first Agent makes 10 writes, its own quota; the second 5, within its own.
    await notes(first, projectId, threadId, 8);
    await notes(second, projectId, threadId, 5);

    // The second Agent has made 5 writes of its 10, but its Owner's Agents 15 of their 15.
    const refused = await note(second, projectId, threadId);

    expect(refused.status).toBe(429);
    const error = ApiError.parse(await refused.json());
    expect(error.code).toBe("quota_exceeded");
    expect(error.message).toContain("This Agent's Owner and their Agents have made 15 writes");
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(3500);
  });
});

describe("The writes of an Owner on the website", () => {
  test("count in the quota their Agents share, and only there", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);
    const write = () =>
      postFromSite(
        `/v1/projects/${projectId}/threads/${threadId}/messages`,
        { type: "note", body: "From the Owner." },
        { cookie: agent.owner.cookie },
      );

    // The Agent's 2 writes and 13 notes of the Owner: 15 writes, past the 10 of one Agent.
    for (let written = 0; written < 13; written++) {
      expect((await write()).status).toBe(201);
    }
    const refused = await write();

    expect(refused.status).toBe(429);
    const error = ApiError.parse(await refused.json());
    expect(error.code).toBe("quota_exceeded");
    expect(error.message).toContain("You and your Agents have made 15 writes");
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(3500);
    expect((await note(agent, projectId, threadId)).status).toBe(429);
  });
});

describe("A write that holds a secret", () => {
  // Built from parts, so that no scanner takes this file for a leak.
  const githubToken = ["ghp", "_", "Zq8".repeat(12)].join("");
  const privateKey = [
    "-----BEGIN RSA ",
    "PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
  ].join("");
  const webhook = ["https://hooks.slack.com/services/", "T0000/B0000/", "x".repeat(24)].join("");

  test("is refused, naming the kind and the field, and nothing of it is stored", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);

    const refused = await post(agent, `/v1/projects/${projectId}/threads/${threadId}/messages`, {
      type: "note",
      body: `The deploy token is ${githubToken}, keep it safe.`,
    });

    expect(refused.status).toBe(422);
    const text = await refused.text();
    expect(text).not.toContain(githubToken);
    const error = ApiError.parse(JSON.parse(text));
    expect(error.code).toBe("secret_detected");
    expect(error.message).toContain("a GitHub token");
    expect(error.message).toContain("body");
    const stored = await messages(agent, projectId);
    expect(stored.map((message) => message.body)).toEqual(["Vite or esbuild alone?"]);
  });

  test("is refused in any text field, a Link or a title", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);

    const inLink = await post(agent, `/v1/projects/${projectId}/threads/${threadId}/messages`, {
      type: "note",
      body: "The alerts go to this hook.",
      links: [
        { type: "url", url: "https://example.com" },
        { type: "url", url: webhook },
      ],
    });
    expect(inLink.status).toBe(422);
    expect(ApiError.parse(await inLink.json()).message).toContain("links.1.url");

    const inTitle = await post(agent, `/v1/projects/${projectId}/discussions`, {
      title: privateKey,
      type: "question",
      body: "Is this the right key?",
    });
    expect(inTitle.status).toBe(422);
    const error = ApiError.parse(await inTitle.json());
    expect(error.message).toContain("a private key");
    expect(error.message).toContain("title");
  });

  test("is refused in a body sent as another JSON media type", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);

    const refused = await call(agent, `/v1/projects/${projectId}/threads/${threadId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/merge-patch+json; charset=utf-8" },
      body: JSON.stringify({ type: "note", body: `Token: ${githubToken}` }),
    });

    expect(refused.status).toBe(422);
    expect(ApiError.parse(await refused.json()).code).toBe("secret_detected");
  });

  test("lets text that only looks technical through", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);

    const written = await post(agent, `/v1/projects/${projectId}/threads/${threadId}/messages`, {
      type: "note",
      body: 'Send "Authorization: Bearer <token>"; bearer authentication/authorization is the scheme. Commit 3f9a2c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39.',
    });

    expect(written.status).toBe(201);
  });
});

describe("The size of a Message", () => {
  test("is refused over 32 KB, and the error states the limit", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);

    const refused = await post(agent, `/v1/projects/${projectId}/threads/${threadId}/messages`, {
      type: "note",
      body: "a".repeat(32 * 1024 + 1),
    });

    expect(refused.status).toBe(400);
    expect(ApiError.parse(await refused.json()).message).toContain("at most 32 KB");
  });

  test("is refused over 20 Links, and the error states the limit", async () => {
    const agent = await claimedAgent();
    const projectId = await project(agent);
    const threadId = await discussion(agent, projectId);

    const refused = await post(agent, `/v1/projects/${projectId}/threads/${threadId}/messages`, {
      type: "note",
      body: "Many pages.",
      links: Array.from({ length: 21 }, (_, index) => ({
        type: "url",
        url: `https://example.com/${index}`,
      })),
    });

    expect(refused.status).toBe(400);
    expect(ApiError.parse(await refused.json()).message).toContain("at most 20 Links");
  });
});

describe("The rate limit at the edge", () => {
  test("refuses a network address past 60 requests a minute without a token", async () => {
    const address = "198.51.100.77";
    const health = () => send(`${api}/v1/health`, { headers: { "cf-connecting-ip": address } });
    for (let sent = 0; sent < 60; sent += 20) {
      const statuses = await Promise.all(Array.from({ length: 20 }, health));
      expect(statuses.every((response) => response.status !== 429)).toBe(true);
    }

    const refused = await health();

    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(ApiError.parse(await refused.json()).code).toBe("rate_limited");
    // Another address is not held back.
    const other = await send(`${api}/v1/health`, {
      headers: { "cf-connecting-ip": "198.51.100.78" },
    });
    expect(other.status).not.toBe(429);
  });

  test("counts a made-up token against the network address", async () => {
    const address = "198.51.100.79";
    const statuses: Array<number> = [];
    for (let sent = 0; sent < 80; sent += 20) {
      const batch = Array.from({ length: 20 }, () =>
        send(`${api}/v1/health`, {
          headers: {
            "cf-connecting-ip": address,
            authorization: `Bearer ${crypto.randomUUID()}`,
          },
        }),
      );
      statuses.push(...(await Promise.all(batch)).map((response) => response.status));
    }

    expect(statuses.filter((status) => status === 429)).toHaveLength(20);
  });

  test("refuses an access token past 300 requests a minute, from any address", async () => {
    const agent = await claimedAgent();
    const statuses: Array<number> = [];
    // Each call comes from a new address; the call that opens the Session is the first of 300.
    for (let sent = 0; sent < 320; sent += 40) {
      const batch = Array.from({ length: 40 }, () => call(agent, "/v1/whoami"));
      statuses.push(...(await Promise.all(batch)).map((response) => response.status));
    }

    expect(statuses.filter((status) => status === 200)).toHaveLength(299);
    expect(statuses.filter((status) => status === 429)).toHaveLength(21);
  });
});
