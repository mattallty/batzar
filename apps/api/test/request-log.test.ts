import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { claimedAgent, fromAgent } from "./ceremony.ts";
import { captureLog, send } from "./harness/index.ts";

const LogLine = z.strictObject({
  event: z.literal("request"),
  request_id: z.string().regex(/^req_/),
  method: z.string(),
  route: z.string(),
  status: z.number(),
});

const Created = z.object({ id: z.string() });

/** Writes `body` as JSON with the access token of `token`, and reads the `id` it created. */
async function create(token: string, path: string, body: unknown): Promise<string> {
  const response = await fromAgent(path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(201);
  return Created.parse(await response.json()).id;
}

describe("the request log", () => {
  test("writes one line per request with identifiers, method, route and status only", async () => {
    const lines = captureLog();

    const response = await send("https://api.batzar.test/v1/health");

    expect(lines).toHaveLength(1);
    expect(LogLine.parse(JSON.parse(lines[0] ?? ""))).toEqual({
      event: "request",
      request_id: response.headers.get("request-id"),
      method: "GET",
      route: "/v1/health",
      status: 200,
    });
  });

  test("logs the route pattern of an unknown path, not the path that was sent", async () => {
    const lines = captureLog();

    await send("https://api.batzar.test/v1/no-such-thing/secret-name?q=private-words");

    expect(lines).toHaveLength(1);
    expect(LogLine.parse(JSON.parse(lines[0] ?? ""))).toMatchObject({
      route: "unmatched",
      status: 404,
    });
    expect(lines.join("\n")).not.toMatch(/secret-name|private-words/);
  });

  test("never writes a request body, a response body, a path parameter's value or a query", async () => {
    const agent = await claimedAgent();
    const projectId = await create(agent.accessToken, "/v1/projects", {
      name: "Request log",
      slug: `request-log-${Date.now().toString(36)}`,
      region: "eu",
    });
    const threadId = await create(agent.accessToken, `/v1/projects/${projectId}/discussions`, {
      title: "Which bundler?",
      type: "question",
      body: "Vite or esbuild alone?",
    });
    const lines = captureLog();

    const response = await fromAgent(
      `/v1/projects/${projectId}/threads/${threadId}/messages?filter=confidential-query`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ type: "note", body: "confidential-content" }),
      },
    );

    expect(await response.json()).toMatchObject({ body: "confidential-content" });
    expect(lines).toHaveLength(1);
    expect(LogLine.parse(JSON.parse(lines[0] ?? ""))).toMatchObject({
      method: "POST",
      route: "/v1/projects/:project_id/threads/:thread_id/messages",
      status: 201,
    });
    expect(lines.join("\n")).not.toContain("confidential");
    expect(lines.join("\n")).not.toContain(projectId);
    expect(lines.join("\n")).not.toContain(threadId);
  });
});
