import { describe, expect, test } from "vite-plus/test";
import { send } from "./harness/index.ts";

describe("GET /v1/health", () => {
  test("answers 200 and reports that its storage answers", async () => {
    const response = await send("https://api.batzar.test/v1/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await response.json()).toEqual({
      status: "ok",
      account_store: "ok",
      project_store: "ok",
    });
  });

  test("returns the identifier of the request", async () => {
    const response = await send("https://api.batzar.test/v1/health");

    expect(response.headers.get("request-id")).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
