import { decodeJwt } from "jose";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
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
import { emailsTo, sendWith } from "./harness/index.ts";
import type { Settings } from "./harness/index.ts";

// Registration on behalf of an Owner (auth.md `service_auth`, issue #19): an Agent names its
// human's email address, which receives the claim link and code; only the Owner signed in with
// that address claims it. Through the HTTP API only: what the account store keeps of these
// registrations is tested with the store (test/harness/node/identity.test.ts).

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

function registerFor(email: string): Promise<Response> {
  return json("/agent/identity", { type: "service_auth", login_hint: email });
}

async function registered(email: string) {
  const response = await registerFor(email);
  expect(response.status).toBe(200);
  const body = Registered.parse(await response.json());
  const link = new URL(body.claim.verification_uri);
  return { ...body, link, attempt: link.searchParams.get("attempt") ?? "" };
}

/** A registration, through the API run with other settings, such as a lower cap of emails. */
function registerWith(settings: Settings, email: string): Promise<Response> {
  return sendWith(settings, `${api}/agent/identity`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
    body: JSON.stringify({ type: "service_auth", login_hint: email }),
  });
}

describe("registration on behalf of an Owner", () => {
  test("emails the address the link and the code, and answers with the started ceremony", async () => {
    const email = freshMailbox();
    const body = await registered(email);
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

  test("keeps the registration and the address when the address has no account", async () => {
    const email = freshMailbox();
    const body = await registered(email);
    // The registration waits for its Claim, and keeps the address: the Owner who signs up with
    // it finds the Claim to make.
    expect(await oauthError(await poll(body.claim_token))).toBe("authorization_pending");
    const { cookie } = await signUp(email);
    expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
  });

  test("keeps them for the Owner when the address has an account", async () => {
    const email = freshMailbox();
    const { cookie } = await signUp(email);
    const body = await registered(email);
    expect(emailsTo(email).at(-1)?.text).toContain("sign in to your account");
    // The Owner finds the Claim to make, with the address kept.
    expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
  });

  test("answers the same whether or not the address has an account", async () => {
    const known = freshMailbox();
    await signUp(known);
    const answers = await Promise.all(
      [known, freshMailbox()].map(async (email) => {
        const response = await registerFor(email);
        const body = z.record(z.string(), z.unknown()).parse(await response.json());
        return { status: response.status, body };
      }),
    );
    const [withAccount, withoutAccount] = answers;
    expect(withAccount?.status).toBe(withoutAccount?.status);
    expect(Object.keys(withAccount?.body ?? {}).sort()).toEqual(
      Object.keys(withoutAccount?.body ?? {}).sort(),
    );
    // Neither carries an identity assertion.
    for (const answer of answers) {
      expect(answer.body).not.toHaveProperty("identity_assertion");
    }
  });

  test("an address with no account signs up through the link, then claims the Agent", async () => {
    const email = freshMailbox();
    const body = await registered(email);
    // The claim page sends whoever is not signed in to sign-in, which makes the account of an
    // address that has none (apps/web), then back to the page.
    expect((await claimAnswer(body.attempt)).status).toBe(401);
    const { cookie } = await signUp(email);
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
    expect(decodeJwt(claimed.identity_assertion).iss).toBe(api);
  });

  test("only the Owner signed in with the address may claim the Agent, or refuse it", async () => {
    const email = freshMailbox();
    // The address is compared without regard to case.
    const body = await registered(email.toUpperCase());
    const { cookie: stranger } = await signUp();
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
    const { cookie } = await signUp(email);
    expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
    const completed = await complete(cookie, { attempt: body.attempt, code: body.claim.user_code });
    expect(completed.status).toBe(200);
  });

  test("a new ceremony emails the address a new code, which replaces the first", async () => {
    const email = freshMailbox();
    const body = await registered(email);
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

    const { cookie } = await signUp(email);
    const page = await claimPage(cookie, body.attempt);
    expect(page.claim.state).toBe("superseded");
  });

  test("when a new email cannot be sent, the code already in the mailbox keeps working", async () => {
    const email = freshMailbox();
    const body = await registered(email);
    const failed = await sendWith({ emailServiceDown: true }, `${api}/agent/identity/claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
      body: JSON.stringify({ claim_token: body.claim_token }),
    });
    expect(failed.status).toBe(502);
    expect(await oauthError(failed)).toBe("email_not_sent");

    const { cookie } = await signUp(email);
    expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
    const completed = await complete(cookie, {
      attempt: body.attempt,
      code: body.claim.user_code,
    });
    expect(completed.status).toBe(200);
  });

  test("emails to one address are rate-limited, from any network", async () => {
    const email = freshMailbox();
    const statuses = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      statuses.push((await registerFor(email)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    const limited = await registerFor(email);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await oauthError(limited)).toBe("rate_limited");
    expect(emailsTo(email)).toHaveLength(3);
  });

  test("when emails are paused or fail, the answer says so and no registration is kept", async () => {
    const paused = freshMailbox();
    const refused = await registerWith({ EMAIL_DAILY_CAP: "none" }, paused);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("3600");
    expect(await oauthError(refused)).toBe("temporarily_unavailable");
    expect(emailsTo(paused)).toHaveLength(0);

    const failing = freshMailbox();
    const failed = await registerWith({ emailServiceDown: true }, failing);
    expect(failed.status).toBe(502);
    expect(await oauthError(failed)).toBe("email_not_sent");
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
