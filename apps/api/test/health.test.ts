import { describe, expect, test } from "vite-plus/test";
import { send } from "./harness/index.ts";

// A Region that does not answer, and the report shared between calls, are shown on the stores of
// the Workers runtime: test/harness/workers/health.test.ts.

describe("GET /v1/health", () => {
  test("answers 200 and reports that each Region answers", async () => {
    const response = await send("https://api.batzar.test/v1/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await response.json()).toEqual({
      status: "ok",
      regions: {
        eu: { account_store: "ok", project_object: "ok" },
        us: { account_store: "ok", project_object: "ok" },
      },
    });
  });

  test("returns the identifier of the request", async () => {
    const response = await send("https://api.batzar.test/v1/health");

    expect(response.headers.get("request-id")).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
