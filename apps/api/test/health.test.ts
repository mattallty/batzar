import { env, exports } from "cloudflare:workers";
import { describe, expect, test, vi } from "vite-plus/test";
import { createApi } from "../src/app.ts";

describe("GET /v1/health", () => {
  test("answers 200 and reports that each Region answers", async () => {
    const response = await exports.default.fetch("https://api.batzar.test/v1/health");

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
    const response = await exports.default.fetch("https://api.batzar.test/v1/health");

    expect(response.headers.get("request-id")).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});

describe("GET /v1/health when a Region does not answer", () => {
  test("answers 503 region_unavailable and names the part that failed", async () => {
    // The account store of the US fails every query, as when D1 is down there.
    const prepare = vi.spyOn(env.ACCOUNTS_US, "prepare").mockImplementation(() => {
      throw new Error("D1 is down");
    });

    const response = await createApi().fetch(new Request("https://api.batzar.test/v1/health"), env);
    prepare.mockRestore();

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "region_unavailable",
      message: "Part of a Region does not answer: account_store in us.",
    });
  });

  test("shares one report between calls for a few seconds", async () => {
    const api = createApi();
    const prepare = vi.spyOn(env.ACCOUNTS_EU, "prepare");

    await api.fetch(new Request("https://api.batzar.test/v1/health"), env);
    await api.fetch(new Request("https://api.batzar.test/v1/health"), env);

    expect(prepare).toHaveBeenCalledOnce();
    prepare.mockRestore();
  });
});
