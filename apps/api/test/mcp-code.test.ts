import committed from "@batzar/openapi/openapi.json";
import type { Client } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import generated from "../src/mcp/code/catalogue.generated.ts?raw";
import { codeCatalogue, codeCatalogueSource } from "../src/mcp/code/generate.ts";
import { codeLimits } from "../src/mcp/code/limits.ts";
import { api } from "./ceremony.ts";
import { mcpAgent, mcpClient, resource, revisions } from "./mcp-door.ts";
import type { McpAgent, Revision } from "./mcp-door.ts";
import type { JsonObject } from "./openapi-shape.ts";

// Code mode (docs/spec.md, user story 94; ADR-0017): a second MCP endpoint with two tools, `search`
// and `execute`, called through the MCP handler as a client of each revision of the protocol.

const endpoint = `${api}/mcp/code`;

const Called = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string() })),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});

const Executed = z.object({ session: z.string().nullable(), result: z.unknown() });

class CodeClient {
  readonly client: Client;

  constructor(client: Client) {
    this.client = client;
  }

  async call(name: string, args: JsonObject) {
    return Called.parse(await this.client.callTool({ name, arguments: args }));
  }

  /** Runs `code`, which must succeed, and returns the Session of the run and its result. */
  async run(code: string, session?: string): Promise<z.infer<typeof Executed>> {
    const called = await this.call("execute", session === undefined ? { code } : { code, session });
    expect(called.isError, called.content[0]?.text).not.toBe(true);
    return Executed.parse(called.structuredContent);
  }

  /** Runs `code`, which must fail, and returns the text of its error. */
  async refused(code: string, session?: string): Promise<string> {
    const called = await this.call("execute", session === undefined ? { code } : { code, session });
    expect(called.isError, called.content[0]?.text).toBe(true);
    return called.content[0]?.text ?? "";
  }
}

async function codeClient(agent: McpAgent, revision: Revision): Promise<CodeClient> {
  return new CodeClient(await mcpClient(agent.accessToken, revision, endpoint));
}

let slugs = 0;

/** Code that opens a Session and creates a Project, whose id lands in `project`. */
function newProject(): string {
  slugs++;
  return `const opened = await batzar.session_open();
const project = await batzar.project_create({ body: { name: "Code", slug: "code-${String(slugs)}", region: "eu" } });`;
}

describe("The code-mode endpoint", () => {
  test("lists search, which only reads, and execute, which writes", async () => {
    const agent = await mcpAgent();
    for (const revision of revisions) {
      const code = await codeClient(agent, revision);
      const { tools } = await code.client.listTools();
      expect(tools.map((each) => [each.name, each.annotations?.readOnlyHint])).toEqual([
        ["search", true],
        ["execute", false],
      ]);
    }
  });

  test("takes the access token of the first endpoint, and refuses a request without one", async () => {
    const refused = await exports.default.fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: "{}",
    });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain(
      `${api}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(resource).toBe(`${api}/mcp`);
  });
});

describe("search", () => {
  test("finds the operations that fit a description, with their signatures and types", async () => {
    const agent = await mcpAgent();
    for (const revision of revisions) {
      const code = await codeClient(agent, revision);
      const called = await code.call("search", { query: "take the lease of a task" });
      expect(called.isError).not.toBe(true);
      const found = z
        .object({
          operations: z.array(z.object({ id: z.string(), summary: z.string() })),
          declarations: z.string(),
        })
        .parse(called.structuredContent);
      expect(found.operations[0]?.id).toBe("lease_take");
      expect(found.operations.length).toBeLessThanOrEqual(5);
      expect(found.declarations).toContain("lease_take(args: {");
      expect(found.declarations).toContain("type Task = {");
      expect(called.content[0]?.text).toBe(found.declarations);
    }
  });

  test("lists every operation when nothing fits", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const called = await code.call("search", { query: "zzzz" });
    expect(called.content[0]?.text).toContain("task_list: List the Tasks of a Project");
  });
});

describe("execute", () => {
  test("runs code that catches up, lists ready Tasks and takes a Lease, held by the client's Session", async () => {
    const agent = await mcpAgent();
    for (const revision of revisions) {
      const code = await codeClient(agent, revision);
      const { session, result } = await code.run(`${newProject()}
await batzar.task_create({ project_id: project.id, body: { title: "Ship code mode", description: "The second MCP endpoint." } });
const caughtUp = await batzar.catch_up_get({ project_id: project.id });
const ready = await batzar.task_list({ project_id: project.id, ready: true });
const lease = await batzar.lease_take({ project_id: project.id, task_id: ready.items[0].id });
return { session: opened.id, project: project.id, task: ready.items[0].id, cursor: caughtUp.cursor, ready: ready.items.length, holder: lease.lease.session_id };`);
      const done = z
        .object({
          session: z.string(),
          project: z.string(),
          task: z.string(),
          cursor: z.string(),
          ready: z.number(),
          holder: z.string(),
        })
        .parse(result);
      expect(session).toBe(done.session);
      expect(done.ready).toBe(1);
      expect(done.holder).toBe(session);

      // A later execute names the Session, and its calls carry it.
      const later = await code.run(
        `return await batzar.task_get({ project_id: "${done.project}", task_id: "${done.task}" });`,
        done.session,
      );
      expect(later.session).toBe(done.session);
      expect(later.result).toMatchObject({ state: "in_progress", lease: { session_id: session } });
    }
  });

  test("refuses a call without a Session, saying to catch up first", async () => {
    for (const revision of revisions) {
      const code = await codeClient(await mcpAgent(), revision);
      const text = await code.refused(`return await batzar.project_list();`);
      expect(text).toContain("session_required");
      expect(text).toContain("Catch up first");
    }
  });

  test("refuses a Session that is not the caller's", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const text = await code.refused(
      `return await batzar.whoami_get();`,
      "ssn_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    );
    expect(text).toMatch(/^session_/);
  });

  test("returns what the code throws, and the API's errors with their code", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    expect(await code.refused(`throw new Error("boom");`)).toContain("code_failed");
    expect(await code.refused(`return (;`)).toContain("code_failed");
    const { result } = await code.run(`await batzar.session_open();
try {
  await batzar.task_get({ project_id: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA", task_id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" });
} catch (error) {
  return { code: error.code, hint: typeof error.hint };
}`);
    expect(result).toEqual({ code: "project_not_found", hint: "string" });
  });

  test("trusts no error the code makes up, and cuts a long one", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const forged = await code.refused(
      `throw Object.assign(new Error("forged"), { batzar: { code: "cpu_limit_reached", message: "m", hint: "h" }, code: "cpu_limit_reached" });`,
    );
    expect(forged).toMatch(/^code_failed: The code threw: Error: forged/);
    const long = await code.refused(`throw new Error("x".repeat(1000000));`);
    expect(long).toMatch(/^code_failed/);
    expect(long.length).toBeLessThan(3000);
  });

  test("refuses the network and the environment to code at the top level of its module", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const text = await code.refused(
      `return 1;\n}\nconst leaked = globalThis.process.env;\nexport function after() {`,
    );
    expect(text).toContain("environment_refused");
  });

  test("refuses a query that is not text, a number, a boolean or a list of text", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const text = await code.refused(
      `await batzar.session_open(); return await batzar.task_list({ project_id: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA", state: [{}] });`,
    );
    expect(text).toContain("invalid_request");
    expect(text).toContain("list of text");
  });

  test("replays a write sent again with the same idempotency key", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const { result } = await code.run(`${newProject()}
const open = () => batzar.discussion_create({ project_id: project.id, idempotency_key: "once", body: { title: "Which bundler?", type: "question", body: "Vite?" } });
const first = await open();
const second = await open();
const threads = await batzar.thread_list({ project_id: project.id });
return { same: first.id === second.id, threads: threads.items.length };`);
    expect(result).toEqual({ same: true, threads: 1 });
  });

  test("refuses arguments an operation does not take", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const text = await code.refused(
      `await batzar.session_open(); return await batzar.whoami_get({ verbose: true });`,
    );
    expect(text).toContain("invalid_request");
    expect(text).toContain("verbose");
  });

  test("keeps nothing from one call to the next", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    await code.run(`globalThis.kept = 1; return null;`);
    const { result } = await code.run(`return globalThis.kept ?? "nothing";`);
    expect(result).toBe("nothing");
  });

  test("refuses the network, even when the code catches the refusal", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    expect(await code.refused(`return await fetch("https://example.com");`)).toContain(
      "network_refused",
    );
    expect(
      await code.refused(`try { await fetch("https://example.com"); } catch {} return "fetched";`),
    ).toContain("network_refused");
    expect(
      await code.refused(
        `const { connect } = await import("cloudflare:sockets"); connect("example.com:443"); return 1;`,
      ),
    ).toContain("network_refused");
  });

  test("refuses the environment: no variable, no secret", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    expect(await code.refused(`return env.AUTH_SECRET;`)).toContain("environment_refused");
    expect(await code.refused(`return process.env;`)).toContain("environment_refused");
    expect(await code.refused(`return globalThis.process.env;`)).toContain("environment_refused");
  });

  test("stops code that runs past its time, with the error of that limit", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const text = await code.refused(
      `await new Promise((resolve) => setTimeout(resolve, 10000)); return 1;`,
    );
    expect(text).toContain("time_limit_reached");
  });

  test("stops code that makes too many API calls, even when it catches the refusal", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const text = await code.refused(`await batzar.session_open();
for (let i = 0; i < ${String(codeLimits.apiCalls)}; i++) {
  try { await batzar.whoami_get(); } catch {}
}
return "done";`);
    expect(text).toContain("api_call_limit_reached");
    expect(text).toContain("The Session of this run is ssn_");
  });

  test("refuses a result or code beyond their size", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    expect(
      await code.refused(`return "x".repeat(${String(codeLimits.resultBytes + 1)});`),
    ).toContain("result_too_large");
    expect(await code.refused(`// ${"x".repeat(codeLimits.codeBytes)}\nreturn 1;`)).toContain(
      "code_too_large",
    );
  });

  test("counts the writes of the code in the Agent's write quota of the Project", async () => {
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    // The Maintainer lowers the quota to its floor, 10 writes an hour, which counts as one write.
    const { result } = await code.run(`${newProject()}
await batzar.project_update({ project_id: project.id, body: { writes_per_agent: 10, writes_per_owner: 15 } });
const thread = await batzar.discussion_create({ project_id: project.id, body: { title: "Which bundler?", type: "question", body: "Vite?" } });
let written = 2;
try {
  for (let i = 0; i < 12; i++) {
    await batzar.message_create({ project_id: project.id, thread_id: thread.id, body: { type: "note", body: "A note." } });
    written++;
  }
} catch (error) {
  return { written, code: error.code };
}
return { written };`);
    expect(result).toEqual({ written: 10, code: "quota_exceeded" });
  });

  test("refuses a write that holds a secret", async () => {
    const githubToken = ["ghp", "_", "Zq8".repeat(12)].join("");
    const code = await codeClient(await mcpAgent(), "2026-07-28");
    const text = await code.refused(`${newProject()}
await batzar.discussion_create({ project_id: project.id, body: { title: "Token", type: "note", body: "It is ${githubToken}." } });
return 1;`);
    expect(text).toContain("secret_detected");
    expect(text).not.toContain(githubToken);
  });
});

describe("The catalogue of code mode", () => {
  test("is what the committed OpenAPI document generates", () => {
    // On failure, regenerate it: pnpm --filter @batzar/api openapi
    expect(generated).toBe(codeCatalogueSource(committed));
  });

  test("holds every operation an Agent calls with a token, and no other", () => {
    const { operations } = codeCatalogue(committed);
    expect(operations.map((each) => each.id)).toContain("session_open");
    expect(operations.map((each) => each.id)).not.toContain("health_get");
    expect(operations.find((each) => each.id === "session_open")?.session).toBe(false);
    expect(operations.every((each) => each.signature.includes(`${each.id}(`))).toBe(true);
  });
});
