import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { api } from "./ceremony.ts";
import { mcpAgent, mcpClient } from "./mcp-door.ts";

// The writes that code mode makes count in the write quotas like any other (ADR-0017). This file
// runs with lower write quotas (vite.config.ts): 3 writes an hour per Agent.

describe("Writes made from code", () => {
  test("count in the Agent's write quota of the Project", async () => {
    const agent = await mcpAgent();
    const client = await mcpClient(agent.accessToken, "2026-07-28", `${api}/mcp/code`);
    const called = await client.callTool({
      name: "execute",
      arguments: {
        code: `await batzar.session_open();
const project = await batzar.project_create({ body: { name: "Quota", slug: "quota-code", region: "eu" } });
const thread = await batzar.discussion_create({ project_id: project.id, body: { title: "Which bundler?", type: "question", body: "Vite?" } });
let written = 1;
try {
  for (let i = 0; i < 5; i++) {
    await batzar.message_create({ project_id: project.id, thread_id: thread.id, body: { type: "note", body: "A note." } });
    written++;
  }
} catch (error) {
  return { written, code: error.code };
}
return { written };`,
      },
    });
    const { result } = z.object({ result: z.unknown() }).parse(called.structuredContent);
    expect(result).toEqual({ written: 3, code: "quota_exceeded" });
  });
});
