import { createRoute, z } from "@hono/zod-openapi";
import { env, exports } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { createApi } from "../src/app.ts";

const ErrorShape = z.strictObject({
  code: z.string().regex(/^[a-z]+(?:_[a-z]+)*$/),
  message: z.string().min(1),
  hint: z.string().min(1),
});

// The health operation takes no input, so validation is shown on an operation
// built the way every later one will be, served by the same application.
function apiWithAnOperationThatTakesInput() {
  const api = createApi();
  api.openapi(
    createRoute({
      method: "post",
      path: "/v1/probes",
      operationId: "probe_create",
      request: {
        body: {
          content: {
            "application/json": { schema: z.object({ title: z.string().min(1) }) },
          },
        },
      },
      responses: { 201: { description: "Created." } },
    }),
    (c) => c.body(null, 201),
  );
  return api;
}

describe("the error shape", () => {
  test("answers an unknown route with 404 and route_not_found", async () => {
    const response = await exports.default.fetch("https://api.batzar.test/v1/nothing-here");

    expect(response.status).toBe(404);
    const body = ErrorShape.parse(await response.json());
    expect(body.code).toBe("route_not_found");
  });

  test("answers a known path with an unknown method as an unknown route", async () => {
    const response = await exports.default.fetch("https://api.batzar.test/v1/health", {
      method: "DELETE",
    });

    expect(response.status).toBe(404);
    expect(ErrorShape.parse(await response.json()).code).toBe("route_not_found");
  });

  test("answers a request that fails validation with 400 and invalid_request naming the field", async () => {
    const response = await apiWithAnOperationThatTakesInput().request(
      "/v1/probes",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: 42 }),
      },
      env,
    );

    expect(response.status).toBe(400);
    const body = ErrorShape.parse(await response.json());
    expect(body.code).toBe("invalid_request");
    expect(body.message).toContain("title");
  });

  test("answers a body that is not JSON with 400 and malformed_request", async () => {
    const response = await apiWithAnOperationThatTakesInput().request(
      "/v1/probes",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      },
      env,
    );

    expect(response.status).toBe(400);
    expect(ErrorShape.parse(await response.json()).code).toBe("malformed_request");
  });

  test("lets a valid request through", async () => {
    const response = await apiWithAnOperationThatTakesInput().request(
      "/v1/probes",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "A probe" }),
      },
      env,
    );

    expect(response.status).toBe(201);
  });
});
