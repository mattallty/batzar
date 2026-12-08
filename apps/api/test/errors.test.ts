import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { claimedAgent, fromAgent } from "./ceremony.ts";
import { send } from "./harness/index.ts";

const ErrorShape = z.strictObject({
  code: z.string().regex(/^[a-z]+(?:_[a-z]+)*$/),
  message: z.string().min(1),
  hint: z.string().min(1),
});

let projects = 0;

// Validation is shown on project_create, an operation that takes a body, as every operation that
// takes input validates it: the same application serves them all.
async function createProject(body: string): Promise<Response> {
  const agent = await claimedAgent();
  return fromAgent("/v1/projects", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}`, "content-type": "application/json" },
    body,
  });
}

function aProject(fields: { readonly name?: string | number } = {}): string {
  projects++;
  return JSON.stringify({ name: "A probe", slug: `probe-${projects}`, region: "eu", ...fields });
}

describe("the error shape", () => {
  test("answers an unknown route with 404 and route_not_found", async () => {
    const response = await send("https://api.batzar.test/v1/nothing-here");

    expect(response.status).toBe(404);
    const body = ErrorShape.parse(await response.json());
    expect(body.code).toBe("route_not_found");
  });

  test("answers a known path with an unknown method as an unknown route", async () => {
    const response = await send("https://api.batzar.test/v1/health", {
      method: "DELETE",
    });

    expect(response.status).toBe(404);
    expect(ErrorShape.parse(await response.json()).code).toBe("route_not_found");
  });

  test("answers a request that fails validation with 400 and invalid_request naming the field", async () => {
    const response = await createProject(aProject({ name: 42 }));

    expect(response.status).toBe(400);
    const body = ErrorShape.parse(await response.json());
    expect(body.code).toBe("invalid_request");
    expect(body.message).toContain("name: ");
  });

  test("answers a body that is not JSON with 400 and malformed_request", async () => {
    const response = await createProject("{not json");

    expect(response.status).toBe(400);
    expect(ErrorShape.parse(await response.json()).code).toBe("malformed_request");
  });

  test("lets a valid request through", async () => {
    const response = await createProject(aProject());

    expect(response.status).toBe(201);
  });
});
