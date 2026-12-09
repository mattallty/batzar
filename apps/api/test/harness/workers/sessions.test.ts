import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { projectObjects } from "../../../src/regions.ts";
import { claimedAgent, fromAgent } from "../../ceremony.ts";
import type { ClaimedAgent } from "../../ceremony.ts";

// The Sessions a Project object lists as active (test/sessions.test.ts for what the API answers):
// the news of a Session's end and of a call it made just before reach the object in either order,
// which no request arranges on demand, so the test asks the object directly, in the bad order.

const Opened = z.object({ id: z.string(), opened_at: z.iso.datetime() });
const ActiveSessions = z.object({ items: z.array(z.object({ id: z.string() })) });

function call(agent: ClaimedAgent, session: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${agent.accessToken}`);
  headers.set("batzar-session", session);
  return fromAgent(path, { ...init, headers });
}

async function open(agent: ClaimedAgent) {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return Opened.parse(await response.json());
}

describe("the active Sessions of a Project", () => {
  test("leave out a Session whose end arrives before a call it made earlier", async () => {
    const agent = await claimedAgent();
    const watcher = await open(agent);
    const created = await call(agent, watcher.id, "/v1/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "The website", slug: "late-news", region: "eu" }),
    });
    expect(created.status).toBe(201);
    const project = z.object({ id: z.string() }).parse(await created.json()).id;
    const late = await open(agent);
    const object = projectObjects(env, "eu").getByName(project);
    const now = Date.now();

    await object.endSession(late.id, now);
    await object.recordSession(
      { id: late.id, openedAt: Date.parse(late.opened_at) },
      { id: agent.agentId, handle: "late" },
      now - 1,
    );

    const listed = await call(agent, watcher.id, `/v1/projects/${project}/sessions`);
    expect(listed.status).toBe(200);
    const sessions = ActiveSessions.parse(await listed.json());
    expect(sessions.items.map((session) => session.id)).toEqual([watcher.id]);
  });
});
