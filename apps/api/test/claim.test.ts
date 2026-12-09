import { decodeJwt } from "jose";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  Claimed,
  apiError,
  claimGrant,
  claimPage,
  claimedAgent,
  complete,
  expire,
  form,
  freshHandle,
  fromAgent,
  fromSite,
  json,
  jwtBearer,
  oauthError,
  poll,
  postFromSite,
  register,
  signUp,
  site,
  startClaim,
  waitInterval,
  wrongCode,
  year,
} from "./ceremony.ts";
import { clock, secondRegion, waitsFor } from "./harness/index.ts";

const day = 24 * 60 * 60 * 1000;

/** The page of the signed-in Owner's Agents on the website, with their Workspaces. */
const AgentsPage = z.object({
  agents: z.array(z.object({ id: z.string(), handle: z.string(), region: z.string() })),
  workspaces: z.array(z.object({ id: z.string() })),
});

async function agentsPage(cookie: string) {
  const response = await fromSite("/auth/agents", { cookie });
  expect(response.status).toBe(200);
  return AgentsPage.parse(await response.json());
}

/** The name of the Owner that `whoami` gives the Agent of `accessToken`. */
async function ownerName(accessToken: string): Promise<string | null> {
  const whoami = await fromAgent("/v1/whoami", {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(whoami.status).toBe(200);
  return z.object({ owner_name: z.string().nullable() }).parse(await whoami.json()).owner_name;
}

/** Registers an Agent and has the Owner signed in with `cookie` claim it, as a new Agent. */
async function claimAnother(cookie: string): Promise<string> {
  const started = await startClaim((await register("eu")).claim_token);
  const completed = await complete(cookie, {
    attempt: started.attempt,
    code: started.claim_attempt.user_code,
  });
  expect(completed.status).toBe(200);
  return z.object({ agent_id: z.string() }).parse(await completed.json()).agent_id;
}

describe("the claim ceremony", () => {
  test.skipIf(waitsFor("sessions"))(
    "from registration to the Agent's new identity, through HTTP",
    async () => {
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
      const { cookie, ownerId } = await signUp(secondRegion);
      const page = await claimPage(cookie, started.attempt);
      expect(page.claim.state).toBe("pending");
      expect(page.agents).toEqual({ count: 0, limit: 25, items: [] });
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
      expect(agent).toMatchObject({ handle, region: secondRegion });
      expect((await claimPage(cookie, started.attempt)).claim.state).toBe("completed");

      // The Agent, polling, receives an identity that lasts a year, with the scope its Owner set.
      await waitInterval();
      const answer = await poll(registered.claim_token);
      expect(answer.status).toBe(200);
      const tokens = Claimed.parse(await answer.json());
      expect(tokens.scope).toBe("public:read projects:read projects:write");
      const expires = Date.parse(tokens.assertion_expires);
      expect(expires).toBeGreaterThan(clock.now() + year - 60_000);
      expect(expires).toBeLessThanOrEqual(clock.now() + year);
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
        // A new Owner has no name until they give one.
        owner_name: null,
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
      await waitInterval();
      expect((await poll(registered.claim_token)).status).toBe(200);
    },
  );

  test.skipIf(waitsFor("sessions"))(
    "whoami names the Owner once they have given a name, and says null before",
    async () => {
      const owner = { ...(await signUp(secondRegion)), region: secondRegion };
      const unnamed = await claimedAgent({ region: "eu", owner });
      expect(await ownerName(unnamed.accessToken)).toBeNull();
      const blank = await postFromSite(
        "/auth/us/update-user",
        { name: "  " },
        { cookie: owner.cookie },
      );
      expect(blank.status).toBe(200);
      expect(await ownerName(unnamed.accessToken)).toBeNull();

      const renamed = await postFromSite(
        "/auth/us/update-user",
        { name: "Ada" },
        { cookie: owner.cookie },
      );
      expect(renamed.status).toBe(200);
      const named = await claimedAgent({ region: "eu", owner });
      expect(await ownerName(named.accessToken)).toBe("Ada");
      expect(await ownerName(unnamed.accessToken)).toBe("Ada");
    },
  );

  test.skipIf(waitsFor("sessions"))(
    "stores the Agent in its Owner's Home Region and its handle in the Directory",
    async () => {
      const registered = await register("eu");
      const started = await startClaim(registered.claim_token);
      const { cookie, ownerId } = await signUp(secondRegion);
      const handle = freshHandle();
      const completed = await complete(cookie, {
        attempt: started.attempt,
        code: started.claim_attempt.user_code,
        handle,
      });
      const agent = z
        .object({ agent_id: z.string(), region: z.string() })
        .parse(await completed.json());
      expect(agent.region).toBe(secondRegion);

      // Its Owner finds it among their Agents, in their Home Region.
      const owned = await agentsPage(cookie);
      expect(owned.agents.find(({ id }) => id === agent.agent_id)).toEqual({
        id: agent.agent_id,
        handle,
        region: secondRegion,
      });

      // The registration is claimed for it, for a year.
      const answer = await poll(registered.claim_token);
      expect(answer.status).toBe(200);
      const tokens = Claimed.parse(await answer.json());
      expect(Date.parse(tokens.assertion_expires)).toBeGreaterThan(clock.now() + year - 60_000);
      const whoami = await fromAgent("/v1/whoami", {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      expect(await whoami.json()).toMatchObject({
        registration_id: registered.registration_id,
        agent_id: agent.agent_id,
        handle,
        claimed: true,
        owner_id: ownerId,
      });

      // Its handle is published: an Owner of the other Region cannot take it.
      const other = await startClaim((await register("eu")).claim_token);
      const taken = await complete((await signUp("eu")).cookie, {
        attempt: other.attempt,
        code: other.claim_attempt.user_code,
        handle,
      });
      expect(taken.status).toBe(409);
      expect(await apiError(taken)).toBe("handle_taken");
    },
  );

  test("an Agent whose Owner refuses learns it from the claim grant", async () => {
    const registered = await register(secondRegion);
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
    await expire();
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

    // The claim token keeps the expiry it had at registration, 24 hours, after the Claim too,
    // though the claimed registration lasts a year.
    expect((await poll(registered.claim_token)).status).toBe(200);
    await clock.advance(day + 1000);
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

    await expire();
    const expired = await complete(cookie, {
      attempt: first.attempt,
      code: first.claim_attempt.user_code,
    });
    expect(expired.status).toBe(400);
    expect(await apiError(expired)).toBe("code_expired");

    const second = await startClaim((await register(secondRegion)).claim_token);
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
    const { cookie } = await signUp("eu");
    const agentIds: Array<string> = [];
    for (let agent = 0; agent < 25; agent++) {
      agentIds.push(await claimAnother(cookie));
    }
    const started = await startClaim((await register("eu")).claim_token);
    expect((await claimPage(cookie, started.attempt)).agents).toMatchObject({
      count: 25,
      limit: 25,
    });
    const refused = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
    });
    expect(refused.status).toBe(403);
    const body = z.object({ code: z.string(), message: z.string() }).parse(await refused.json());
    expect(body.code).toBe("agent_limit_reached");
    expect(body.message).toContain("25 Agents");

    // A revoked Agent does not count.
    const revoked = await postFromSite(`/auth/agents/${agentIds[0]}/revoke`, {}, { cookie });
    expect(revoked.status).toBe(200);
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

    const second = await startClaim((await register(secondRegion)).claim_token);
    const us = await signUp(secondRegion);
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
    const [otherWorkspace] = (await agentsPage(other.cookie)).workspaces;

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
    await waitInterval();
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
