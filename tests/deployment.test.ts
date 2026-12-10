import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { UnwritableSetting, environmentFile } from "../apps/api/scripts/environment-file.ts";
import { newAuthSecret, newSigningKey } from "../apps/api/scripts/signing-key.ts";
import {
  check,
  describe as describeError,
  judgeApi,
  judgeKeySet,
  judgeCodeOptions,
  judgeSignIn,
  judgeWeb,
} from "../scripts/smoke-check.ts";

const root = join(import.meta.dirname, "..");
// Read through Wrangler itself, from the website's dependencies, so that environments are resolved as
// a deployment resolves them (what is inherited and what is not).
const wrangler = z
  .object({
    unstable_readConfig: z.function({
      input: [z.object({ config: z.string(), env: z.string().optional() })],
      output: z.unknown(),
    }),
  })
  .parse(
    await import(
      pathToFileURL(createRequire(join(root, "apps/web/package.json")).resolve("wrangler")).href
    ),
  );

/**
 * The observability settings of a deployed Worker. Strict, so that any other setting, such as a
 * log export destination, fails the test until it is reviewed against ADR-0001.
 */
const DeployedObservability = z.strictObject({
  enabled: z.literal(true),
  redact_query_string: z.literal(true),
  logs: z.strictObject({ enabled: z.literal(true), invocation_logs: z.literal(false) }),
  traces: z.strictObject({ enabled: z.literal(false) }),
});

const WorkerConfig = z.object({
  name: z.string(),
  account_id: z.string().optional(),
  workers_dev: z.boolean().optional(),
  preview_urls: z.boolean().optional(),
  routes: z.array(z.unknown()).optional(),
  logpush: z.boolean().optional(),
  tail_consumers: z.array(z.unknown()).optional(),
  observability: z.unknown(),
  vars: z.record(z.string(), z.unknown()),
});
type WorkerConfig = z.infer<typeof WorkerConfig>;

function refusing(): Response {
  return new Response("<html></html>", { headers: { "x-robots-tag": "noindex, nofollow" } });
}

function open(): Response {
  return new Response("<html></html>");
}

/** The configuration of the website's production Worker, or of the local Worker without one. */
function readConfig(env?: "production"): WorkerConfig {
  return WorkerConfig.parse(
    wrangler.unstable_readConfig({
      config: join(root, "apps", "web", "wrangler.jsonc"),
      // An empty name, not `undefined`: Wrangler would fall back to `CLOUDFLARE_ENV`.
      env: env ?? "",
    }),
  );
}

describe("the website's Worker", () => {
  test("commits no account identifier and no database identifier (ADR-0004)", () => {
    const source = readFileSync(join(root, "apps", "web", "wrangler.jsonc"), "utf8");
    expect(source).not.toMatch(/"(account_id|database_id|preview_database_id|zone_id)"\s*:/);
  });

  test("the local Worker is read without an environment", () => {
    expect(readConfig().name).toBe("batzar-web");
  });

  describe("in production", () => {
    const config = readConfig("production");

    test("is its own Worker, reachable on its own hostname only", () => {
      expect(config.name).toBe("batzar-web-production");
      expect(config.routes ?? []).toEqual([{ pattern: "batzar.io", custom_domain: true }]);
      expect(config.workers_dev).toBe(false);
      expect(config.preview_urls).toBe(false);
    });

    test("sends no invocation log, trace or log export, which could carry content (ADR-0001)", () => {
      expect(() => DeployedObservability.parse(config.observability)).not.toThrow();
      expect(config.logpush ?? false).toBe(false);
      expect(config.tail_consumers ?? []).toEqual([]);
    });

    test("reaches the API on the server", () => {
      expect(config.vars["API_ORIGIN"]).toBe("https://api.batzar.io");
    });
  });
});

describe("the smoke check", () => {
  const healthy = {
    status: "ok",
    regions: {
      eu: { account_store: "ok", project_object: "ok" },
      us: { account_store: "ok", project_object: "ok" },
    },
  };

  test("accepts a health report in which every Region answers", async () => {
    expect(await judgeApi(Response.json(healthy))).toMatchObject({ ok: true });
  });

  test("fails on region_unavailable and says which part", async () => {
    const verdict = await judgeApi(
      Response.json(
        {
          code: "region_unavailable",
          message: "Part of a Region does not answer: project_object in eu.",
          hint: "Retry in a moment.",
        },
        { status: 503 },
      ),
    );
    expect(verdict).toEqual({
      ok: false,
      reason:
        "GET /v1/health answered 503. region_unavailable: Part of a Region does not answer: project_object in eu.",
    });
  });

  test("fails on a report that leaves a Region out", async () => {
    const verdict = await judgeApi(
      Response.json({ status: "ok", regions: { eu: healthy.regions.eu } }),
    );
    expect(verdict.ok).toBe(false);
  });

  test("fails on an answer that is not JSON", async () => {
    const verdict = await judgeApi(new Response("<html>Bad gateway</html>", { status: 502 }));
    expect(verdict).toEqual({ ok: false, reason: "GET /v1/health answered 502 without JSON." });
  });

  test("accepts a Region's key set only when it publishes its key", async () => {
    const key = { kty: "EC", crv: "P-256", x: "x", y: "y", kid: "eu-2026-12-06-1a2b3c4d" };
    expect(await judgeKeySet(Response.json({ keys: [key] }), "eu")).toMatchObject({ ok: true });
    expect(await judgeKeySet(Response.json({ keys: [] }), "eu")).toMatchObject({ ok: false });
    expect(await judgeKeySet(new Response("Internal Server Error", { status: 500 }), "us")).toEqual(
      { ok: false, reason: "GET /us/.well-known/jwks.json answered 500 without JSON." },
    );
  });

  test("accepts sign-in codes only behind a real Turnstile site key", async () => {
    expect(
      await judgeCodeOptions(Response.json({ turnstile_site_key: "0x4AAAAAAAB1cDeFgHiJkLmN" })),
    ).toMatchObject({ ok: true });
    expect(
      await judgeCodeOptions(Response.json({ turnstile_site_key: "1x00000000000000000000AA" })),
    ).toEqual({
      ok: false,
      reason: "GET /auth/code/options gives Cloudflare's Turnstile test key.",
    });
    expect(
      await judgeCodeOptions(Response.json({ code: "codes_unavailable" }, { status: 503 })),
    ).toMatchObject({ ok: false });
  });

  test("accepts Owner sign-in only when it hands out a passkey challenge", async () => {
    const options = { challenge: "a-random-challenge-of-some-length", rpId: "batzar.io" };
    expect(await judgeSignIn(Response.json(options))).toMatchObject({ ok: true });
    expect(
      await judgeSignIn(Response.json({ code: "internal_error" }, { status: 500 })),
    ).toMatchObject({
      ok: false,
    });
    expect(await judgeSignIn(new Response("Bad gateway", { status: 502 }))).toMatchObject({
      ok: false,
    });
  });

  test("names the cause of a failed request", () => {
    const error = new TypeError("fetch failed", { cause: new Error("handshake failure") });
    expect(describeError(error)).toBe("TypeError: fetch failed (Error: handshake failure)");
  });

  test("checks the refusal of indexing on the website", async () => {
    expect(await judgeWeb(refusing(), "refused")).toMatchObject({ ok: true });
    expect(await judgeWeb(open(), "refused")).toMatchObject({ ok: false });
    expect(await judgeWeb(open(), "allowed")).toMatchObject({ ok: true });
    expect(await judgeWeb(refusing(), "allowed")).toMatchObject({ ok: false });
    expect(await judgeWeb(new Response("", { status: 404 }), "refused")).toMatchObject({
      ok: false,
    });
  });

  describe("against a deployment that is not ready yet", () => {
    let answered = 0;
    const server = createServer((_request, response) => {
      answered++;
      // The first two requests find the new deployment still unavailable.
      const ready = answered > 2;
      response.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          ready
            ? healthy
            : { code: "region_unavailable", message: "Part of a Region does not answer." },
        ),
      );
    });
    let origin = "";

    beforeAll(async () => {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("The test server has no port.");
      }
      origin = `http://127.0.0.1:${address.port}`;
    });
    afterAll(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });

    test("retries until it answers", async () => {
      const lines: Array<string> = [];
      const verdict = await check(
        new URL("/v1/health", origin),
        judgeApi,
        { attempts: 5, delayMs: 0, timeoutMs: 1000 },
        (line) => lines.push(line),
        {},
      );
      expect(verdict).toMatchObject({ ok: true });
      expect(lines).toHaveLength(2);
    });

    test("gives up after the last try", async () => {
      const verdict = await check(
        new URL("/v1/health", "http://127.0.0.1:9"),
        judgeApi,
        { attempts: 2, delayMs: 0, timeoutMs: 1000 },
        () => {},
        {},
      );
      expect(verdict.ok).toBe(false);
    });
  });
});

/** Settings of the form the Deploy workflow gives the server, with values of this test. */
function serverSettings() {
  return {
    SITE_ORIGIN: "https://batzar.io",
    API_ORIGIN: "https://api.batzar.io",
    EMAIL_DELIVERY: "send",
    EMAIL_DAILY_CAP: "800",
    EMAIL_ACCOUNT_ID: "an-account-of-this-test",
    EMAIL_API_TOKEN: "a-token-of-this-test",
    TURNSTILE_SITE_KEY: "a-site-key-of-this-test",
    TURNSTILE_SECRET_KEY: "a-secret-key-of-this-test",
    SITE_SECRET: "the-secret-of-the-website-in-the-tests",
    TOKEN_SIGNING_KEY_EU: newSigningKey("eu"),
    TOKEN_SIGNING_KEY_US: newSigningKey("us"),
    AUTH_SECRET: newAuthSecret(),
  };
}

describe("the settings file of the server", () => {
  test("writes each setting on a line of its own, quoted, as Node.js reads it back", () => {
    const written = serverSettings();
    const text = environmentFile(written);

    expect(text.split("\n").filter((line) => line !== "")).toHaveLength(
      Object.keys(written).length,
    );
    expect(parseEnv(text)).toEqual(written);
  });

  test("refuses a value that the file cannot carry, naming the setting only", () => {
    for (const value of ["it's", "two\nlines"]) {
      expect(() => environmentFile({ AUTH_SECRET: value })).toThrow(UnwritableSetting);
      expect(() => environmentFile({ AUTH_SECRET: value })).toThrow(/^AUTH_SECRET holds/);
    }
  });
});
