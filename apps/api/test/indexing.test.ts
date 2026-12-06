import { exports } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";

describe("indexing", () => {
  test("an operation's answer refuses indexing", async () => {
    const response = await exports.default.fetch("https://api.batzar.test/v1/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  test("an error refuses indexing too", async () => {
    const response = await exports.default.fetch("https://api.batzar.test/v1/nowhere");

    expect(response.status).toBe(404);
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });
});
