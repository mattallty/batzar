import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { describe, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { captured } from "../src/email.ts";
import { regional } from "../src/regions.ts";
import type { Region } from "../src/regions.ts";

// The claim ceremony, as an Agent and its human go through it: the Agent registers and starts the
// ceremony on the API's origin; the human signs in on the website, whose `/auth/*` reaches the
// same Worker, and claims it there; the Agent, polling, learns how it ended.

const api = "https://api.batzar.test";
const site = "https://batzar.test";
const claimGrant = "urn:workos:agent-auth:grant-type:claim";
const jwtBearer = "urn:ietf:params:oauth:grant-type:jwt-bearer";

// Turnstile's verification, answered here rather than by Cloudflare: the token `human` passes.
const human = "XXXX.DUMMY.TOKEN.XXXX";
const siteverify = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const realFetch = globalThis.fetch;
vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
  const request = new Request(input, init);
  if (request.url !== siteverify) {
    return realFetch(request);
  }
  const check = z.object({ response: z.string() }).parse(await request.json());
  return Response.json({
    success: check.response === human,
    hostname: "batzar.test",
    action: "sign-in-code",
  });
});

let addresses = 0;
let mailboxes = 0;

/** A network address that no other request of these tests comes from. */
function freshAddress(): string {
  addresses++;
  return `192.168.${(addresses >> 8) & 255}.${addresses & 255}`;
}

interface Call extends RequestInit {
  cookie?: string;
  origin?: string | null;
}

/** A request from the website, as the browser sends it through the website's Worker. */
function fromSite(path: string, init: Call = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.origin !== null) {
    headers.set("origin", init.origin ?? site);
  }
  headers.set("cf-connecting-ip", freshAddress());
  if (init.cookie !== undefined) {
    headers.set("cookie", init.cookie);
  }
  return exports.default.fetch(`${site}${path}`, { ...init, headers });
}

function postFromSite(path: string, body: unknown, init: Call = {}): Promise<Response> {
  return fromSite(path, {
    ...init,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A request from an Agent to the API. */
function fromAgent(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", freshAddress());
  return exports.default.fetch(`${api}${path}`, { ...init, headers });
}

function form(path: string, fields: Record<string, string>): Promise<Response> {
  return fromAgent(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

function json(path: string, body: unknown): Promise<Response> {
  return fromAgent(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Signs an Owner up with an emailed code, and returns the session cookie and the Owner. */
async function signUp(region: Region): Promise<{ cookie: string; ownerId: string }> {
  mailboxes++;
  const email = `claimer${mailboxes}@example.com`;
  const sent = await postFromSite("/auth/code", { email, region, turnstile_token: human });
  expect(sent.status).toBe(200);
  const code = /\b(\d{6})\b/.exec(captured.findLast((m) => m.to === email)?.subject ?? "")?.[1];
  const signedIn = await postFromSite("/auth/code/verify", { email, code });
  expect(signedIn.status).toBe(200);
  const { owner_id: ownerId } = z.object({ owner_id: z.string() }).parse(await signedIn.json());
  const cookie = signedIn.headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .filter((pair) => !/=$/.test(pair ?? ""))
    .join("; ");
  return { cookie, ownerId };
}

const Registered = z.object({
  registration_id: z.string(),
  identity_assertion: z.string(),
  claim_token: z.string(),
  claim_token_expires: z.iso.datetime(),
});

async function register(region: Region = "eu") {
  const response = await json("/agent/identity", { type: "anonymous", region });
  expect(response.status).toBe(200);
  return Registered.parse(await response.json());
}

const ClaimStarted = z.object({
  registration_id: z.string(),
  claim_attempt_id: z.string().regex(/^cla_[0-9A-HJKMNP-TV-Z]{26}$/),
  status: z.literal("initiated"),
  expires_at: z.iso.datetime(),
  claim_attempt: z.object({
    user_code: z.string().regex(/^\d{6}$/),
    verification_uri: z.string(),
    expires_in: z.number(),
    interval: z.number(),
  }),
});

async function startClaim(claimToken: string) {
  const response = await json("/agent/identity/claim", { claim_token: claimToken });
  expect(response.status).toBe(200);
  const started = ClaimStarted.parse(await response.json());
  const link = new URL(started.claim_attempt.verification_uri);
  return { ...started, link, attempt: link.searchParams.get("attempt") ?? "" };
}

function poll(claimToken: string): Promise<Response> {
  return form("/oauth2/token", { grant_type: claimGrant, claim_token: claimToken });
}

async function oauthError(response: Response): Promise<string> {
  return z.object({ error: z.string() }).parse(await response.json()).error;
}

async function apiError(response: Response): Promise<string> {
  return z.object({ code: z.string() }).parse(await response.json()).code;
}

/** Lets the next poll through, as if the interval had passed since the last one. */
async function waitInterval(region: Region, attemptId: string): Promise<void> {
  await regional(env, region)
    .accounts.prepare(
      "UPDATE claim_attempts SET last_polled_at = last_polled_at - 10000 WHERE id = ?1",
    )
    .bind(attemptId)
    .run();
}

/** Makes a ceremony's code look as if it had been issued eleven minutes ago. */
async function expire(region: Region, attemptId: string): Promise<void> {
  const past = Date.now() - 11 * 60 * 1000;
  await regional(env, region)
    .accounts.prepare("UPDATE claim_attempts SET created_at = ?2, expires_at = ?3 WHERE id = ?1")
    .bind(attemptId, past, past + 10 * 60 * 1000)
    .run();
}

const ClaimPage = z.object({
  claim: z.object({ state: z.string(), expires_at: z.iso.datetime() }),
  workspaces: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  projects: z.array(z.unknown()),
  agents: z.object({ count: z.number(), limit: z.number() }),
});

async function claimPage(cookie: string, attempt: string) {
  const response = await fromSite(`/auth/claim?attempt=${encodeURIComponent(attempt)}`, { cookie });
  expect(response.status).toBe(200);
  return ClaimPage.parse(await response.json());
}

let handles = 0;

function freshHandle(): string {
  handles++;
  return `agent-${handles}-${Date.now().toString(36)}`;
}

interface Completion {
  attempt: string;
  code: string;
  handle?: string;
  workspaces?: Array<{ id: string; access: "read" | "write" }>;
  projects?: Array<{ id: string; access: "read" | "write" }>;
  public_write?: boolean;
}

function complete(cookie: string, completion: Completion, init: Call = {}): Promise<Response> {
  return postFromSite(
    "/auth/claim",
    {
      handle: freshHandle(),
      workspaces: [],
      projects: [],
      public_write: false,
      ...completion,
    },
    { cookie, ...init },
  );
}

/** A code that is not the ceremony's. */
function wrongCode(code: string): string {
  return code === "000000" ? "000001" : "000000";
}

const Claimed = z.object({
  access_token: z.string(),
  token_type: z.literal("Bearer"),
  expires_in: z.number(),
  scope: z.string(),
  identity_assertion: z.string(),
  assertion_expires: z.iso.datetime(),
});

const year = 365 * 24 * 60 * 60 * 1000;

describe("the claim ceremony", () => {
  test("from registration to the Agent's new identity, through HTTP", async () => {
    // The Agent registers in the EU and starts the ceremony.
    const registered = await register("eu");
    const preClaimToken = z.object({ access_token: z.string() }).parse(
      await (
        await form("/oauth2/token", {
          grant_type: jwtBearer,
          assertion: registered.identity_assertion,
        })
      ).json(),
    ).access_token;
    const started = await startClaim(registered.claim_token);
    expect(started.registration_id).toBe(registered.registration_id);
    expect(started.link.origin).toBe(site);
    expect(started.link.pathname).toBe("/claim");
    expect(started.claim_attempt.expires_in).toBe(600);
    expect(started.claim_attempt.interval).toBe(5);
    expect(await oauthError(await poll(registered.claim_token))).toBe("authorization_pending");

    // Its human, whose Home Region is the US, signs in and claims it on the claim page.
    const { cookie, ownerId } = await signUp("us");
    const page = await claimPage(cookie, started.attempt);
    expect(page.claim.state).toBe("pending");
    expect(page.agents).toEqual({ count: 0, limit: 25 });
    expect(page.projects).toEqual([]);
    const [workspace] = page.workspaces;
    if (workspace === undefined) {
      throw new Error("The Owner has no personal Workspace.");
    }
    const handle = freshHandle();
    const completed = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      handle,
      workspaces: [{ id: workspace.id, access: "write" }],
      public_write: false,
    });
    expect(completed.status).toBe(200);
    const agent = z
      .object({
        claimed: z.literal(true),
        agent_id: z.string(),
        handle: z.string(),
        region: z.string(),
      })
      .parse(await completed.json());
    expect(agent).toMatchObject({ handle, region: "us" });
    expect((await claimPage(cookie, started.attempt)).claim.state).toBe("completed");

    // The Agent, polling, receives an identity that lasts a year, with the scope its Owner set.
    await waitInterval("eu", started.claim_attempt_id);
    const answer = await poll(registered.claim_token);
    expect(answer.status).toBe(200);
    const tokens = Claimed.parse(await answer.json());
    expect(tokens.scope).toBe("public:read projects:read projects:write");
    const expires = Date.parse(tokens.assertion_expires);
    expect(expires).toBeGreaterThan(Date.now() + year - 60_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + year);
    expect(decodeJwt(tokens.identity_assertion)).toMatchObject({
      sub: registered.registration_id,
      exp: Math.floor(expires / 1000),
    });

    // whoami shows the Owner and the scope.
    const whoami = await fromAgent("/v1/whoami", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(whoami.status).toBe(200);
    expect(await whoami.json()).toMatchObject({
      registration_id: registered.registration_id,
      agent_id: agent.agent_id,
      handle,
      claimed: true,
      owner_id: ownerId,
      owner_name: "",
      region: "eu",
      scope: ["public:read", "projects:read", "projects:write"],
      grants: {
        workspaces: [
          { id: workspace.id, slug: workspace.slug, name: workspace.name, access: "write" },
        ],
        projects: [],
        public_write: false,
      },
      identity_expires_at: tokens.assertion_expires,
    });

    // The new assertion renews access tokens; the pre-claim ones no longer work.
    const renewed = await form("/oauth2/token", {
      grant_type: jwtBearer,
      assertion: tokens.identity_assertion,
    });
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toMatchObject({
      scope: "public:read projects:read projects:write",
    });
    const stale = await fromAgent("/v1/whoami", {
      headers: { authorization: `Bearer ${preClaimToken}` },
    });
    expect(stale.status).toBe(401);
    expect(
      await oauthError(
        await form("/oauth2/token", {
          grant_type: jwtBearer,
          assertion: registered.identity_assertion,
        }),
      ),
    ).toBe("invalid_grant");

    // An answer lost on the way can be asked again while the claim token lasts.
    await waitInterval("eu", started.claim_attempt_id);
    expect((await poll(registered.claim_token)).status).toBe(200);
  });

  test("stores the Agent in its Owner's Home Region and its handle in the Directory", async () => {
    const registered = await register("eu");
    const started = await startClaim(registered.claim_token);
    const { cookie, ownerId } = await signUp("us");
    const handle = freshHandle();
    const completed = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      handle,
    });
    const { agent_id: agentId } = z.object({ agent_id: z.string() }).parse(await completed.json());

    const stored = (region: Region) =>
      regional(env, region)
        .accounts.prepare("SELECT owner_id, handle FROM agents WHERE id = ?1")
        .bind(agentId)
        .first();
    expect(await stored("us")).toEqual({ owner_id: ownerId, handle });
    expect(await stored("eu")).toBeNull();

    const registration = await regional(env, "eu")
      .accounts.prepare(
        "SELECT status, agent_id, agent_region, expires_at FROM agent_registrations WHERE id = ?1",
      )
      .bind(registered.registration_id)
      .first<{ status: string; agent_id: string; agent_region: string; expires_at: number }>();
    expect(registration).toMatchObject({
      status: "claimed",
      agent_id: agentId,
      agent_region: "us",
    });
    expect(registration?.expires_at).toBeGreaterThan(Date.now() + year - 60_000);

    const published = await env.DIRECTORY.prepare(
      "SELECT identifiers.region AS region FROM published_identifiers JOIN identifiers USING (id) WHERE kind = 'agent_handle' AND value = ?1",
    )
      .bind(handle)
      .first();
    expect(published).toEqual({ region: "us" });
  });

  test("an Agent whose Owner refuses learns it from the claim grant", async () => {
    const registered = await register("us");
    const started = await startClaim(registered.claim_token);
    const { cookie } = await signUp("eu");
    const refused = await postFromSite(
      "/auth/claim/refuse",
      { attempt: started.attempt, code: started.claim_attempt.user_code },
      { cookie },
    );
    expect(refused.status).toBe(200);
    expect(await poll(registered.claim_token).then(oauthError)).toBe("access_denied");
    expect((await claimPage(cookie, started.attempt)).claim.state).toBe("refused");
  });

  test("an Agent whose code expires learns it from the claim grant, and can start again", async () => {
    const registered = await register("eu");
    const started = await startClaim(registered.claim_token);
    await expire("eu", started.claim_attempt_id);
    expect(await poll(registered.claim_token).then(oauthError)).toBe("expired_token");

    const again = await startClaim(registered.claim_token);
    expect(again.claim_attempt_id).not.toBe(started.claim_attempt_id);
    expect(await poll(registered.claim_token).then(oauthError)).toBe("authorization_pending");
  });

  test("an Agent that polls faster than the interval is told to slow down", async () => {
    const registered = await register("eu");
    await startClaim(registered.claim_token);
    expect(await poll(registered.claim_token).then(oauthError)).toBe("authorization_pending");
    expect(await poll(registered.claim_token).then(oauthError)).toBe("slow_down");
  });

  test("a claim token that is unknown, expired or already claimed starts no ceremony", async () => {
    const unknown = await json("/agent/identity/claim", { claim_token: "clm_unknown" });
    expect(unknown.status).toBe(410);
    expect(await oauthError(unknown)).toBe("claim_expired");
    expect(await poll("clm_unknown").then(oauthError)).toBe("expired_token");

    const registered = await register("eu");
    const started = await startClaim(registered.claim_token);
    const { cookie } = await signUp("eu");
    await complete(cookie, { attempt: started.attempt, code: started.claim_attempt.user_code });
    const again = await json("/agent/identity/claim", { claim_token: registered.claim_token });
    expect(again.status).toBe(400);
    expect(await oauthError(again)).toBe("already_claimed");

    // The claim token keeps the expiry it had at registration, 24 hours, after the Claim too.
    await regional(env, "eu")
      .accounts.prepare("UPDATE agent_registrations SET claim_token_expires_at = ?2 WHERE id = ?1")
      .bind(registered.registration_id, Date.now() - 1)
      .run();
    expect(await poll(registered.claim_token).then(oauthError)).toBe("expired_token");
  });

  test("refuses a start without a claim token, and the grant without one", async () => {
    const bad = await json("/agent/identity/claim", { email: "someone@example.com" });
    expect(bad.status).toBe(400);
    expect(await oauthError(bad)).toBe("invalid_request");
    expect(await form("/oauth2/token", { grant_type: claimGrant }).then(oauthError)).toBe(
      "invalid_request",
    );
  });
});

describe("the claim page", () => {
  test("refuses a wrong code, an expired code and a used code, each with its own error", async () => {
    const { cookie } = await signUp("eu");

    const first = await startClaim((await register("eu")).claim_token);
    const wrong = await complete(cookie, {
      attempt: first.attempt,
      code: wrongCode(first.claim_attempt.user_code),
    });
    expect(wrong.status).toBe(400);
    expect(await apiError(wrong)).toBe("invalid_code");

    await expire("eu", first.claim_attempt_id);
    const expired = await complete(cookie, {
      attempt: first.attempt,
      code: first.claim_attempt.user_code,
    });
    expect(expired.status).toBe(400);
    expect(await apiError(expired)).toBe("code_expired");

    const second = await startClaim((await register("us")).claim_token);
    expect(
      (await complete(cookie, { attempt: second.attempt, code: second.claim_attempt.user_code }))
        .status,
    ).toBe(200);
    const used = await complete(cookie, {
      attempt: second.attempt,
      code: second.claim_attempt.user_code,
    });
    expect(used.status).toBe(400);
    expect(await apiError(used)).toBe("code_used");
  });

  test("a new ceremony replaces the code of the one before", async () => {
    const registered = await register("eu");
    const first = await startClaim(registered.claim_token);
    await startClaim(registered.claim_token);
    const { cookie } = await signUp("eu");
    expect((await claimPage(cookie, first.attempt)).claim.state).toBe("superseded");
    const old = await complete(cookie, {
      attempt: first.attempt,
      code: first.claim_attempt.user_code,
    });
    expect(await apiError(old)).toBe("code_used");
  });

  test("a ceremony stops accepting codes after five wrong ones, and its Agent learns it", async () => {
    const { cookie } = await signUp("eu");
    const registered = await register("eu");
    const started = await startClaim(registered.claim_token);
    const wrong = wrongCode(started.claim_attempt.user_code);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await complete(cookie, { attempt: started.attempt, code: wrong });
      expect(await apiError(response)).toBe("invalid_code");
    }
    const right = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
    });
    expect(right.status).toBe(429);
    expect(await apiError(right)).toBe("too_many_attempts");
    expect(await poll(registered.claim_token).then(oauthError)).toBe("expired_token");
  });

  test("wrong codes sent at once cannot pass the ceremony's limit together", async () => {
    const owners = await Promise.all([signUp("eu"), signUp("eu")]);
    const started = await startClaim((await register("eu")).claim_token);
    const wrong = wrongCode(started.claim_attempt.user_code);
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        complete(owners[index % 2]?.cookie ?? "", { attempt: started.attempt, code: wrong }),
      ),
    );
    const codes = await Promise.all(answers.map(apiError));
    expect(codes.filter((code) => code === "invalid_code")).toHaveLength(5);
    expect(codes.filter((code) => code === "too_many_attempts")).toHaveLength(3);
  });

  test("an Owner may type ten wrong codes an hour, across ceremonies", async () => {
    const { cookie } = await signUp("eu");
    for (let ceremony = 0; ceremony < 2; ceremony++) {
      const started = await startClaim((await register("eu")).claim_token);
      for (let attempt = 0; attempt < 5; attempt++) {
        const response = await complete(cookie, {
          attempt: started.attempt,
          code: wrongCode(started.claim_attempt.user_code),
        });
        expect(await apiError(response)).toBe("invalid_code");
      }
    }
    const fresh = await startClaim((await register("eu")).claim_token);
    const refused = await complete(cookie, {
      attempt: fresh.attempt,
      code: fresh.claim_attempt.user_code,
    });
    expect(refused.status).toBe(429);
    expect(await apiError(refused)).toBe("too_many_attempts");
  });

  test("an Owner with 25 Agents is refused another, and told why", async () => {
    const { cookie, ownerId } = await signUp("eu");
    const accounts = regional(env, "eu").accounts;
    await accounts.batch(
      Array.from({ length: 25 }, (_, index) =>
        accounts
          .prepare(
            "INSERT INTO agents (id, owner_id, handle, scope, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
          )
          .bind(
            `agt_${ownerId}_${index}`,
            ownerId,
            `h-${ownerId.slice(4).toLowerCase()}-${index}`,
            JSON.stringify({ workspaces: [], projects: [], public_write: false }),
            Date.now(),
          ),
      ),
    );
    const started = await startClaim((await register("eu")).claim_token);
    expect((await claimPage(cookie, started.attempt)).agents).toEqual({ count: 25, limit: 25 });
    const refused = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
    });
    expect(refused.status).toBe(403);
    const body = z.object({ code: z.string(), message: z.string() }).parse(await refused.json());
    expect(body.code).toBe("agent_limit_reached");
    expect(body.message).toContain("25 Agents");

    // A revoked Agent does not count.
    await accounts
      .prepare("UPDATE agents SET revoked_at = ?2 WHERE owner_id = ?1 AND handle LIKE '%-0'")
      .bind(ownerId, Date.now())
      .run();
    const accepted = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
    });
    expect(accepted.status).toBe(200);
  });

  test("a handle is unique across both Regions, and has the shape of a published identifier", async () => {
    const handle = freshHandle();
    const first = await startClaim((await register("eu")).claim_token);
    const eu = await signUp("eu");
    expect(
      (
        await complete(eu.cookie, {
          attempt: first.attempt,
          code: first.claim_attempt.user_code,
          handle,
        })
      ).status,
    ).toBe(200);

    const second = await startClaim((await register("us")).claim_token);
    const us = await signUp("us");
    const taken = await complete(us.cookie, {
      attempt: second.attempt,
      code: second.claim_attempt.user_code,
      handle,
    });
    expect(taken.status).toBe(409);
    expect(await apiError(taken)).toBe("handle_taken");

    const malformed = await complete(us.cookie, {
      attempt: second.attempt,
      code: second.claim_attempt.user_code,
      handle: "Not a handle!",
    });
    expect(malformed.status).toBe(400);
    expect(await apiError(malformed)).toBe("invalid_handle");

    // Neither refusal used the code.
    expect(
      (await complete(us.cookie, { attempt: second.attempt, code: second.claim_attempt.user_code }))
        .status,
    ).toBe(200);
  });

  test("the scope names only Workspaces and Projects the Owner can reach", async () => {
    const other = await signUp("eu");
    const otherWorkspace = await regional(env, "eu")
      .accounts.prepare("SELECT id FROM workspaces WHERE personal_owner_id = ?1")
      .bind(other.ownerId)
      .first<{ id: string }>();

    const { cookie } = await signUp("eu");
    const started = await startClaim((await register("eu")).claim_token);
    const foreignWorkspace = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      workspaces: [{ id: otherWorkspace?.id ?? "", access: "read" }],
    });
    expect(foreignWorkspace.status).toBe(400);
    expect(await apiError(foreignWorkspace)).toBe("invalid_scope");
    const project = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      projects: [{ id: "prj_00000000000000000000000000", access: "read" }],
    });
    expect(await apiError(project)).toBe("invalid_scope");
  });

  test("public writing is granted only when the Owner says so", async () => {
    const registered = await register("eu");
    const started = await startClaim(registered.claim_token);
    const { cookie } = await signUp("eu");
    await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      public_write: true,
    });
    await waitInterval("eu", started.claim_attempt_id);
    const tokens = Claimed.parse(await (await poll(registered.claim_token)).json());
    expect(tokens.scope).toBe("public:read public:write");
  });

  test("needs a signed-in Owner, and a change needs the website's origin", async () => {
    const started = await startClaim((await register("eu")).claim_token);
    const anonymous = await fromSite(`/auth/claim?attempt=${started.attempt}`);
    expect(anonymous.status).toBe(401);
    expect(await apiError(anonymous)).toBe("not_signed_in");
    expect(
      await apiError(
        await complete("", { attempt: started.attempt, code: started.claim_attempt.user_code }),
      ),
    ).toBe("not_signed_in");

    const { cookie } = await signUp("eu");
    const elsewhere = await complete(
      cookie,
      { attempt: started.attempt, code: started.claim_attempt.user_code },
      { origin: "https://elsewhere.test" },
    );
    expect(elsewhere.status).toBe(403);
    expect(await apiError(elsewhere)).toBe("forbidden_origin");

    const unknown = await fromSite("/auth/claim?attempt=clk_unknown", { cookie });
    expect(unknown.status).toBe(404);
    expect(await apiError(unknown)).toBe("claim_not_found");
  });
});
