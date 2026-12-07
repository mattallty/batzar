import {
  createExecutionContext,
  createScheduledController,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { createApi } from "../src/app.ts";
import { captured, takeFromBudget } from "../src/email.ts";
import type { EmailBudget } from "../src/email-budget.ts";
import worker from "../src/index.ts";
import { ensurePersonalWorkspace } from "../src/owners/workspaces.ts";
import { regional } from "../src/regions.ts";
import type { Region } from "../src/regions.ts";
import { SoftwareAuthenticator } from "./authenticator.ts";
import type { AuthenticationOptions, RegistrationOptions } from "./authenticator.ts";

// The website's origin in the tests (vite.config.ts): the relying party of passkeys.
const site = "https://batzar.test";

// Turnstile's verification, answered here rather than by Cloudflare. The token `human` passes,
// from the website's hostname, with the test secret key of wrangler.jsonc or with `realSecret`;
// `elsewhere` passes from another hostname; any other token fails. With `downSecret`, Cloudflare
// answers 500.
const human = "XXXX.DUMMY.TOKEN.XXXX";
const elsewhere = "token-from-another-site";
const realSecret = "0x4AAAAAAAnotARealSecretKey";
const downSecret = "0x4AAAAAAAdownSecretKey";
const siteverify = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const realFetch = globalThis.fetch;
const TurnstileCheck = z.object({ secret: z.string(), response: z.string() });
vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
  const request = new Request(input, init);
  if (request.url !== siteverify) {
    return realFetch(request);
  }
  const check = TurnstileCheck.parse(await request.json());
  if (check.secret === downSecret) {
    return new Response("Internal Server Error", { status: 500 });
  }
  const known = check.secret === env.TURNSTILE_SECRET_KEY || check.secret === realSecret;
  return Response.json({
    success: known && (check.response === human || check.response === elsewhere),
    hostname: check.response === human ? "batzar.test" : "elsewhere.test",
    action: "sign-in-code",
  });
});

let addresses = 0;
let mailboxes = 0;

/** A network address that no other request of these tests comes from. */
function freshAddress(): string {
  addresses++;
  return `172.16.${(addresses >> 8) & 255}.${addresses & 255}`;
}

/** An email address that no other test uses. */
function freshEmail(): string {
  mailboxes++;
  return `owner${mailboxes}@example.com`;
}

interface Call extends RequestInit {
  cookie?: string;
  address?: string;
  origin?: string;
}

/** A request from the website, as the browser sends it through the website's Worker. */
function call(path: string, init: Call = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("origin", init.origin ?? site);
  headers.set("cf-connecting-ip", init.address ?? freshAddress());
  if (init.cookie !== undefined) {
    headers.set("cookie", init.cookie);
  }
  return exports.default.fetch(`${site}${path}`, { ...init, headers });
}

function post(path: string, body: unknown, init: Call = {}): Promise<Response> {
  return call(path, {
    ...init,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A request to the API with some of its bindings replaced; a body makes it a POST. */
async function postWith(
  bindings: Partial<Cloudflare.Env>,
  path: string,
  body?: unknown,
): Promise<Response> {
  return createApi().fetch(
    new Request(`${site}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        origin: site,
        "cf-connecting-ip": freshAddress(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, ...bindings },
  );
}

/** Where Cloudflare says a request comes from, which `exports.default` cannot set. */
async function postFrom(continent: string, path: string, body: unknown): Promise<Response> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const cf = { continent } as IncomingRequestCfProperties;
  return createApi().fetch(
    new Request(`${site}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: site,
        "cf-connecting-ip": freshAddress(),
      },
      body: JSON.stringify(body),
      cf,
    }),
    env,
  );
}

function emailsTo(to: string) {
  return captured.filter((message) => message.to === to);
}

function lastCode(to: string): string {
  const code = /\b(\d{6})\b/.exec(emailsTo(to).at(-1)?.subject ?? "")?.[1];
  if (code === undefined) {
    throw new Error(`No code was sent to ${to}.`);
  }
  return code;
}

/** The cookies a response sets, as the browser would send them back. */
function cookiesOf(...responses: Array<Response>): string {
  return responses
    .flatMap((response) => response.headers.getSetCookie())
    .map((header) => header.split(";")[0])
    .filter((pair) => !/=(;|$)/.test(`${pair};`))
    .join("; ");
}

const ApiError = z.object({ code: z.string(), message: z.string(), hint: z.string() });

async function errorCode(response: Response): Promise<string> {
  return ApiError.parse(await response.json()).code;
}

/** Signs up (or in) with an emailed code, and returns the session cookie. */
async function signIn(email: string, region?: Region): Promise<{ cookie: string; region: string }> {
  const sent = await post(
    "/auth/code",
    region === undefined
      ? { email, turnstile_token: human }
      : { email, region, turnstile_token: human },
  );
  expect(sent.status).toBe(200);
  const signedIn = await post("/auth/code/verify", { email, code: lastCode(email) });
  expect(signedIn.status).toBe(200);
  const body = z.object({ region: z.string() }).parse(await signedIn.json());
  return { cookie: cookiesOf(signedIn), region: body.region };
}

const Session = z.object({
  owner: z.object({ id: z.string(), name: z.string(), email: z.string() }),
  region: z.enum(["eu", "us"]),
  personal_workspace: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
  signed_in_at: z.iso.datetime(),
  recent_sign_in: z.boolean(),
  passkeys: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      created_at: z.string(),
      last_used_at: z.iso.datetime().nullable(),
    }),
  ),
});

async function session(cookie: string) {
  const response = await call("/auth/session", { cookie });
  expect(response.status).toBe(200);
  return Session.parse(await response.json());
}

/** Adds a passkey on a new software authenticator, with the session given. */
async function addPasskey(region: string, cookie: string, name = "Laptop") {
  const authenticator = new SoftwareAuthenticator(site);
  const options = await call(`/auth/${region}/passkey/generate-register-options`, { cookie });
  expect(options.status).toBe(200);
  const credential = await authenticator.create(await options.json<RegistrationOptions>());
  const registered = await post(
    `/auth/${region}/passkey/verify-registration`,
    { response: credential, name },
    { cookie: `${cookie}; ${cookiesOf(options)}` },
  );
  expect(registered.status).toBe(200);
  return authenticator;
}

/** Signs in with a passkey, from a browser that knows nothing of the account. */
async function signInWithPasskey(authenticator: SoftwareAuthenticator, origin = site) {
  const options = await call("/auth/passkey/options");
  expect(options.status).toBe(200);
  const assertion = await authenticator.get(await options.json<AuthenticationOptions>(), origin);
  return post("/auth/passkey/verify", { response: assertion }, { cookie: cookiesOf(options) });
}

async function listPasskeys(region: string, cookie: string) {
  const response = await call(`/auth/${region}/passkey/list-user-passkeys`, { cookie });
  expect(response.status).toBe(200);
  return z
    .array(z.looseObject({ id: z.string(), name: z.string().nullable() }))
    .parse(await response.json());
}

async function countIn(region: Region, sql: string, ...values: Array<string>): Promise<number> {
  const row = await regional(env, region)
    .accounts.prepare(sql)
    .bind(...values)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Rows of the Directory, as JSON values. */
async function directory(sql: string, ...values: Array<string>) {
  return env.DIRECTORY.prepare(sql)
    .bind(...values)
    .all<Record<string, string>>();
}

/** The passkey challenges pending in the EU store. */
function challenges(): Promise<number> {
  return countIn(
    "eu",
    "SELECT count(*) AS n FROM verifications WHERE value LIKE '%authentication%'",
  );
}

/** Makes the sessions of an Owner look as if they were opened twenty minutes ago. */
async function ageSessions(region: Region, ownerId: string): Promise<void> {
  await regional(env, region)
    .accounts.prepare("UPDATE owner_sessions SET created_at = ?1 WHERE owner_id = ?2")
    .bind(new Date(Date.now() - 20 * 60 * 1000).toISOString(), ownerId)
    .run();
}

describe("sign-up with an emailed code", () => {
  test("creates the account in the Region chosen, with a personal Workspace", async () => {
    const email = freshEmail();
    const { cookie, region } = await signIn(email, "us");
    expect(region).toBe("us");

    const [message] = emailsTo(email);
    expect(message?.subject).toMatch(/^\d{6} is your Batzar sign-in code$/);
    expect(message?.text).toContain("valid for five minutes");

    const signedIn = await session(cookie);
    expect(signedIn).toMatchObject({ region: "us", owner: { email, name: "" } });
    expect(signedIn.owner.id).toMatch(/^own_/);
    expect(signedIn.personal_workspace.slug).toMatch(/^w-[0-9a-z]{8}$/);

    // Written to the US store only.
    expect(await countIn("us", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)).toBe(1);
    expect(await countIn("eu", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)).toBe(0);
    expect(
      await countIn(
        "us",
        "SELECT count(*) AS n FROM workspace_members WHERE owner_id = ?1 AND role = 'owner'",
        signedIn.owner.id,
      ),
    ).toBe(1);
  });

  test("the Directory learns the Owner's and the Workspace's Region and slug, never the email", async () => {
    const email = freshEmail();
    const { cookie } = await signIn(email, "eu");
    const { owner, personal_workspace: workspace } = await session(cookie);

    expect(
      (await directory("SELECT region FROM identifiers WHERE id = ?1", owner.id)).results,
    ).toEqual([{ region: "eu" }]);
    expect(
      (await directory("SELECT value FROM published_identifiers WHERE id = ?1", workspace.id))
        .results,
    ).toEqual([{ value: workspace.slug }]);

    // Nothing in the Directory holds the address, any part of it, or anything about passkeys.
    const everything = JSON.stringify([
      (await directory("SELECT * FROM identifiers")).results,
      (await directory("SELECT * FROM published_identifiers")).results,
    ]);
    expect(everything).not.toContain("@");
    expect(everything).not.toContain(email.split("@")[0]);
  });

  test("goes to the Region nearest the request when none is named", async () => {
    const email = freshEmail();
    expect((await postFrom("NA", "/auth/code", { email, turnstile_token: human })).status).toBe(
      200,
    );
    const signedIn = await post("/auth/code/verify", { email, code: lastCode(email) });
    expect(await signedIn.json()).toMatchObject({ region: "us" });
  });

  test("an existing account keeps its Region, whatever the request names", async () => {
    const email = freshEmail();
    await signIn(email, "eu");
    const again = await signIn(email, "us");
    expect(again.region).toBe("eu");
    expect(await countIn("us", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)).toBe(0);
  });

  test("answers the same whether the address has an account or not", async () => {
    const known = freshEmail();
    await signIn(known, "eu");
    const first = await post("/auth/code", { turnstile_token: human, email: known, region: "us" });
    const second = await post("/auth/code", {
      turnstile_token: human,
      email: freshEmail(),
      region: "us",
    });
    expect(first.headers.getSetCookie()).toEqual(second.headers.getSetCookie());
    expect(await first.json()).toEqual(await second.json());
    const wrongRegion = await post("/auth/code", {
      turnstile_token: human,
      email: known,
      region: "ap",
    });
    const wrongRegionToo = await post("/auth/code", {
      turnstile_token: human,
      email: freshEmail(),
      region: "ap",
    });
    expect(wrongRegion.status).toBe(400);
    expect(await wrongRegion.json()).toEqual(await wrongRegionToo.json());
  });

  test("makes the account in the Region this browser asked for, whatever codes others ask for", async () => {
    const email = freshEmail();
    const mine = await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const euCode = lastCode(email);
    // Someone else asks for a code for the same address, for the other Region.
    await post("/auth/code", { turnstile_token: human, email, region: "us" });
    const usCode = lastCode(email);
    const cookie = cookiesOf(mine);
    const refused = await post("/auth/code/verify", { email, code: usCode }, { cookie });
    expect(await errorCode(refused)).toBe("invalid_code");
    const signedIn = await post("/auth/code/verify", { email, code: euCode }, { cookie });
    expect(signedIn.status).toBe(200);
    expect(await signedIn.json()).toMatchObject({ region: "eu" });
    expect(cookiesOf(signedIn)).toMatch(/batzar-eu\.session_token=/);
    // The other Region's code makes no second account, with or without the cookie.
    expect(await errorCode(await post("/auth/code/verify", { email, code: usCode }))).toBe(
      "invalid_code",
    );
    expect(await countIn("us", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)).toBe(0);
  });

  test("refuses to guess the Region when codes are pending in both and the browser asked none", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    await post("/auth/code", { turnstile_token: human, email, region: "us" });
    const refused = await post("/auth/code/verify", { email, code: lastCode(email) });
    expect(await errorCode(refused)).toBe("invalid_code");
    expect(await countIn("eu", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)).toBe(0);
    expect(await countIn("us", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)).toBe(0);
  });

  test("gives a personal Workspace at the next sign-in if the first one failed to", async () => {
    const email = freshEmail();
    const { cookie } = await signIn(email, "us");
    const { owner } = await session(cookie);
    const { accounts } = regional(env, "us");
    await accounts.batch([
      accounts.prepare("DELETE FROM workspace_members WHERE owner_id = ?1").bind(owner.id),
      accounts.prepare(
        "DELETE FROM workspaces WHERE id NOT IN (SELECT workspace_id FROM workspace_members)",
      ),
    ]);
    const again = await signIn(email);
    expect((await session(again.cookie)).personal_workspace).not.toBeNull();
  });

  test("refuses an account while the other Region is signing up the same address", async () => {
    const email = freshEmail();
    // A sign-up of the same address is under way in the US.
    await regional(env, "us")
      .accounts.prepare("INSERT INTO sign_up_claims (email, expires_at) VALUES (?1, ?2)")
      .bind(email, new Date(Date.now() + 60_000).toISOString())
      .run();
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const refused = await post("/auth/code/verify", { email, code: lastCode(email) });
    expect(refused.status).not.toBe(200);
    expect(await countIn("eu", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)).toBe(0);
    // The refused sign-up leaves no claim behind that would hold up the US one.
    expect(
      await countIn("eu", "SELECT count(*) AS n FROM sign_up_claims WHERE email = ?1", email),
    ).toBe(0);

    // Once the US claim has lapsed, the address can be signed up here.
    await regional(env, "us")
      .accounts.prepare("DELETE FROM sign_up_claims WHERE email = ?1")
      .bind(email)
      .run();
    expect((await signIn(email, "eu")).region).toBe("eu");
  });

  test("two sign-ups of one address at once, one per Region, make one account at most", async () => {
    const email = freshEmail();
    const inEu = await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const euCode = lastCode(email);
    const inUs = await post("/auth/code", { turnstile_token: human, email, region: "us" });
    const usCode = lastCode(email);
    await Promise.all([
      post("/auth/code/verify", { email, code: euCode }, { cookie: cookiesOf(inEu) }),
      post("/auth/code/verify", { email, code: usCode }, { cookie: cookiesOf(inUs) }),
    ]);
    const accounts =
      (await countIn("eu", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)) +
      (await countIn("us", "SELECT count(*) AS n FROM owners WHERE email = ?1", email));
    expect(accounts).toBeLessThanOrEqual(1);
  });

  test("sign-ins that overlap make one personal Workspace", async () => {
    const { cookie } = await signIn(freshEmail(), "eu");
    const { owner } = await session(cookie);
    const { accounts } = regional(env, "eu");
    await accounts
      .prepare("DELETE FROM workspaces WHERE personal_owner_id = ?1")
      .bind(owner.id)
      .run();
    await Promise.all([
      ensurePersonalWorkspace(env, "eu", owner.id),
      ensurePersonalWorkspace(env, "eu", owner.id),
      ensurePersonalWorkspace(env, "eu", owner.id),
    ]);
    expect(
      await countIn(
        "eu",
        "SELECT count(*) AS n FROM workspaces WHERE personal_owner_id = ?1",
        owner.id,
      ),
    ).toBe(1);
    expect(
      await countIn(
        "eu",
        "SELECT count(*) AS n FROM workspace_members WHERE owner_id = ?1",
        owner.id,
      ),
    ).toBe(1);
    const { personal_workspace: workspace } = await session(cookie);
    expect(
      (await directory("SELECT id FROM published_identifiers WHERE value = ?1", workspace.slug))
        .results,
    ).toEqual([{ id: workspace.id }]);
  });

  test("refuses a malformed request or an unknown Region", async () => {
    expect(
      await errorCode(
        await post("/auth/code", { turnstile_token: human, email: "not-an-address" }),
      ),
    ).toBe("invalid_request");
    expect(
      await errorCode(
        await post("/auth/code", { turnstile_token: human, email: freshEmail(), region: "ap" }),
      ),
    ).toBe("invalid_request");
  });
});

describe("the emailed code", () => {
  test("is six digits, works once, and is refused when wrong", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const code = lastCode(email);
    const wrong = code === "000000" ? "111111" : "000000";
    expect(await errorCode(await post("/auth/code/verify", { email, code: wrong }))).toBe(
      "invalid_code",
    );
    expect((await post("/auth/code/verify", { email, code })).status).toBe(200);
    expect(await errorCode(await post("/auth/code/verify", { email, code }))).toBe("invalid_code");
  });

  test("allows three attempts", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const code = lastCode(email);
    const wrong = code === "000000" ? "111111" : "000000";
    const codes = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      codes.push(await errorCode(await post("/auth/code/verify", { email, code: wrong })));
    }
    codes.push(await errorCode(await post("/auth/code/verify", { email, code })));
    // The right code, after three wrong ones, no longer works.
    expect(codes).toEqual(["invalid_code", "invalid_code", "invalid_code", "too_many_attempts"]);
  });

  test("expires after five minutes", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "us" });
    await regional(env, "us")
      .accounts.prepare("UPDATE verifications SET expires_at = ?1 WHERE identifier = ?2")
      .bind(new Date(Date.now() - 1000).toISOString(), `sign-in-otp-${email}`)
      .run();
    expect(await errorCode(await post("/auth/code/verify", { email, code: lastCode(email) }))).toBe(
      "invalid_code",
    );
  });

  test("is stored hashed, not as sent", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const row = await regional(env, "eu")
      .accounts.prepare("SELECT value FROM verifications WHERE identifier = ?1")
      .bind(`sign-in-otp-${email}`)
      .first<{ value: string }>();
    expect(row?.value).not.toContain(lastCode(email));
  });

  test("says so when the email could not be sent, and leaves no code pending", async () => {
    const email = freshEmail();
    const failingEmail: SendEmail = {
      send: () => Promise.reject(new Error("The sending quota is spent.")),
    };
    const failing = {
      EMAIL_DELIVERY: "send",
      TURNSTILE_SECRET_KEY: realSecret,
      TURNSTILE_SITE_KEY: "0x4AAAAAAAsiteKey",
      EMAIL: failingEmail,
    };
    const refused = await postWith(failing, "/auth/code", {
      email,
      region: "eu",
      turnstile_token: human,
    });
    expect(refused.status).toBe(502);
    expect(await errorCode(refused)).toBe("code_not_sent");
    expect(
      await countIn(
        "eu",
        "SELECT count(*) AS n FROM verifications WHERE identifier = ?1",
        `sign-in-otp-${email}`,
      ),
    ).toBe(0);
  });

  test("is rate-limited per email address and per network address", async () => {
    const email = freshEmail();
    const statuses = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      statuses.push(
        (await post("/auth/code", { turnstile_token: human, email, region: "eu" })).status,
      );
    }
    expect(statuses).toEqual([200, 200, 200, 429]);

    const address = freshAddress();
    const fromOneNetwork = [];
    for (let attempt = 0; attempt < 11; attempt++) {
      fromOneNetwork.push(
        (await post("/auth/code", { turnstile_token: human, email: freshEmail() }, { address }))
          .status,
      );
    }
    expect(fromOneNetwork.at(-1)).toBe(429);
    expect(fromOneNetwork.slice(0, 10).every((status) => status === 200)).toBe(true);
    const limited = await post(
      "/auth/code",
      { turnstile_token: human, email: freshEmail() },
      { address },
    );
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await errorCode(limited)).toBe("rate_limited");
  });
});

describe("the sending quota", () => {
  test("a code needs a Turnstile token that Cloudflare accepts", async () => {
    const email = freshEmail();
    expect(await errorCode(await post("/auth/code", { email, region: "eu" }))).toBe(
      "invalid_request",
    );
    const refused = await post("/auth/code", { email, region: "eu", turnstile_token: "bot" });
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe("challenge_failed");
    expect(emailsTo(email)).toHaveLength(0);
  });

  test("the sign-in page gets the Turnstile site key", async () => {
    const options = await call("/auth/code/options");
    expect(options.status).toBe(200);
    expect(options.headers.get("Cache-Control")).toBe("no-store");
    expect(await options.json()).toEqual({ turnstile_site_key: env.TURNSTILE_SITE_KEY });
  });

  test("without Turnstile keys, no code is sent", async () => {
    const email = freshEmail();
    const refused = await postWith({ TURNSTILE_SECRET_KEY: "" }, "/auth/code", {
      email,
      region: "eu",
      turnstile_token: human,
    });
    expect(refused.status).toBe(503);
    expect(await errorCode(refused)).toBe("codes_unavailable");
    expect(emailsTo(email)).toHaveLength(0);
  });

  test("refuses Cloudflare's test keys where email really goes out, and a bad cap", async () => {
    for (const bindings of [{ EMAIL_DELIVERY: "send" }, { EMAIL_DAILY_CAP: "many" }]) {
      const options = await postWith(bindings, "/auth/code/options");
      expect(options.status).toBe(503);
      expect(await errorCode(options)).toBe("codes_unavailable");
      const email = freshEmail();
      const refused = await postWith(bindings, "/auth/code", {
        email,
        region: "eu",
        turnstile_token: human,
      });
      expect(await errorCode(refused)).toBe("codes_unavailable");
      expect(emailsTo(email)).toHaveLength(0);
    }
  });

  test("with real keys, a token must come from the website's hostname", async () => {
    const real = { TURNSTILE_SECRET_KEY: realSecret, TURNSTILE_SITE_KEY: "0x4AAAAAAAsiteKey" };
    const email = freshEmail();
    const foreign = await postWith(real, "/auth/code", {
      email,
      region: "eu",
      turnstile_token: elsewhere,
    });
    expect(await errorCode(foreign)).toBe("challenge_failed");
    const accepted = await postWith(real, "/auth/code", {
      email,
      region: "eu",
      turnstile_token: human,
    });
    expect(accepted.status).toBe(200);
  });

  test("when Cloudflare cannot check a token, no code is sent and the answer says to retry", async () => {
    const email = freshEmail();
    const refused = await postWith({ TURNSTILE_SECRET_KEY: downSecret }, "/auth/code", {
      email,
      region: "eu",
      turnstile_token: human,
    });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(await errorCode(refused)).toBe("codes_unavailable");
    expect(emailsTo(email)).toHaveLength(0);
  });

  test("codes have 80% of the cap over 24 hours, claim emails 10%, notices the rest, and none spends another's", async () => {
    const budget = env.EMAIL_BUDGET.get(env.EMAIL_BUDGET.idFromName("budget"));
    const hour = new Date().toISOString().slice(0, 13);
    const yesterday = new Date(Date.now() - 25 * 3600 * 1000).toISOString().slice(0, 13);
    await runInDurableObject(budget, async (_: EmailBudget, state) => {
      await state.storage.deleteAll();
      await state.storage.put(`code:${hour}`, 79);
      // Out of the window: neither counted nor kept.
      await state.storage.put(`code:${yesterday}`, 1000);
    });
    const capped = { EMAIL_DAILY_CAP: "100" };
    const email = freshEmail();
    const body = { email, region: "eu", turnstile_token: human };
    expect((await postWith(capped, "/auth/code", body)).status).toBe(200);
    const paused = await postWith(capped, "/auth/code", body);
    expect(paused.status).toBe(503);
    expect(await errorCode(paused)).toBe("codes_paused");
    expect(emailsTo(email)).toHaveLength(1);
    const notices = [];
    for (let index = 0; index < 11; index++) {
      notices.push(await takeFromBudget({ ...env, ...capped }, "notice"));
    }
    expect(notices.filter(Boolean)).toHaveLength(10);
    const claims = [];
    for (let index = 0; index < 11; index++) {
      claims.push(await takeFromBudget({ ...env, ...capped }, "claim"));
    }
    expect(claims.filter(Boolean)).toHaveLength(10);
    expect(await budget.sent("code")).toBe(80);
    expect(await budget.sent("claim")).toBe(10);
    expect(await budget.sent("notice")).toBe(10);
    await runInDurableObject(budget, async (_: EmailBudget, state) => {
      expect(await state.storage.get(`code:${yesterday}`)).toBeUndefined();
      await state.storage.deleteAll();
    });
  });

  test("an Owner gets at most ten notices a day, however often passkeys come and go", async () => {
    const email = freshEmail();
    const { cookie, region } = await signIn(email, "eu");
    const { owner } = await session(cookie);
    await addPasskey(region, cookie);
    expect(emailsTo(email).filter((message) => message.subject.includes("added"))).toHaveLength(1);
    await regional(env, "eu")
      .accounts.prepare("UPDATE counters SET value = 10 WHERE identifier = ?1")
      .bind(`notices-${owner.id}`)
      .run();
    await addPasskey(region, cookie, "Desktop");
    expect(emailsTo(email).filter((message) => message.subject.includes("added"))).toHaveLength(1);
    expect(
      await countIn("eu", "SELECT count(*) AS n FROM passkeys WHERE owner_id = ?1", owner.id),
    ).toBe(2);
  });
});

describe("guessing codes", () => {
  test("stops after ten wrong codes in an hour, across new codes", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    expect(await errorCode(await post("/auth/code/verify", { email, code: "000000" }))).toMatch(
      /invalid_code|too_many_attempts/,
    );
    // Nine wrong codes already counted this hour, then a tenth.
    await regional(env, "eu")
      .accounts.prepare("UPDATE counters SET value = 9 WHERE identifier = ?1")
      .bind(`sign-in-wrong-codes-${email}`)
      .run();
    await post("/auth/code/verify", { email, code: "000001" });
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const refused = await post("/auth/code/verify", { email, code: lastCode(email) });
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe("too_many_attempts");
  });

  test("wrong codes sent at once are each counted, and cannot pass the limit together", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const code = lastCode(email);
    const wrong = ["000000", "111111", "222222"].filter((guess) => guess !== code).slice(0, 2);
    await Promise.all(wrong.map((guess) => post("/auth/code/verify", { email, code: guess })));
    const count = () =>
      countIn(
        "eu",
        "SELECT value AS n FROM counters WHERE identifier = ?1",
        `sign-in-wrong-codes-${email}`,
      );
    expect(await count()).toBe(2);

    // Nine counted: of three guesses sent at once, one at most is checked.
    await regional(env, "eu")
      .accounts.prepare("UPDATE counters SET value = 9 WHERE identifier = ?1")
      .bind(`sign-in-wrong-codes-${email}`)
      .run();
    await post("/auth/code", { turnstile_token: human, email, region: "eu" });
    const statuses = await Promise.all(
      ["333333", "444444", "555555"].map(
        async (guess) => (await post("/auth/code/verify", { email, code: guess })).status,
      ),
    );
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(2);
  });

  test("a right code is not counted as a wrong one", async () => {
    const email = freshEmail();
    await signIn(email, "us");
    expect(
      await countIn(
        "us",
        "SELECT coalesce(sum(value), 0) AS n FROM counters WHERE identifier = ?1",
        `sign-in-wrong-codes-${email}`,
      ),
    ).toBe(0);
  });

  test("a forged challenge cookie removes nobody's pending code", async () => {
    const owner = await signIn(freshEmail(), "eu");
    const authenticator = await addPasskey(owner.region, owner.cookie);
    const victim = freshEmail();
    await post("/auth/code", { turnstile_token: human, email: victim, region: "eu" });
    const options = await call("/auth/passkey/options");
    const assertion = await authenticator.get(await options.json<AuthenticationOptions>());
    await post(
      "/auth/passkey/verify",
      { response: assertion },
      { cookie: `__Secure-batzar-eu.passkey-challenge=sign-in-otp-${victim}.forged` },
    );
    const signedIn = await post("/auth/code/verify", { email: victim, code: lastCode(victim) });
    expect(signedIn.status).toBe(200);
  });
});

describe("the session", () => {
  test("is a host-only, HTTP-only, secure cookie of the account's Region", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "us" });
    const signedIn = await post("/auth/code/verify", { email, code: lastCode(email) });
    const cookie = signedIn.headers
      .getSetCookie()
      .find((header) => header.startsWith("__Secure-batzar-us.session_token="));
    expect(cookie).toBeDefined();
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).not.toMatch(/Domain=/i);
    // The session token never reaches the page's scripts.
    expect(JSON.stringify(await signedIn.json())).not.toContain(
      cookie?.split("=")[1]?.split(".")[0],
    );
  });

  test("names the Owner, who can set a name, and ends at sign-out", async () => {
    const { cookie, region } = await signIn(freshEmail(), "eu");
    const named = await post(`/auth/${region}/update-user`, { name: "Ada" }, { cookie });
    expect(named.status).toBe(200);
    expect((await session(cookie)).owner.name).toBe("Ada");

    const out = await post("/auth/sign-out", {}, { cookie });
    expect(out.status).toBe(200);
    expect(await errorCode(await call("/auth/session", { cookie }))).toBe("not_signed_in");
  });

  test("signing in ends the session this browser holds in the other Region", async () => {
    const previous = await signIn(freshEmail(), "eu");
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email, region: "us" });
    const signedIn = await post(
      "/auth/code/verify",
      { email, code: lastCode(email) },
      { cookie: previous.cookie },
    );
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^__Secure-batzar-eu\.session_token=; Max-Age=0; Path=\//),
    );
    // The previous Owner's session is over, not only its cookie.
    expect(await errorCode(await call("/auth/session", { cookie: previous.cookie }))).toBe(
      "not_signed_in",
    );
    const both = `${previous.cookie}; ${cookiesOf(signedIn)}`;
    expect(await session(both)).toMatchObject({ region: "us", owner: { email } });
  });

  test("with sessions in both Regions, shows the latest, and signs out of both", async () => {
    const first = await signIn(freshEmail(), "eu");
    const email = freshEmail();
    const second = await signIn(email, "us");
    const both = `${first.cookie}; ${second.cookie}`;
    expect(await session(both)).toMatchObject({ region: "us", owner: { email } });

    const out = await post("/auth/sign-out", {}, { cookie: both });
    expect(out.status).toBe(200);
    const expired = out.headers.getSetCookie();
    expect(expired).toContainEqual(expect.stringMatching(/^__Secure-batzar-eu\.session_token=;/));
    expect(expired).toContainEqual(expect.stringMatching(/^__Secure-batzar-us\.session_token=;/));
    expect(await errorCode(await call("/auth/session", { cookie: first.cookie }))).toBe(
      "not_signed_in",
    );
    expect(await errorCode(await call("/auth/session", { cookie: second.cookie }))).toBe(
      "not_signed_in",
    );
  });

  test("is refused without a cookie", async () => {
    expect(await errorCode(await call("/auth/session"))).toBe("not_signed_in");
  });

  test("leaves every other operation of Better Auth out of reach", async () => {
    for (const path of [
      "/auth/eu/sign-in/email-otp",
      "/auth/eu/email-otp/send-verification-otp",
      "/auth/us/sign-up/email",
      "/auth/us/passkey/verify-authentication",
      "/auth/eu/organization/create",
    ]) {
      const response = await post(path, {});
      expect(response.status, path).toBe(404);
    }
  });
});

describe("passkeys", () => {
  test("an Owner adds several, names them, and sees when each was created and last used", async () => {
    const email = freshEmail();
    const { cookie, region } = await signIn(email, "eu");
    const laptop = await addPasskey(region, cookie, "Laptop");
    await addPasskey(region, cookie, "Desktop");

    const listed = await listPasskeys(region, cookie);
    expect(
      listed.map((passkey) => passkey.name ?? "").toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["Desktop", "Laptop"]);
    expect(emailsTo(email).filter((message) => message.subject.includes("added"))).toHaveLength(2);

    expect((await signInWithPasskey(laptop)).status).toBe(200);
    const used = await regional(env, "eu")
      .accounts.prepare("SELECT name, last_used_at FROM passkeys WHERE credential_id = ?1")
      .bind(laptop.id)
      .first<{ name: string; last_used_at: number | null }>();
    expect(used?.last_used_at).toBeGreaterThan(Date.now() - 60_000);
    const shown = (await session(cookie)).passkeys;
    expect(shown.map((passkey) => passkey.name)).toEqual(["Laptop", "Desktop"]);
    expect(shown[0]?.last_used_at).not.toBeNull();
    expect(shown[1]?.last_used_at).toBeNull();

    const [first] = listed;
    const renamed = await post(
      `/auth/${region}/passkey/update-passkey`,
      { id: first?.id, name: "Work laptop" },
      { cookie },
    );
    expect(renamed.status).toBe(200);
    expect((await listPasskeys(region, cookie)).map((passkey) => passkey.name)).toContain(
      "Work laptop",
    );
  });

  test("signs in without an email address, in the Region that holds the passkey", async () => {
    for (const region of ["eu", "us"] as const) {
      const email = freshEmail();
      const { cookie } = await signIn(email, region);
      const authenticator = await addPasskey(region, cookie);

      const signedIn = await signInWithPasskey(authenticator);
      expect(signedIn.status).toBe(200);
      expect(await signedIn.clone().json()).toMatchObject({ signed_in: true, region });
      expect((await session(cookiesOf(signedIn))).owner.email).toBe(email);
    }
  });

  test("the challenge copied to the other Region is gone once used", async () => {
    const { cookie, region } = await signIn(freshEmail(), "us");
    const authenticator = await addPasskey(region, cookie);
    const before = await challenges();
    expect((await signInWithPasskey(authenticator)).status).toBe(200);
    expect(await challenges()).toBe(before);
  });

  test("refuses a passkey that belongs to no account, or used from another origin", async () => {
    const stranger = new SoftwareAuthenticator(site);
    await stranger.create({ challenge: "x", rp: { id: "batzar.test" }, user: { id: "x" } });
    expect(await errorCode(await signInWithPasskey(stranger))).toBe("passkey_not_found");

    const { cookie, region } = await signIn(freshEmail(), "eu");
    const authenticator = await addPasskey(region, cookie);
    expect(await errorCode(await signInWithPasskey(authenticator, "https://evil.test"))).toBe(
      "passkey_refused",
    );
  });

  test("adding one needs a session, and a recent sign-in", async () => {
    expect((await call("/auth/eu/passkey/generate-register-options")).status).toBe(401);
    const { cookie, region } = await signIn(freshEmail(), "eu");
    const { owner, recent_sign_in: fresh } = await session(cookie);
    expect(fresh).toBe(true);
    await ageSessions("eu", owner.id);
    expect((await session(cookie)).recent_sign_in).toBe(false);
    expect(
      (await call(`/auth/${region}/passkey/generate-register-options`, { cookie })).status,
    ).toBe(403);
  });

  test("removing one needs a recent sign-in, and tells the Owner by email", async () => {
    const email = freshEmail();
    const { cookie, region } = await signIn(email, "us");
    await addPasskey(region, cookie);
    const [passkey] = await listPasskeys(region, cookie);
    const { owner } = await session(cookie);

    await ageSessions("us", owner.id);
    const stale = await post(
      `/auth/${region}/passkey/delete-passkey`,
      { id: passkey?.id },
      { cookie },
    );
    expect(stale.status).toBe(403);
    expect(await stale.text()).toContain("SESSION_NOT_FRESH");

    const fresh = await signIn(email);
    const removed = await post(
      `/auth/${region}/passkey/delete-passkey`,
      { id: passkey?.id },
      { cookie: fresh.cookie },
    );
    expect(removed.status).toBe(200);
    expect(await listPasskeys(region, fresh.cookie)).toEqual([]);
    expect(emailsTo(email).at(-1)?.subject).toBe("A passkey was removed from your Batzar account");
  });

  test("an account holds at most twenty", async () => {
    const { cookie, region } = await signIn(freshEmail(), "eu");
    const { owner } = await session(cookie);
    const accounts = regional(env, "eu").accounts;
    await accounts.batch(
      Array.from({ length: 20 }, (_, index) =>
        accounts
          .prepare(
            "INSERT INTO passkeys (id, name, public_key, owner_id, credential_id, counter, device_type, backed_up, created_at) VALUES (?1, ?2, 'k', ?3, ?4, 0, 'singleDevice', 0, ?5)",
          )
          .bind(
            `pk_${owner.id}_${index}`,
            `Key ${index}`,
            owner.id,
            `${owner.id}-${index}`,
            new Date().toISOString(),
          ),
      ),
    );
    const refused = await call(`/auth/${region}/passkey/generate-register-options`, { cookie });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("PASSKEY_CEILING_REACHED");
  });

  test("the ceiling holds for ceremonies started before it was reached", async () => {
    const { cookie, region } = await signIn(freshEmail(), "eu");
    const { owner } = await session(cookie);
    const accounts = regional(env, "eu").accounts;
    await accounts.batch(
      Array.from({ length: 19 }, (_, index) =>
        accounts
          .prepare(
            "INSERT INTO passkeys (id, name, public_key, owner_id, credential_id, counter, device_type, backed_up, created_at) VALUES (?1, ?2, 'k', ?3, ?4, 0, 'singleDevice', 0, ?5)",
          )
          .bind(
            `pk_${owner.id}_${index}`,
            `Key ${index}`,
            owner.id,
            `${owner.id}-${index}`,
            new Date().toISOString(),
          ),
      ),
    );
    const results = [];
    for (const name of ["First", "Second"]) {
      const authenticator = new SoftwareAuthenticator(site);
      const options = await call(`/auth/${region}/passkey/generate-register-options`, { cookie });
      const credential = await authenticator.create(await options.json<RegistrationOptions>());
      results.push({ credential, challenge: cookiesOf(options), name });
    }
    const statuses = [];
    for (const { credential, challenge, name } of results) {
      const registered = await post(
        `/auth/${region}/passkey/verify-registration`,
        { response: credential, name },
        { cookie: `${cookie}; ${challenge}` },
      );
      statuses.push(registered.status);
    }
    expect(statuses).toEqual([200, 403]);
    expect(
      await countIn("eu", "SELECT count(*) AS n FROM passkeys WHERE owner_id = ?1", owner.id),
    ).toBe(20);
  });

  test("a sign-in by code on an account with passkeys is told to the Owner", async () => {
    const email = freshEmail();
    const { cookie, region } = await signIn(email, "eu");
    expect(emailsTo(email).some((message) => message.subject.startsWith("New sign-in"))).toBe(
      false,
    );
    await addPasskey(region, cookie);
    await signIn(email);
    expect(emailsTo(email).at(-1)?.subject).toBe("New sign-in to your Batzar account");
  });
});

describe("the purge of expired sign-ins", () => {
  test("deletes expired codes and sessions, and keeps live ones", async () => {
    const { cookie } = await signIn(freshEmail(), "eu");
    const pending = freshEmail();
    await post("/auth/code", { turnstile_token: human, email: pending, region: "eu" });
    const past = new Date(Date.now() - 1000).toISOString();
    await regional(env, "eu")
      .accounts.prepare("UPDATE verifications SET expires_at = ?1 WHERE identifier = ?2")
      .bind(past, `sign-in-otp-${pending}`)
      .run();

    const { accounts } = regional(env, "eu");
    await accounts.batch([
      accounts
        .prepare("INSERT INTO counters (identifier, value, expires_at) VALUES ('old-count', 3, ?1)")
        .bind(past),
      accounts
        .prepare("INSERT INTO sign_up_claims (email, expires_at) VALUES ('old@example.com', ?1)")
        .bind(past),
    ]);

    const ctx = createExecutionContext();
    worker.scheduled(
      createScheduledController({ scheduledTime: Date.now(), cron: "*/15 * * * *" }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(
      await countIn(
        "eu",
        "SELECT count(*) AS n FROM verifications WHERE identifier = ?1",
        `sign-in-otp-${pending}`,
      ),
    ).toBe(0);
    expect(
      await countIn("eu", "SELECT count(*) AS n FROM counters WHERE identifier = 'old-count'"),
    ).toBe(0);
    expect(
      await countIn(
        "eu",
        "SELECT count(*) AS n FROM sign_up_claims WHERE email = 'old@example.com'",
      ),
    ).toBe(0);
    expect((await call("/auth/session", { cookie })).status).toBe(200);
  });
});
