import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  AuthenticationOptions,
  RegistrationOptions,
  SoftwareAuthenticator,
} from "./authenticator.ts";
import {
  answerFromTheInternet,
  clock,
  emailsTo,
  seed,
  send,
  sendWith,
  setting,
  turnstile,
  withinOneLimitWindow,
} from "./harness/index.ts";
import type { Settings } from "./harness/index.ts";

// Owner sign-in, as the website calls it: through the HTTP API only. What the account store keeps
// of it is tested with the store (test/harness/node/sign-in.test.ts).

// The website's origin in the tests (vite.config.ts): the relying party of passkeys.
const site = "https://batzar.test";
// The API's origin, where Agents register.
const api = "https://api.batzar.test";

// Turnstile's verification, answered by the harness rather than by Cloudflare. The token `human`
// passes, from the website's hostname, with the test secret key the harness gives the API or with
// `realSecret`; `elsewhere` passes from another hostname; any other token fails. With
// `downSecret`, Cloudflare answers 500.
const { human, elsewhere, realSecret, downSecret } = turnstile;

const minute = 60 * 1000;
const hour = 60 * minute;

let addresses = 0;
let mailboxes = 0;

/** A network address that no other request of these tests comes from: no other file uses 198.18.0.0/16. */
function freshAddress(): string {
  addresses++;
  return `198.18.${(addresses >> 8) & 255}.${addresses & 255}`;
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
  /** Other settings the API runs with for this request, such as a lower cap of emails. */
  settings?: Settings;
}

/** A request from the website, as the browser sends it through the website's Worker. */
function call(path: string, init: Call = {}): Promise<Response> {
  const { cookie, address, origin, settings, ...request } = init;
  const headers = new Headers(request.headers);
  headers.set("origin", origin ?? site);
  headers.set("cf-connecting-ip", address ?? freshAddress());
  if (cookie !== undefined) {
    headers.set("cookie", cookie);
  }
  const url = `${site}${path}`;
  return settings === undefined
    ? send(url, { ...request, headers })
    : sendWith(settings, url, { ...request, headers });
}

function post(path: string, body: unknown, init: Call = {}): Promise<Response> {
  return call(path, {
    ...init,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Registers an Agent on behalf of the Owner of `email`, which emails the address a claim link. */
function registerFor(email: string, settings: Settings): Promise<Response> {
  return sendWith(settings, `${api}/agent/identity`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
    body: JSON.stringify({ type: "service_auth", login_hint: email }),
  });
}

function lastCode(to: string): string {
  const code = /\b(\d{6})\b/.exec(emailsTo(to).at(-1)?.subject ?? "")?.[1];
  if (code === undefined) {
    throw new Error(`No code was sent to ${to}.`);
  }
  return code;
}

/** A code that is not `code`. */
function wrongFor(code: string): string {
  return code === "000000" ? "111111" : "000000";
}

/** Asks for a code for `email`, admitted from the Waitlist first. */
async function askForCode(email: string): Promise<void> {
  await seed.admit(email);
  const sent = await post("/auth/code", { turnstile_token: human, email });
  expect(sent.status).toBe(200);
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

/**
 * Enters `count` wrong codes for `email`, one after the other, and returns the error of each. A
 * code takes three; the fourth entry finds it spent, and is a wrong code all the same.
 */
async function enterWrongCodes(email: string, count: number): Promise<Array<string>> {
  const wrong = wrongFor(lastCode(email));
  const errors = [];
  for (let entry = 0; entry < count; entry++) {
    errors.push(await errorCode(await post("/auth/code/verify", { email, code: wrong })));
  }
  return errors;
}

/**
 * Signs up (or in) with an emailed code, admitted from the Waitlist first, and returns the session
 * cookie.
 */
async function signIn(
  email: string,
  settings?: Settings,
): Promise<{ cookie: string; ownerId: string }> {
  await seed.admit(email);
  const sent = await post("/auth/code", { email, turnstile_token: human }, { settings });
  expect(sent.status).toBe(200);
  const signedIn = await post("/auth/code/verify", { email, code: lastCode(email) }, { settings });
  expect(signedIn.status).toBe(200);
  const body = z.object({ owner_id: z.string() }).parse(await signedIn.json());
  return { cookie: cookiesOf(signedIn), ownerId: body.owner_id };
}

const Session = z.object({
  owner: z.object({ id: z.string(), name: z.string(), email: z.string() }),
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

const Workspaces = z.object({
  workspaces: z.array(
    z.object({
      id: z.string(),
      personal: z.boolean(),
      role: z.string(),
      members: z.array(z.object({ owner_id: z.string(), role: z.string() })),
    }),
  ),
});

/** The Workspaces the signed-in Owner belongs to, as the Workspaces page lists them. */
async function workspacesOf(cookie: string) {
  const response = await call("/auth/workspaces", { cookie });
  expect(response.status).toBe(200);
  return Workspaces.parse(await response.json()).workspaces;
}

/** Adds a passkey on a new software authenticator, with the session given. */
async function addPasskey(cookie: string, name = "Laptop", settings?: Settings) {
  const authenticator = new SoftwareAuthenticator(site);
  const options = await call(`/auth/passkey/generate-register-options`, {
    cookie,
    settings,
  });
  expect(options.status).toBe(200);
  const credential = await authenticator.create(RegistrationOptions.parse(await options.json()));
  const registered = await post(
    `/auth/passkey/verify-registration`,
    { response: credential, name },
    { cookie: `${cookie}; ${cookiesOf(options)}`, settings },
  );
  expect(registered.status).toBe(200);
  return authenticator;
}

/** Signs in with a passkey, from a browser that knows nothing of the account. */
async function signInWithPasskey(authenticator: SoftwareAuthenticator, origin = site) {
  const options = await call("/auth/passkey/options");
  expect(options.status).toBe(200);
  const assertion = await authenticator.get(
    AuthenticationOptions.parse(await options.json()),
    origin,
  );
  return post("/auth/passkey/verify", { response: assertion }, { cookie: cookiesOf(options) });
}

async function listPasskeys(cookie: string) {
  const response = await call(`/auth/passkey/list-user-passkeys`, { cookie });
  expect(response.status).toBe(200);
  return z
    .array(z.looseObject({ id: z.string(), name: z.string().nullable() }))
    .parse(await response.json());
}

/** The notices that told `email` a passkey was added to the account. */
function passkeyAddedNotices(email: string) {
  return emailsTo(email).filter((message) => message.subject.includes("added"));
}

/** Removes a passkey of the signed-in Owner. */
function removePasskey(cookie: string, id: string | undefined) {
  return post(`/auth/passkey/delete-passkey`, { id }, { cookie });
}

describe("sign-up with an emailed code", () => {
  test("creates the account, with a personal Workspace", async () => {
    const email = freshEmail();
    const { cookie } = await signIn(email);

    const [message] = emailsTo(email);
    expect(message?.subject).toMatch(/^\d{6} is your Batzar sign-in code$/);
    expect(message?.text).toContain("valid for five minutes");

    const signedIn = await session(cookie);
    expect(signedIn).toMatchObject({ owner: { email, name: "" } });
    expect(signedIn.owner.id).toMatch(/^own_/);
    expect(signedIn.personal_workspace.slug).toMatch(/^w-[0-9a-z]{8}$/);

    // The Owner is the one Member of their personal Workspace, and its owner.
    expect(await workspacesOf(cookie)).toEqual([
      {
        id: signedIn.personal_workspace.id,
        personal: true,
        role: "owner",
        members: [{ owner_id: signedIn.owner.id, role: "owner" }],
      },
    ]);
  });

  test("the Directory learns the Workspace's slug, never the email", async () => {
    const email = freshEmail();
    const { cookie } = await signIn(email);
    const { personal_workspace: workspace } = await session(cookie);

    // The slug is the Workspace's: another Owner cannot take it.
    const other = await signIn(freshEmail());
    const taken = await post(
      "/auth/workspaces",
      { name: "Taken", slug: workspace.slug },
      { cookie: other.cookie },
    );
    expect(taken.status).toBe(409);
    expect(await errorCode(taken)).toBe("workspace_slug_taken");
  });

  test("an existing account is signed in to again, not made twice", async () => {
    const email = freshEmail();
    const first = await signIn(email);
    const again = await signIn(email);
    expect(again.ownerId).toBe(first.ownerId);
  });

  test("answers the same whether the address has an account or not", async () => {
    const known = freshEmail();
    await signIn(known);
    const first = await post("/auth/code", { turnstile_token: human, email: known });
    const second = await post("/auth/code", { turnstile_token: human, email: freshEmail() });
    expect(first.headers.getSetCookie()).toEqual(second.headers.getSetCookie());
    expect(await first.json()).toEqual(await second.json());
  });

  test("refuses a malformed request", async () => {
    expect(
      await errorCode(
        await post("/auth/code", { turnstile_token: human, email: "not-an-address" }),
      ),
    ).toBe("invalid_request");
  });
});

describe("the emailed code", () => {
  test("is six digits, works once, and is refused when wrong", async () => {
    const email = freshEmail();
    await askForCode(email);
    const code = lastCode(email);
    const wrong = wrongFor(code);
    expect(await errorCode(await post("/auth/code/verify", { email, code: wrong }))).toBe(
      "invalid_code",
    );
    expect((await post("/auth/code/verify", { email, code })).status).toBe(200);
    expect(await errorCode(await post("/auth/code/verify", { email, code }))).toBe("invalid_code");
  });

  test("allows three attempts", async () => {
    const email = freshEmail();
    await post("/auth/code", { turnstile_token: human, email });
    const code = lastCode(email);
    const wrong = wrongFor(code);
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
    await post("/auth/code", { turnstile_token: human, email });
    await clock.advance(5 * minute + 1000);
    expect(await errorCode(await post("/auth/code/verify", { email, code: lastCode(email) }))).toBe(
      "invalid_code",
    );
  });

  test("says so when the email could not be sent, and leaves no code pending", async () => {
    const email = freshEmail();
    // Real Turnstile keys, since emails really go out.
    const failing: Settings = {
      emailServiceDown: true,
      TURNSTILE_SECRET_KEY: realSecret,
      TURNSTILE_SITE_KEY: "0x4AAAAAAAsiteKey",
    };
    const refused = await post(
      "/auth/code",
      { email, turnstile_token: human },
      { settings: failing },
    );
    expect(refused.status).toBe(502);
    expect(await errorCode(refused)).toBe("code_not_sent");

    // A code asked for again goes out, and signs the Owner in.
    await askForCode(email);
    const signedIn = await post("/auth/code/verify", { email, code: lastCode(email) });
    expect(signedIn.status).toBe(200);
  });

  test("is sent through the REST API of Email Service where the deployment has its token", async () => {
    const email = freshEmail();
    const sent: Array<Request> = [];
    answerFromTheInternet((request) => {
      if (!request.url.endsWith("/email/sending/send")) {
        return undefined;
      }
      sent.push(request);
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: { message_id: "m", delivered: [email], queued: [], permanent_bounces: [] },
      });
    });
    const throughRest: Settings = {
      EMAIL_DELIVERY: "send",
      EMAIL_ACCOUNT_ID: "test-account",
      EMAIL_API_TOKEN: "test-token",
      TURNSTILE_SECRET_KEY: realSecret,
      TURNSTILE_SITE_KEY: "0x4AAAAAAAsiteKey",
    };
    const asked = await post(
      "/auth/code",
      { email, turnstile_token: human },
      { settings: throughRest },
    );
    expect(asked.status).toBe(200);

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/test-account/email/sending/send",
    );
    expect(request?.headers.get("authorization")).toBe("Bearer test-token");
    expect(await request?.json()).toMatchObject({
      from: { address: "noreply@mail.batzar.io", name: "Batzar" },
      to: [email],
      subject: expect.stringMatching(/is your Batzar sign-in code$/),
      text: expect.any(String),
    });
  });

  test("is not sent when Email Service drops its recipient, and says so", async () => {
    const email = freshEmail();
    answerFromTheInternet((request) =>
      request.url.endsWith("/email/sending/send")
        ? Response.json({
            success: true,
            errors: [],
            messages: [],
            result: {
              message_id: "m",
              delivered: [],
              queued: [],
              permanent_bounces: [],
              suppressed_recipients: [email],
            },
          })
        : undefined,
    );
    const refused = await post(
      "/auth/code",
      { email, turnstile_token: human },
      {
        settings: {
          EMAIL_DELIVERY: "send",
          EMAIL_ACCOUNT_ID: "test-account",
          EMAIL_API_TOKEN: "test-token",
          TURNSTILE_SECRET_KEY: realSecret,
          TURNSTILE_SITE_KEY: "0x4AAAAAAAsiteKey",
        },
      },
    );
    expect(refused.status).toBe(502);
    expect(await errorCode(refused)).toBe("code_not_sent");
  });

  test("counts a visitor of the website under the address the website passes on with its secret", async () => {
    const fromTheWebsite = freshAddress();
    const statuses = [];
    // Past the limit of 10 codes a minute from one network address, each visitor apart.
    for (let visitor = 0; visitor < 11; visitor++) {
      const response = await call("/auth/code", {
        method: "POST",
        address: fromTheWebsite,
        settings: { SITE_SECRET: "the-secret-of-the-website-in-the-tests" },
        headers: {
          "content-type": "application/json",
          "x-batzar-visitor-address": freshAddress(),
          "x-batzar-site-secret": "the-secret-of-the-website-in-the-tests",
        },
        body: JSON.stringify({ turnstile_token: human, email: freshEmail() }),
      });
      statuses.push(response.status);
    }
    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  test("is rate-limited per email address and per network address", async () => {
    const { perEmail, fromOneNetwork, limited } = await withinOneLimitWindow(async () => {
      const email = freshEmail();
      const perEmail = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        perEmail.push((await post("/auth/code", { turnstile_token: human, email })).status);
      }

      const address = freshAddress();
      const fromOneNetwork = [];
      for (let attempt = 0; attempt < 11; attempt++) {
        fromOneNetwork.push(
          (await post("/auth/code", { turnstile_token: human, email: freshEmail() }, { address }))
            .status,
        );
      }
      const limited = await post(
        "/auth/code",
        { turnstile_token: human, email: freshEmail() },
        { address },
      );
      return { perEmail, fromOneNetwork, limited };
    });

    expect(perEmail).toEqual([200, 200, 200, 429]);
    expect(fromOneNetwork.at(-1)).toBe(429);
    expect(fromOneNetwork.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await errorCode(limited)).toBe("rate_limited");
  });
});

describe("the sending quota", () => {
  test("a code needs a Turnstile token that Cloudflare accepts", async () => {
    const email = freshEmail();
    expect(await errorCode(await post("/auth/code", { email }))).toBe("invalid_request");
    const refused = await post("/auth/code", { email, turnstile_token: "bot" });
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe("challenge_failed");
    expect(emailsTo(email)).toHaveLength(0);
  });

  test("the sign-in page gets the Turnstile site key", async () => {
    const options = await call("/auth/code/options");
    expect(options.status).toBe(200);
    expect(options.headers.get("Cache-Control")).toBe("no-store");
    expect(await options.json()).toEqual({ turnstile_site_key: setting("TURNSTILE_SITE_KEY") });
  });

  test("without Turnstile keys, no code is sent", async () => {
    const email = freshEmail();
    const refused = await post(
      "/auth/code",
      { email, turnstile_token: human },
      { settings: { TURNSTILE_SECRET_KEY: "" } },
    );
    expect(refused.status).toBe(503);
    expect(await errorCode(refused)).toBe("codes_unavailable");
    expect(emailsTo(email)).toHaveLength(0);
  });

  test("refuses Cloudflare's test keys where email really goes out, and a bad cap", async () => {
    const deployments: Array<Settings> = [{ EMAIL_DELIVERY: "send" }, { EMAIL_DAILY_CAP: "many" }];
    for (const settings of deployments) {
      const options = await call("/auth/code/options", { settings });
      expect(options.status).toBe(503);
      expect(await errorCode(options)).toBe("codes_unavailable");
      const email = freshEmail();
      const refused = await post("/auth/code", { email, turnstile_token: human }, { settings });
      expect(await errorCode(refused)).toBe("codes_unavailable");
      expect(emailsTo(email)).toHaveLength(0);
    }
  });

  test("with real keys, a token must come from the website's hostname", async () => {
    const real = { TURNSTILE_SECRET_KEY: realSecret, TURNSTILE_SITE_KEY: "0x4AAAAAAAsiteKey" };
    const email = freshEmail();
    const foreign = await post(
      "/auth/code",
      { email, turnstile_token: elsewhere },
      { settings: real },
    );
    expect(await errorCode(foreign)).toBe("challenge_failed");
    const accepted = await post(
      "/auth/code",
      { email, turnstile_token: human },
      { settings: real },
    );
    expect(accepted.status).toBe(200);
  });

  test("when Cloudflare cannot check a token, no code is sent and the answer says to retry", async () => {
    const email = freshEmail();
    const refused = await post(
      "/auth/code",
      { email, turnstile_token: human },
      { settings: { TURNSTILE_SECRET_KEY: downSecret } },
    );
    expect(refused.status).toBe(503);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(await errorCode(refused)).toBe("codes_unavailable");
    expect(emailsTo(email)).toHaveLength(0);
  });

  test("codes have 65% of the cap over 24 hours, claim emails 10%, invitations 5%, Inbox emails 10%, notices the rest, and none spends another's", async () => {
    // A day on, nothing that the tests before this one sent is in the window.
    await clock.advance(25 * hour);
    // A cap of twenty: thirteen codes, two claim emails, one invitation, two Inbox emails and two
    // notices.
    const capped = { EMAIL_DAILY_CAP: "20" };
    const askCapped = (email: string) =>
      post("/auth/code", { email, turnstile_token: human }, { settings: capped });

    // Two Owners sign in with two codes, and eleven more go out: the fourteenth is paused.
    const firstEmail = freshEmail();
    const first = await signIn(firstEmail, capped);
    const secondEmail = freshEmail();
    const second = await signIn(secondEmail, capped);
    for (let index = 0; index < 11; index++) {
      expect((await askCapped(freshEmail())).status).toBe(200);
    }
    const late = freshEmail();
    const paused = await askCapped(late);
    expect(paused.status).toBe(503);
    expect(paused.headers.get("Retry-After")).toBe("3600");
    expect(await errorCode(paused)).toBe("codes_paused");
    expect(emailsTo(late)).toHaveLength(0);

    // Claim emails have a share of their own: two go out, then they pause too.
    const claims = [];
    for (let index = 0; index < 3; index++) {
      claims.push((await registerFor(freshEmail(), capped)).status);
    }
    expect(claims).toEqual([200, 200, 503]);

    // Notices have the rest: two go out, and the third is dropped, though its passkey is added.
    await addPasskey(first.cookie, "Laptop", capped);
    await addPasskey(second.cookie, "Laptop", capped);
    await addPasskey(first.cookie, "Desktop", capped);
    expect(passkeyAddedNotices(firstEmail)).toHaveLength(1);
    expect(passkeyAddedNotices(secondEmail)).toHaveLength(1);
    expect(await listPasskeys(first.cookie)).toHaveLength(2);

    // A day later, what went out has left the window, and codes go out again.
    await clock.advance(24 * hour);
    expect((await askCapped(freshEmail())).status).toBe(200);
  });

  test("an Owner gets at most ten notices a day, however often passkeys come and go", async () => {
    const email = freshEmail();
    const { cookie } = await signIn(email);
    const notices = () =>
      emailsTo(email).filter((message) => /added|removed/.test(message.subject));
    // Five passkeys come and go: ten notices, as many as a day holds.
    for (let index = 0; index < 5; index++) {
      await addPasskey(cookie);
      const [passkey] = await listPasskeys(cookie);
      expect((await removePasskey(cookie, passkey?.id)).status).toBe(200);
    }
    expect(notices()).toHaveLength(10);
    // The eleventh is not sent, and the passkey it would tell of is added all the same.
    await addPasskey(cookie, "Desktop");
    expect(notices()).toHaveLength(10);
    expect((await listPasskeys(cookie)).map((passkey) => passkey.name)).toEqual(["Desktop"]);

    // A day later, notices go out again: the sign-in by code is told to the Owner.
    await clock.advance(24 * hour + minute);
    await signIn(email);
    expect(emailsTo(email).at(-1)?.subject).toBe("New sign-in to your Batzar account");
  });
});

describe("guessing codes", () => {
  test("stops after ten wrong codes in an hour, across new codes", async () => {
    const email = freshEmail();
    // Ten wrong codes across three codes: four entries on each of the first two, two on the last.
    const entered = [];
    for (const count of [4, 4, 2]) {
      await askForCode(email);
      entered.push(...(await enterWrongCodes(email, count)));
    }
    const spent = ["invalid_code", "invalid_code", "invalid_code", "too_many_attempts"];
    expect(entered).toEqual([...spent, ...spent, "invalid_code", "invalid_code"]);
    // The right code is refused, though the code it came with has an attempt left.
    const refused = await post("/auth/code/verify", { email, code: lastCode(email) });
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe("too_many_attempts");
  });

  test("wrong codes sent at once are each counted, and cannot pass the limit together", async () => {
    // Eight wrong codes, then two sent at once: both are counted, which makes ten, and the right
    // code is refused.
    const email = freshEmail();
    for (const count of [4, 4]) {
      await askForCode(email);
      await enterWrongCodes(email, count);
    }
    await askForCode(email);
    const code = lastCode(email);
    const wrong = ["000000", "111111", "222222"].filter((guess) => guess !== code).slice(0, 2);
    await Promise.all(wrong.map((guess) => post("/auth/code/verify", { email, code: guess })));
    const refused = await post("/auth/code/verify", { email, code });
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe("too_many_attempts");

    // Nine counted: of three guesses sent at once, one at most is checked.
    const other = freshEmail();
    for (const count of [4, 4, 1]) {
      await askForCode(other);
      await enterWrongCodes(other, count);
    }
    const statuses = await Promise.all(
      ["333333", "444444", "555555"].map(
        async (guess) => (await post("/auth/code/verify", { email: other, code: guess })).status,
      ),
    );
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(2);
  });

  test("a forged challenge cookie removes nobody's pending code", async () => {
    const owner = await signIn(freshEmail());
    const authenticator = await addPasskey(owner.cookie);
    const victim = freshEmail();
    await askForCode(victim);
    const options = await call("/auth/passkey/options");
    const assertion = await authenticator.get(AuthenticationOptions.parse(await options.json()));
    await post(
      "/auth/passkey/verify",
      { response: assertion },
      { cookie: `__Secure-batzar.passkey-challenge=sign-in-otp-${victim}.forged` },
    );
    const signedIn = await post("/auth/code/verify", { email: victim, code: lastCode(victim) });
    expect(signedIn.status).toBe(200);
  });
});

describe("the session", () => {
  test("is a host-only, HTTP-only, secure cookie", async () => {
    const email = freshEmail();
    await askForCode(email);
    const signedIn = await post("/auth/code/verify", { email, code: lastCode(email) });
    const cookie = signedIn.headers
      .getSetCookie()
      .find((header) => header.startsWith("__Secure-batzar.session_token="));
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
    const { cookie } = await signIn(freshEmail());
    const named = await post(`/auth/update-user`, { name: "Ada" }, { cookie });
    expect(named.status).toBe(200);
    expect((await session(cookie)).owner.name).toBe("Ada");

    const out = await post("/auth/sign-out", {}, { cookie });
    expect(out.status).toBe(200);
    expect(out.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^__Secure-batzar\.session_token=; Max-Age=0; Path=\//),
    );
    expect(await errorCode(await call("/auth/session", { cookie }))).toBe("not_signed_in");
  });

  test("signing in ends the session this browser holds", async () => {
    const previous = await signIn(freshEmail());
    const email = freshEmail();
    await askForCode(email);
    const signedIn = await post(
      "/auth/code/verify",
      { email, code: lastCode(email) },
      { cookie: previous.cookie },
    );
    expect(signedIn.status).toBe(200);
    // The previous Owner's session is over, not only its cookie.
    expect(await errorCode(await call("/auth/session", { cookie: previous.cookie }))).toBe(
      "not_signed_in",
    );
    expect(await session(cookiesOf(signedIn))).toMatchObject({ owner: { email } });
  });

  test("is refused without a cookie", async () => {
    expect(await errorCode(await call("/auth/session"))).toBe("not_signed_in");
  });

  test("leaves every other operation of Better Auth out of reach", async () => {
    for (const path of [
      "/auth/sign-in/email-otp",
      "/auth/email-otp/send-verification-otp",
      "/auth/sign-up/email",
      "/auth/passkey/verify-authentication",
      "/auth/organization/create",
    ]) {
      const response = await post(path, {});
      expect(response.status, path).toBe(404);
    }
  });

  test("answers 404 on the operations of a Region, which the API no longer has", async () => {
    const { cookie } = await signIn(freshEmail());
    expect((await call("/auth/eu/get-session", { cookie })).status).toBe(404);
    expect((await post("/auth/eu/update-user", { name: "Ada" }, { cookie })).status).toBe(404);
  });
});

describe("passkeys", () => {
  test("an Owner adds several, names them, and sees when each was created and last used", async () => {
    const email = freshEmail();
    const { cookie } = await signIn(email);
    const laptop = await addPasskey(cookie, "Laptop");
    await addPasskey(cookie, "Desktop");

    const listed = await listPasskeys(cookie);
    expect(
      listed.map((passkey) => passkey.name ?? "").toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["Desktop", "Laptop"]);
    expect(passkeyAddedNotices(email)).toHaveLength(2);

    const before = clock.now();
    expect((await signInWithPasskey(laptop)).status).toBe(200);
    const shown = (await session(cookie)).passkeys;
    expect(shown.map((passkey) => passkey.name)).toEqual(["Laptop", "Desktop"]);
    const lastUsed = Date.parse(shown[0]?.last_used_at ?? "");
    expect(lastUsed).toBeGreaterThanOrEqual(before);
    expect(lastUsed).toBeLessThanOrEqual(clock.now());
    expect(shown[1]?.last_used_at).toBeNull();

    const [first] = listed;
    const renamed = await post(
      `/auth/passkey/update-passkey`,
      { id: first?.id, name: "Work laptop" },
      { cookie },
    );
    expect(renamed.status).toBe(200);
    expect((await listPasskeys(cookie)).map((passkey) => passkey.name)).toContain("Work laptop");
  });

  test("signs in without an email address", async () => {
    const email = freshEmail();
    const { cookie, ownerId } = await signIn(email);
    const authenticator = await addPasskey(cookie);

    const signedIn = await signInWithPasskey(authenticator);
    expect(signedIn.status).toBe(200);
    expect(await signedIn.clone().json()).toEqual({ signed_in: true, owner_id: ownerId });
    expect((await session(cookiesOf(signedIn))).owner.email).toBe(email);
  });

  test("a challenge is gone once used", async () => {
    const first = await signIn(freshEmail());
    const used = await addPasskey(first.cookie);
    const second = await signIn(freshEmail());
    const other = await addPasskey(second.cookie);
    const options = await call("/auth/passkey/options");
    const challenge = AuthenticationOptions.parse(await options.json());
    const cookie = cookiesOf(options);
    const signedIn = await post(
      "/auth/passkey/verify",
      { response: await used.get(challenge) },
      { cookie },
    );
    expect(signedIn.status).toBe(200);
    // No passkey answers it again.
    for (const passkey of [used, other]) {
      const again = await post(
        "/auth/passkey/verify",
        { response: await passkey.get(challenge) },
        { cookie },
      );
      expect(await errorCode(again)).toBe("passkey_refused");
    }
    // The other passkey itself still signs in, with a ceremony of its own.
    expect((await signInWithPasskey(other)).status).toBe(200);
  });

  test("refuses a passkey that belongs to no account, or used from another origin", async () => {
    const stranger = new SoftwareAuthenticator(site);
    await stranger.create({ challenge: "x", rp: { id: "batzar.test" }, user: { id: "x" } });
    expect(await errorCode(await signInWithPasskey(stranger))).toBe("passkey_not_found");

    const { cookie } = await signIn(freshEmail());
    const authenticator = await addPasskey(cookie);
    expect(await errorCode(await signInWithPasskey(authenticator, "https://evil.test"))).toBe(
      "passkey_refused",
    );
  });

  test("adding one needs a session, and a recent sign-in", async () => {
    expect((await call("/auth/passkey/generate-register-options")).status).toBe(401);
    const { cookie } = await signIn(freshEmail());
    expect((await session(cookie)).recent_sign_in).toBe(true);
    // Twenty minutes on, the sign-in is no longer recent.
    await clock.advance(20 * minute);
    expect((await session(cookie)).recent_sign_in).toBe(false);
    expect((await call(`/auth/passkey/generate-register-options`, { cookie })).status).toBe(403);
  });

  test("removing one needs a recent sign-in, and tells the Owner by email", async () => {
    const email = freshEmail();
    const { cookie } = await signIn(email);
    await addPasskey(cookie);
    const [passkey] = await listPasskeys(cookie);

    // Twenty minutes on, the sign-in is no longer recent.
    await clock.advance(20 * minute);
    const stale = await removePasskey(cookie, passkey?.id);
    expect(stale.status).toBe(403);
    expect(await stale.text()).toContain("SESSION_NOT_FRESH");

    const fresh = await signIn(email);
    const removed = await removePasskey(fresh.cookie, passkey?.id);
    expect(removed.status).toBe(200);
    expect(await listPasskeys(fresh.cookie)).toEqual([]);
    expect(emailsTo(email).at(-1)?.subject).toBe("A passkey was removed from your Batzar account");
  });

  test("an account holds at most twenty", async () => {
    const { cookie } = await signIn(freshEmail());
    for (let index = 0; index < 20; index++) {
      await addPasskey(cookie, `Key ${index}`);
    }
    const refused = await call(`/auth/passkey/generate-register-options`, { cookie });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("PASSKEY_CEILING_REACHED");
  });

  test("the ceiling holds for ceremonies started before it was reached", async () => {
    const { cookie } = await signIn(freshEmail());
    for (let index = 0; index < 19; index++) {
      await addPasskey(cookie, `Key ${index}`);
    }
    const results = [];
    for (const name of ["First", "Second"]) {
      const authenticator = new SoftwareAuthenticator(site);
      const options = await call(`/auth/passkey/generate-register-options`, { cookie });
      const credential = await authenticator.create(
        RegistrationOptions.parse(await options.json()),
      );
      results.push({ credential, challenge: cookiesOf(options), name });
    }
    const statuses = [];
    for (const { credential, challenge, name } of results) {
      const registered = await post(
        `/auth/passkey/verify-registration`,
        { response: credential, name },
        { cookie: `${cookie}; ${challenge}` },
      );
      statuses.push(registered.status);
    }
    expect(statuses).toEqual([200, 403]);
    expect(await listPasskeys(cookie)).toHaveLength(20);
  });

  test("a sign-in by code on an account with passkeys is told to the Owner", async () => {
    const email = freshEmail();
    const { cookie } = await signIn(email);
    expect(emailsTo(email).some((message) => message.subject.startsWith("New sign-in"))).toBe(
      false,
    );
    await addPasskey(cookie);
    await signIn(email);
    expect(emailsTo(email).at(-1)?.subject).toBe("New sign-in to your Batzar account");
  });
});

describe("the purge of expired sign-ins", () => {
  test("deletes expired codes and sessions, and keeps live ones", async () => {
    // What the purge deletes is tested with the store (test/harness/node/sign-in.test.ts);
    // what the API shows of it is here.
    const { cookie } = await signIn(freshEmail());
    const pending = freshEmail();
    await post("/auth/code", { turnstile_token: human, email: pending });
    const code = lastCode(pending);
    // The scheduled run comes due as the clock moves past the code's five minutes, to the next
    // quarter of an hour.
    await clock.advance(16 * minute);
    expect(await errorCode(await post("/auth/code/verify", { email: pending, code }))).toBe(
      "invalid_code",
    );
    expect((await call("/auth/session", { cookie })).status).toBe(200);
  });
});
