import { decodeJwt } from "jose";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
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
import { bothRegionsOpen, emailsTo, secondRegion, sendWith, waitsFor } from "./harness/index.ts";
import type { Settings } from "./harness/index.ts";

// Registration on behalf of an Owner (auth.md `service_auth`, issue #19): an Agent names its
// human's email address, which receives the claim link and code; only the Owner signed in with
// that address claims it. Through the HTTP API only: what the account stores keep of these
// registrations is tested with the stores (test/harness/workers/service-auth.test.ts).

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

/** A registration, through the API run with other settings, such as a lower cap of emails. */
function registerWith(settings: Settings, email: string): Promise<Response> {
  return sendWith(settings, `${api}/agent/identity`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
    body: JSON.stringify({ type: "service_auth", login_hint: email, region: "eu" }),
  });
}

describe("registration on behalf of an Owner", () => {
  test("emails the address the link and the code, and answers with the started ceremony", async () => {
    const email = freshMailbox();
    const body = await registered(email, secondRegion);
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
    const body = await registered(email, secondRegion);
    // The registration waits for its Claim, and keeps the address: the Owner who signs up with
    // it finds the Claim to make.
    expect(await oauthError(await poll(body.claim_token))).toBe("authorization_pending");
    const { cookie } = await signUp(secondRegion, email);
    expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
  });

  test("stores them in the Owner's Home Region when the address has an account, whatever Region is named", async () => {
    const email = freshMailbox();
    const { cookie } = await signUp("eu", email);
    const body = await registered(email, secondRegion);
    expect(emailsTo(email).at(-1)?.text).toContain("sign in to your account");
    // The Owner finds the Claim to make, with the address kept.
    expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
  });

  test("answers the same whether or not the address has an account", async () => {
    const known = freshMailbox();
    await signUp("eu", known);
    const answers = await Promise.all(
      [known, freshMailbox()].map(async (email) => {
        const response = await registerFor(email, secondRegion);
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
    const body = await registered(email, secondRegion);
    // The claim page sends whoever is not signed in to sign-in, which makes the account of an
    // address that has none (apps/web), then back to the page.
    expect((await claimAnswer(body.attempt)).status).toBe(401);
    const { cookie } = await signUp(secondRegion, email);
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
    expect(decodeJwt(claimed.identity_assertion).iss).toBe(`${api}/${secondRegion}`);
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
    const { cookie } = await signUp(secondRegion, email);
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

  test.skipIf(waitsFor("email"))(
    "when a new email cannot be sent, the code already in the mailbox keeps working",
    async () => {
      const email = freshMailbox();
      const body = await registered(email, "eu");
      const failed = await sendWith({ emailServiceDown: true }, `${api}/agent/identity/claim`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
        body: JSON.stringify({ claim_token: body.claim_token }),
      });
      expect(failed.status).toBe(502);
      expect(await oauthError(failed)).toBe("email_not_sent");

      const { cookie } = await signUp("eu", email);
      expect((await claimPage(cookie, body.attempt)).claim.state).toBe("pending");
      const completed = await complete(cookie, {
        attempt: body.attempt,
        code: body.claim.user_code,
      });
      expect(completed.status).toBe(200);
    },
  );

  test.runIf(bothRegionsOpen)(
    "emails to one address are rate-limited, from any network and either Region",
    async () => {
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
    },
  );

  test.skipIf(waitsFor("email"))(
    "when emails are paused or fail, the answer says so and no registration is kept",
    async () => {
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
    },
  );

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
