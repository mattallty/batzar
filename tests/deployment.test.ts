import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  jsonIn,
  missingSecrets,
  needsTurnstile,
  secretNamesIn,
  siteHostname,
  turnstilePlan,
  widgetName,
  wranglerEnv,
} from "../apps/api/scripts/ensure-secrets.ts";
import { UnwritableSetting, environmentFile } from "../apps/api/scripts/environment-file.ts";
import { settingsOf } from "../apps/api/scripts/server-bundle.ts";
import { newAuthSecret, newSigningKey } from "../apps/api/scripts/signing-key.ts";
import {
  accessHeaders,
  accessRefusal,
  check,
  describe as describeError,
  judgeAnonymous,
  judgeApi,
  judgeKeySet,
  judgeCodeOptions,
  judgeSignIn,
  judgeWeb,
  throughAccess,
} from "../scripts/smoke-check.ts";

const root = join(import.meta.dirname, "..");
const environments = ["staging", "production"] as const;
type Environment = (typeof environments)[number];

// Read through Wrangler itself, from the API's dependencies, so that environments are resolved as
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
      pathToFileURL(createRequire(join(root, "apps/api/package.json")).resolve("wrangler")).href
    ),
  );

const D1 = z.object({
  binding: z.string(),
  database_name: z.string().optional(),
  database_id: z.string().optional(),
  jurisdiction: z.string().optional(),
  migrations_dir: z.string().optional(),
});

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
  d1_databases: z.array(D1),
  durable_objects: z.object({
    bindings: z.array(z.object({ name: z.string(), class_name: z.string() })),
  }),
  migrations: z.array(z.unknown()),
  secrets: z.object({ required: z.array(z.string()).optional() }).optional(),
});
type WorkerConfig = z.infer<typeof WorkerConfig>;

/** What a database binding must keep across environments: its name, jurisdiction and migrations. */
function shape(databases: WorkerConfig["d1_databases"]): Array<Partial<z.infer<typeof D1>>> {
  return databases.map(({ binding, jurisdiction, migrations_dir }) => ({
    binding,
    jurisdiction,
    migrations_dir,
  }));
}

/** The secret names read from what `wrangler secret list --format json` prints for `names`. */
function listed(names: Array<string>): Set<string> {
  return secretNamesIn(
    `⛅️ wrangler\n${JSON.stringify(names.map((name) => ({ name, type: "secret_text" })))}`,
  );
}

function refusing(): Response {
  return new Response("<html></html>", { headers: { "x-robots-tag": "noindex, nofollow" } });
}

function open(): Response {
  return new Response("<html></html>");
}

/** The configuration of an environment, or of the local Worker without one. */
function readConfig(app: "api" | "web", env?: Environment): WorkerConfig {
  return WorkerConfig.parse(
    wrangler.unstable_readConfig({
      config: join(root, "apps", app, "wrangler.jsonc"),
      // An empty name, not `undefined`: Wrangler would fall back to `CLOUDFLARE_ENV`.
      env: env ?? "",
    }),
  );
}

/** Each Worker's hostname; none for production's API, whose hostname is the server's (#175). */
const hostnames: Record<"api" | "web", Record<Environment, string | undefined>> = {
  api: { staging: "api.staging.batzar.io", production: undefined },
  web: { staging: "staging.batzar.io", production: "batzar.io" },
};

describe.each(["api", "web"] as const)("the %s Worker", (app) => {
  test("commits no account identifier and no database identifier (ADR-0004)", () => {
    const source = readFileSync(join(root, "apps", app, "wrangler.jsonc"), "utf8");
    expect(source).not.toMatch(/"(account_id|database_id|preview_database_id|zone_id)"\s*:/);
  });

  describe.each(environments)("in %s", (env) => {
    const config = readConfig(app, env);

    test("is its own Worker, reachable on its own hostname only", () => {
      expect(config.name).toBe(`batzar-${app}-${env}`);
      const hostname = hostnames[app][env];
      expect(config.routes ?? []).toEqual(
        hostname === undefined ? [] : [{ pattern: hostname, custom_domain: true }],
      );
      expect(config.workers_dev).toBe(false);
      expect(config.preview_urls).toBe(false);
    });

    test("sends no invocation log, trace or log export, which could carry content (ADR-0001)", () => {
      expect(() => DeployedObservability.parse(config.observability)).not.toThrow();
      expect(config.logpush ?? false).toBe(false);
      expect(config.tail_consumers ?? []).toEqual([]);
    });
  });
});

describe("the API Worker", () => {
  const local = readConfig("api");

  describe.each(environments)("in %s", (env) => {
    const config = readConfig("api", env);

    test("binds the stores of the local Worker, in the same jurisdictions, under names of its own", () => {
      expect(shape(config.d1_databases)).toEqual(shape(local.d1_databases));
      for (const database of config.d1_databases) {
        expect(database.database_name).toMatch(new RegExp(`^batzar-${env}-`));
        expect(database.database_id).toBeUndefined();
      }
    });

    test("carries no Turnstile key in its variables: the local test keys pass every check", () => {
      expect(Object.keys(config.vars)).not.toContain("TURNSTILE_SITE_KEY");
      expect(Object.keys(config.vars)).not.toContain("TURNSTILE_SECRET_KEY");
    });

    test("caps the emails of a day", () => {
      expect(Number(config.vars["EMAIL_DAILY_CAP"])).toBeGreaterThan(0);
    });

    test("binds the Project objects, the email budget and their migrations", () => {
      expect(config.durable_objects).toEqual(local.durable_objects);
      expect(config.migrations).toEqual(local.migrations);
    });
  });

  test("requires no secret at deployment, so that the Deploy workflow can create the signing keys", () => {
    // With required secrets, `wrangler deploy` refuses a Worker that lacks them, before the
    // workflow's next step could create them (docs/deployment.md, "Secrets the API makes").
    for (const environment of environments) {
      expect(readConfig("api", environment).secrets?.required ?? []).toEqual([]);
    }
  });

  test("creates only the secrets a Worker lacks, and never replaces one", () => {
    const all = ["TOKEN_SIGNING_KEY_EU", "TOKEN_SIGNING_KEY_US", "AUTH_SECRET"];
    expect(missingSecrets(listed([]))).toEqual(all);
    expect(missingSecrets(listed(["TOKEN_SIGNING_KEY_EU"]))).toEqual(all.slice(1));
    expect(missingSecrets(listed(["AUTH_SECRET", "OTHER"]))).toEqual(all.slice(0, 2));
    expect(missingSecrets(listed(all))).toEqual([]);
    // An answer it cannot read stops the script rather than count as "no keys".
    expect(() => secretNamesIn("{}")).toThrow();
    expect(() => secretNamesIn('[{"type":"secret_text"}]')).toThrow();
  });

  test("staging and production send at most 1,000 emails a day together", () => {
    const caps = environments.map((environment) =>
      Number(readConfig("api", environment).vars["EMAIL_DAILY_CAP"]),
    );
    expect(caps.reduce((total, cap) => total + cap, 0)).toBeLessThanOrEqual(1000);
  });

  test("asks Turnstile nothing while the Worker has both of its keys", () => {
    expect(needsTurnstile(new Set(["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"]))).toBe(false);
    expect(needsTurnstile(new Set(["TURNSTILE_SITE_KEY"]))).toBe(true);
    expect(needsTurnstile(new Set())).toBe(true);
  });

  test("creates a Turnstile widget per environment once, and finds it again after a failed run", () => {
    const hostname = siteHostname("staging");
    const widget = {
      sitekey: "0x4AAAAAAAstaging",
      name: widgetName("staging"),
      domains: [hostname],
      mode: "managed",
    };
    expect(turnstilePlan([widget], widgetName("staging"), hostname)).toEqual({
      action: "reuse",
      sitekey: "0x4AAAAAAAstaging",
    });
    expect(turnstilePlan([widget], widgetName("production"), siteHostname("production"))).toEqual({
      action: "create",
    });
  });

  test("refuses a widget of that name that does not fit the website, or two of them", () => {
    const hostname = siteHostname("staging");
    const widget = {
      sitekey: "a",
      name: widgetName("staging"),
      domains: [hostname],
      mode: "managed",
    };
    expect(() =>
      turnstilePlan([widget, { ...widget, sitekey: "b" }], widget.name, hostname),
    ).toThrow(/Several/);
    expect(() =>
      turnstilePlan([{ ...widget, domains: ["elsewhere.test"] }], widget.name, hostname),
    ).toThrow(/does not allow/);
    expect(() => turnstilePlan([{ ...widget, mode: "invisible" }], widget.name, hostname)).toThrow(
      /managed/,
    );
  });

  test("gives each widget the hostname of its website", () => {
    expect(siteHostname("staging")).toBe("staging.batzar.io");
    expect(siteHostname("production")).toBe("batzar.io");
  });

  test("reads wrangler's JSON after a notice, as it prints it, and never quotes it in an error", () => {
    const listed = z.array(z.object({ sitekey: z.string(), name: z.string() }));
    expect(
      jsonIn('▲ [WARNING] Turnstile is in alpha\n[{"sitekey":"x","name":"y"}]', listed),
    ).toEqual([{ sitekey: "x", name: "y" }]);
    const created = JSON.stringify({ sitekey: "x", secret: "S3CRET", name: "y" }, null, 2);
    const withSecret = z.object({ sitekey: z.string(), secret: z.string() });
    expect(jsonIn(created, withSecret)).toEqual({ sitekey: "x", secret: "S3CRET" });
    const listedOnly = JSON.stringify({ sitekey: "x", name: "y" });
    expect(() => jsonIn(listedOnly, withSecret)).toThrow(
      "wrangler printed no JSON of the expected shape.",
    );
    try {
      jsonIn(created, z.object({ other: z.string() }));
    } catch (error) {
      expect(String(error)).not.toContain("S3CRET");
    }
  });

  test("staging and production share no storage", () => {
    const names = environments.flatMap((env) =>
      readConfig("api", env).d1_databases.map((database) => database.database_name),
    );
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("the secrets script", () => {
  test("runs wrangler at the level that prints its JSON, never at debug, and writes no log file", () => {
    // `info` hides what `secret list --format json` prints, and `debug` could print the keys.
    for (const inherited of [undefined, "info", "debug"]) {
      expect(wranglerEnv({ WRANGLER_LOG: inherited })).toMatchObject({
        WRANGLER_LOG: "log",
        WRANGLER_WRITE_LOGS: "false",
      });
    }
  });
});

describe("the website", () => {
  test("the local Worker is read without an environment", () => {
    expect(readConfig("web").name).toBe("batzar-web");
    expect(readConfig("api").name).toBe("batzar-api");
  });

  test("refuses indexing on staging, for good", () => {
    expect(readConfig("web", "staging").vars["INDEXING"]).toBe("refused");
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

  describe("behind Cloudflare Access", () => {
    const login = "https://batzar.cloudflareaccess.com/cdn-cgi/access/login/api.staging.batzar.io";
    // Lets through only the service token `id` / `secret`, as an Access application would.
    const server = createServer((request, response) => {
      const allowed =
        request.headers["cf-access-client-id"] === "id" &&
        request.headers["cf-access-client-secret"] === "secret";
      if (!allowed) {
        response.writeHead(302, { location: login });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(healthy));
    });
    let url = new URL("http://127.0.0.1");
    const once = { attempts: 1, delayMs: 0, timeoutMs: 1000 };

    beforeAll(async () => {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("The test server has no port.");
      }
      url = new URL(`http://127.0.0.1:${address.port}/v1/health`);
    });
    afterAll(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });

    test("reads the service token from the environment, only when both halves are set", () => {
      expect(
        accessHeaders({
          CLOUDFLARE_ACCESS_CLIENT_ID: "id",
          CLOUDFLARE_ACCESS_CLIENT_SECRET: "secret",
        }),
      ).toEqual({ "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret" });
      expect(accessHeaders({ CLOUDFLARE_ACCESS_CLIENT_ID: "id" })).toEqual({});
      expect(accessHeaders({})).toEqual({});
    });

    test("gets through with the service token", async () => {
      const verdict = await check(url, throughAccess(judgeApi), once, () => {}, {
        "CF-Access-Client-Id": "id",
        "CF-Access-Client-Secret": "secret",
      });
      expect(verdict).toMatchObject({ ok: true });
    });

    test("says that Access stopped it when the token is missing or wrong, and does not retry", async () => {
      const lines: Array<string> = [];
      const verdict = await check(
        url,
        throughAccess(judgeApi),
        { ...once, attempts: 5 },
        (line) => lines.push(line),
        {
          "CF-Access-Client-Id": "id",
          "CF-Access-Client-Secret": "wrong",
        },
      );
      expect(verdict.ok).toBe(false);
      expect(verdict.ok ? "" : verdict.reason).toMatch(
        /^Cloudflare Access redirected the request to its login page \(302\)\. Check the secrets/,
      );
      expect(lines).toEqual([]);
    });

    test("accepts that a request without a token is stopped", async () => {
      expect(await check(url, judgeAnonymous, once, () => {}, {})).toMatchObject({ ok: true });
    });

    test("fails when a request without a token gets through", async () => {
      const verdict = await judgeAnonymous(Response.json(healthy));
      expect(verdict).toEqual({
        ok: false,
        reason:
          "A request without a service token got 200: Cloudflare Access does not protect this hostname.",
      });
    });

    test("tells a refusal of Access from an error of the Workers or a challenge", async () => {
      // Strict service token authentication answers 401 or 403, in whatever body.
      expect(await accessRefusal(new Response("Forbidden", { status: 403 }))).toBe(
        "Cloudflare Access refused the request (403).",
      );
      expect(await accessRefusal(Response.json({ error: "invalid_token" }, { status: 401 }))).toBe(
        "Cloudflare Access refused the request (401).",
      );
      expect(
        await accessRefusal(
          new Response(null, { status: 302, headers: { location: "/cdn-cgi/access/login/x" } }),
        ),
      ).toBe("Cloudflare Access redirected the request to its login page (302).");
      // The API's own errors, a firewall challenge and an ordinary redirect are not Access.
      expect(
        await accessRefusal(
          Response.json({ code: "unauthorized", message: "No token." }, { status: 401 }),
        ),
      ).toBeUndefined();
      expect(
        await accessRefusal(
          new Response("Just a moment", { status: 403, headers: { "cf-mitigated": "challenge" } }),
        ),
      ).toBeUndefined();
      expect(
        await accessRefusal(
          new Response(null, { status: 302, headers: { location: "/elsewhere" } }),
        ),
      ).toBeUndefined();
      expect(
        await accessRefusal(
          new Response(null, {
            status: 302,
            headers: { location: "https://cloudflareaccess.com.example.org/" },
          }),
        ),
      ).toBeUndefined();
    });

    test("does not take a challenge for protection", async () => {
      const verdict = await judgeAnonymous(
        new Response("Just a moment", { status: 403, headers: { "cf-mitigated": "challenge" } }),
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
  test("holds the settings that send email, and stops without the two that email needs", () => {
    const settings = serverSettings();
    expect(settingsOf(settings)).toEqual(settings);
    const { EMAIL_ACCOUNT_ID: _account, EMAIL_API_TOKEN: _token, ...withoutEmail } = settings;
    expect(() => settingsOf(withoutEmail)).toThrow(/EMAIL_ACCOUNT_ID, EMAIL_API_TOKEN/);
  });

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
