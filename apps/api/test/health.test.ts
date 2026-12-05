import { exports } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";

describe("GET /v1/health", () => {
  test("answers 200 with a JSON body that says ok", async () => {
    const response = await exports.default.fetch("https://api.batzar.test/v1/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  test("returns the identifier of the request", async () => {
    const response = await exports.default.fetch("https://api.batzar.test/v1/health");

    expect(response.headers.get("request-id")).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
