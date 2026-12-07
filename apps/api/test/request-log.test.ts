import { createRoute, z } from "@hono/zod-openapi";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createApi } from "../src/app.ts";

const LogLine = z.strictObject({
  event: z.literal("request"),
  request_id: z.string().regex(/^req_/),
  method: z.string(),
  route: z.string(),
  status: z.number(),
});

function captureLogs() {
  const lines: Array<string> = [];
  const record = (...args: Array<unknown>) => {
    lines.push(args.map(String).join(" "));
  };
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(record);
  }
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the request log", () => {
  test("writes one line per request with identifiers, method, route and status only", async () => {
    const lines = captureLogs();

    const response = await exports.default.fetch("https://api.batzar.test/v1/health");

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
    const lines = captureLogs();

    await exports.default.fetch(
      "https://api.batzar.test/v1/no-such-thing/secret-name?q=private-words",
    );

    expect(lines).toHaveLength(1);
    expect(LogLine.parse(JSON.parse(lines[0] ?? ""))).toMatchObject({
      route: "unmatched",
      status: 404,
    });
    expect(lines.join("\n")).not.toMatch(/secret-name|private-words/);
  });

  test("never writes a request body, a response body, a path parameter's value or a query", async () => {
    const api = createApi();
    api.openapi(
      createRoute({
        method: "post",
        path: "/v1/probes/{probe_id}",
        operationId: "probe_update",
        request: {
          params: z.object({ probe_id: z.string() }),
          body: { content: { "application/json": { schema: z.object({ text: z.string() }) } } },
        },
        responses: {
          200: {
            description: "Echoes the text.",
            content: { "application/json": { schema: z.object({ text: z.string() }) } },
          },
        },
      }),
      (c) => c.json({ text: `echo ${c.req.valid("json").text}` }, 200),
    );
    const lines = captureLogs();

    const response = await api.request(
      "/v1/probes/prb_123?filter=confidential-query",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "confidential-content" }),
      },
      env,
    );

    expect(await response.json()).toEqual({ text: "echo confidential-content" });
    expect(lines).toHaveLength(1);
    expect(LogLine.parse(JSON.parse(lines[0] ?? ""))).toMatchObject({
      method: "POST",
      route: "/v1/probes/:probe_id",
      status: 200,
    });
    expect(lines.join("\n")).not.toMatch(/confidential|prb_123/);
  });
});
