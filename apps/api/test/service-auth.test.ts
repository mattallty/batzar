import { env } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { createApi } from "../src/app.ts";
import { captured } from "../src/email.ts";
import { regional } from "../src/regions.ts";
import type { Region } from "../src/regions.ts";
import {
  Claimed,
  api,
  apiError,
  claimPage,
  complete,
  freshAddress,
  freshMailbox,
  fromSite,
  json,
  oauthError,
  poll,
  postFromSite,
  signUp,
  site,
} from "./ceremony.ts";

// Registration on behalf of an Owner (auth.md `service_auth`, issue #19): an Agent names its
// human's email address, which receives the claim link and code; only the Owner signed in with
// that address claims it. Through the HTTP API, inside the Workers runtime.

const Registered = z
  .object({
    registration_id: z.string().regex(/^reg_/),
    registration_type: z.literal("service_auth"),
    claim_url: z.string(),
    claim_token: z.string(),
    claim_token_expires: z.iso.datetime(),
    post_claim_scopes: z.array(z.string()),
    claim: z.object({
      user_code: z.string().regex(/^\d{6}$/),
      verification_uri: z.string(),
      expires_in: z.number(),
      interval: z.number(),
    }),
  })
  .strict();

function registerFor(email: string, region?: Region): Promise<Response> {
  const body = { type: "service_auth", login_hint: email };
  return json("/agent/identity", region === undefined ? body : { ...body, region });
}

async function registered(email: string, region?: Region) {
  const response = await registerFor(email, region);
  expect(response.status).toBe(200);
  const body = Registered.parse(await response.json());
  const link = new URL(body.claim.verification_uri);
  return { ...body, link, attempt: link.searchParams.get("attempt") ?? "" };
}

function emailsTo(to: string) {
  return captured.filter((message) => message.to === to);
}

/** Where a registration is stored, and the address it keeps. */
async function storedIn(region: Region, registrationId: string) {
  return regional(env, region)
    .accounts.prepare("SELECT type, status, owner_email FROM agent_registrations WHERE id = ?1")
    .bind(registrationId)
    .first<{ type: string; status: string; owner_email: string | null }>();
}

/** Every value of every table of the Directory, as text. */
async function directoryDump(): Promise<string> {
  const tables = await env.DIRECTORY.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'",
  ).all<{ name: string }>();
  const rows = await Promise.all(
    tables.results.map(async ({ name }) => env.DIRECTORY.prepare(`SELECT * FROM "${name}"`).all()),
  );
  return JSON.stringify(rows.map(({ results }) => results));
}

/** A registration, through the API with some of its bindings replaced. */
async function registerWith(bindings: Partial<Cloudflare.Env>, email: string): Promise<Response> {
  return createApi().fetch(
    new Request(`${api}/agent/identity`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
      body: JSON.stringify({ type: "service_auth", login_hint: email, region: "eu" }),
    }),
    { ...env, ...bindings },
  );
}

async function registrationsFor(email: string): Promise<number> {
  let count = 0;
  for (const region of ["eu", "us"] as const) {
    const row = await regional(env, region)
      .accounts.prepare("SELECT count(*) AS n FROM agent_registrations WHERE owner_email = ?1")
      .bind(email)
      .first<{ n: number }>();
    count += row?.n ?? 0;
  }
  return count;
}

describe("registration on behalf of an Owner", () => {
  test("emails the address the link and the code, and answers with the started ceremony", async () => {
    const email = freshMailbox();
    const body = await registered(email, "us");
    expect(body.claim_url).toBe(`${api}/agent/identity/claim`);
    expect(body.claim.expires_in).toBe(600);
    expect(body.claim.interval).toBe(5);
    expect(body.link.origin).toBe(site);
    expect(body.link.pathname).toBe("/claim");

    const [message, ...others] = emailsTo(email);
    expect(others).toHaveLength(0);
    expect(message?.subject).toContain(body.claim.user_code);
    expect(message?.text).toContain(body.claim.verification_uri);
    expect(message?.text).toContain(body.claim.user_code);
    // No account yet: the email says one is made on the way.
    expect(message?.text).toContain("create your account with this address");

    // The Agent waits for its Claim with the claim token, as an anonymous one does.
    expect(await oauthError(await poll(body.claim_token))).toBe("authorization_pending");
  });

  test("stores the registration and the address in the Region named when the address has no account, never in the Directory", async () => {
    const email = freshMailbox();
    const body = await registered(email, "us");
    expect(await storedIn("us", body.registration_id)).toEqual({
      type: "service_auth",
      status: "unclaimed",
      owner_email: email,
    });
    expect(await storedIn("eu", body.registration_id)).toBeNull();
    expect(await directoryDump()).not.toContain(email);
  });

  test("stores them in the Owner's Home Region when the address has an account, whatever Region is named", async () => {
    const email = freshMailbox();
    await signUp("eu", email);
    const body = await registered(email, "us");
    expect((await storedIn("eu", body.registration_id))?.owner_email).toBe(email);
    expect(await storedIn("us", body.registration_id)).toBeNull();
    expect(emailsTo(email).at(-1)?.text).toContain("sign in to your account");
    expect(await directoryDump()).not.toContain(email);
  });

  test("answers the same whether or not the address has an account", async () => {
    const known = freshMailbox();
    await signUp("eu", known);
    const answers = await Promise.all(
      [known, freshMailbox()].map(async (email) => {
        const response = await registerFor(email, "us");
        const body = z.record(z.string(), z.unknown()).parse(await response.json());
        return { status: response.status, body };
      }),
    );
    const [withAccount, withoutAccount] = answers;
    expect(withAccount?.status).toBe(withoutAccount?.status);
    expect(Object.keys(withAccount?.body ?? {}).sort()).toEqual(
      Object.keys(withoutAccount?.body ?? {}).sort(),
    );
    // Neither names a Region, nor carries an identity assertion, whose issuer would name one.
    for (const answer of answers) {
      expect(answer.body).not.toHaveProperty("region");
      expect(answer.body).not.toHaveProperty("identity_assertion");
    }
  });

  test("an address with no account signs up through the link, then claims the Agent", async () => {
    const email = freshMailbox();
    const body = await registered(email, "us");
    // The claim page sends whoever is not signed in to sign-in, which makes the account of an
    // address that has none (apps/web), then back to the page.
    expect((await claimAnswer(body.attempt)).status).toBe(401);
    const { cookie } = await signUp("us", email);
    const page = await claimPage(cookie, body.attempt);
    expect(page.claim.state).toBe("pending");
    const [workspace] = page.workspaces;
    const completed = await complete(cookie, {
      attempt: body.attempt,
      code: body.claim.user_code,
      workspaces: workspace === undefined ? [] : [{ id: workspace.id, access: "write" }],
    });
    expect(completed.status).toBe(200);

    const claimed = Claimed.parse(await (await poll(body.claim_token)).json());
    expect(decodeJwt(claimed.identity_assertion).iss).toBe(`${api}/us`);
    // The Claim erases the address: the registration no longer needs it.
    expect(await storedIn("us", body.registration_id)).toEqual({
      type: "service_auth",
      status: "claimed",
      owner_email: null,
    });
  });

  test("only the Owner signed in with the address may claim the Agent, or refuse it", async () => {
    const email = freshMailbox();
    // The address is compared without regard to case.
    const body = await registered(email.toUpperCase(), "eu");
    const { cookie: stranger } = await signUp("eu");
    const anonymous = await postFromSite("/auth/claim/refuse", {
      attempt: body.attempt,
      code: body.claim.user_code,
    });
    expect(anonymous.status).toBe(401);

    const shown = await claimAnswer(body.attempt, stranger);
    expect(shown.status).toBe(403);
    expect(await apiError(shown)).toBe("email_mismatch");
    const taken = await complete(stranger, { attempt: body.attempt, code: body.claim.user_code });
    expect(taken.status).toBe(403);
    expect(await apiError(taken)).toBe("email_mismatch");
    const refused = await postFromSite(
      "/auth/claim/refuse",
      { attempt: body.attempt, code: body.claim.user_code },
      { cookie: stranger },
    );
    expect(await apiError(refused)).toBe("email_mismatch");

    // The addressee claims it.
    const { cookie } = await signUp("us", email);
    expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
    const completed = await complete(cookie, { attempt: body.attempt, code: body.claim.user_code });
    expect(completed.status).toBe(200);
  });

  test("a new ceremony emails the address a new code, which replaces the first", async () => {
    const email = freshMailbox();
    const body = await registered(email, "eu");
    const restarted = await json("/agent/identity/claim", { claim_token: body.claim_token });
    expect(restarted.status).toBe(200);
    const started = z
      .object({
        claim_attempt_id: z.string(),
        claim_attempt: z.object({ user_code: z.string(), verification_uri: z.string() }),
      })
      .parse(await restarted.json());
    const messages = emailsTo(email);
    expect(messages).toHaveLength(2);
    expect(messages[1]?.text).toContain(started.claim_attempt.verification_uri);
    expect(messages[1]?.subject).toContain(started.claim_attempt.user_code);

    const { cookie } = await signUp("eu", email);
    const page = await claimPage(cookie, body.attempt);
    expect(page.claim.state).toBe("superseded");
  });

  test("when a new email cannot be sent, the code already in the mailbox keeps working", async () => {
    const email = freshMailbox();
    const body = await registered(email, "eu");
    const failed = await createApi().fetch(
      new Request(`${api}/agent/identity/claim`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
        body: JSON.stringify({ claim_token: body.claim_token }),
      }),
      {
        ...env,
        EMAIL_DELIVERY: "send",
        EMAIL: { send: () => Promise.reject(new Error("The sending quota is spent.")) },
      },
    );
    expect(failed.status).toBe(502);
    expect(await oauthError(failed)).toBe("email_not_sent");

    const { cookie } = await signUp("eu", email);
    expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
    const completed = await complete(cookie, { attempt: body.attempt, code: body.claim.user_code });
    expect(completed.status).toBe(200);
  });

  test("emails to one address are rate-limited, from any network and either Region", async () => {
    const email = freshMailbox();
    const statuses = [];
    for (const region of ["eu", "us", "eu", "us"] as const) {
      statuses.push((await registerFor(email, region)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    const limited = await registerFor(email, "eu");
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await oauthError(limited)).toBe("rate_limited");
    expect(emailsTo(email)).toHaveLength(3);
    // A registration whose human was not emailed is not kept.
    expect(await registrationsFor(email)).toBe(3);
  });

  test("when emails are paused or fail, the answer says so and no registration is kept", async () => {
    const paused = freshMailbox();
    const refused = await registerWith({ EMAIL_DAILY_CAP: "none" }, paused);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("3600");
    expect(await oauthError(refused)).toBe("temporarily_unavailable");
    expect(await registrationsFor(paused)).toBe(0);

    const failing = freshMailbox();
    const failed = await registerWith(
      {
        EMAIL_DELIVERY: "send",
        EMAIL: { send: () => Promise.reject(new Error("The sending quota is spent.")) },
      },
      failing,
    );
    expect(failed.status).toBe(502);
    expect(await oauthError(failed)).toBe("email_not_sent");
    expect(await registrationsFor(failing)).toBe(0);
  });

  test("refuses a registration that names no email address", async () => {
    for (const hint of [undefined, "", "not an address", 42]) {
      const response = await json("/agent/identity", { type: "service_auth", login_hint: hint });
      expect(response.status).toBe(400);
      expect(await oauthError(response)).toBe("invalid_request");
    }
  });
});

function claimAnswer(attempt: string, cookie?: string): Promise<Response> {
  return fromSite(`/auth/claim?attempt=${encodeURIComponent(attempt)}`, { cookie });
}
