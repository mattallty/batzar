import { env } from "cloudflare:workers";
import { describe, expect, test, vi } from "vite-plus/test";
import { createApi } from "../../../src/app.ts";

// The health report when a store of the Workers runtime fails, and how long it is shared: the
// failure is injected into a D1 binding, which no request can do.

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
