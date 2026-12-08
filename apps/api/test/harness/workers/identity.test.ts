import { env } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { regional } from "../../../src/regions.ts";
import type { Region } from "../../../src/regions.ts";
import { form, freshAddress, fromAgent, json, jwtBearer, oauthError } from "../../ceremony.ts";
import { clock, send } from "../index.ts";

// What the account stores keep of registrations (test/identity.test.ts tests them over HTTP).

const origin = "https://api.batzar.test";
const hour = 60 * 60 * 1000;

const Registered = z.object({
  registration_id: z.string(),
  identity_assertion: z.string(),
  claim_token: z.string(),
});

async function registered(region: Region) {
  const response = await send(`${origin}/agent/identity`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
    body: JSON.stringify({ type: "anonymous", region }),
  });
  expect(response.status).toBe(200);
  return Registered.parse(await response.json());
}

async function accessToken(assertion: string): Promise<string> {
  const response = await form("/oauth2/token", { grant_type: jwtBearer, assertion });
  expect(response.status).toBe(200);
  return z.object({ access_token: z.string() }).parse(await response.json()).access_token;
}

async function revoke(token: string): Promise<void> {
  expect((await form("/oauth2/revoke", { token })).status).toBe(200);
}

function whoami(token: string): Promise<Response> {
  return fromAgent("/v1/whoami", { headers: { authorization: `Bearer ${token}` } });
}

/**
 * Writes a registration's expiry into the past, and its creation further back, while what it
 * issued (its identity assertion and access tokens) keeps its own expiry: a state that no
 * operation of the API creates, since nothing it issues outlives its registration.
 */
async function expireRegistration(region: Region, id: string): Promise<void> {
  await regional(env, region)
    .accounts.prepare(
      "UPDATE agent_registrations SET created_at = created_at - 100000000, expires_at = ?2 WHERE id = ?1",
    )
    .bind(id, clock.now() - 1000)
    .run();
}

async function count(region: Region, sql: string, id: string): Promise<number | undefined> {
  const row = await regional(env, region).accounts.prepare(sql).bind(id).first<{ n: number }>();
  return row?.n;
}

const registrations = "SELECT count(*) AS n FROM agent_registrations WHERE id = ?1";
const revokedTokens = "SELECT count(*) AS n FROM revoked_access_tokens WHERE registration_id = ?1";

describe("POST /agent/identity", () => {
  test("an anonymous registration holds no personal data, and keeps only the hash of the claim token", async () => {
    const body = await registered("eu");
    const columns = await regional(env, "eu")
      .accounts.prepare("SELECT name FROM pragma_table_info('agent_registrations') ORDER BY cid")
      .all<{ name: string }>();
    // Once claimed, it names its Agent and the Agent's Region, nothing about the Owner. Only a
    // service_auth registration names an address, until its Claim.
    expect(columns.results.map((column) => column.name)).toEqual([
      "id",
      "type",
      "status",
      "claim_token_hash",
      "claim_token_expires_at",
      "agent_id",
      "agent_region",
      "claimed_at",
      "owner_email",
      "created_at",
      "expires_at",
    ]);

    const row = await regional(env, "eu")
      .accounts.prepare("SELECT claim_token_hash FROM agent_registrations WHERE id = ?1")
      .bind(body.registration_id)
      .first<{ claim_token_hash: string }>();
    expect(row?.claim_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.claim_token_hash).not.toContain(body.claim_token);
    // What the store keeps of the claim token starts no ceremony: only the token does.
    const byHash = await json("/agent/identity/claim", { claim_token: row?.claim_token_hash });
    expect(byHash.status).toBe(410);
    expect(await oauthError(byHash)).toBe("claim_expired");
    const stored = await regional(env, "eu")
      .accounts.prepare("SELECT owner_email FROM agent_registrations WHERE id = ?1")
      .bind(body.registration_id)
      .first<{ owner_email: string | null }>();
    expect(stored?.owner_email).toBeNull();
  });
});

describe("the expiry of a registration", () => {
  test("refuses the assertion and the access token of a registration past its stored expiry, though neither has expired itself", async () => {
    const body = await registered("eu");
    const token = await accessToken(body.identity_assertion);
    expect((await whoami(token)).status).toBe(200);

    await expireRegistration("eu", body.registration_id);
    const now = clock.now() / 1000;
    expect(decodeJwt(body.identity_assertion).exp).toBeGreaterThan(now);
    expect(decodeJwt(token).exp).toBeGreaterThan(now);

    const renewal = await form("/oauth2/token", {
      grant_type: jwtBearer,
      assertion: body.identity_assertion,
    });
    expect(renewal.status).toBe(400);
    expect(await oauthError(renewal)).toBe("invalid_grant");
    const refused = await whoami(token);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });
});

describe("the purge of expired registrations", () => {
  test("the scheduled run deletes expired registrations and their revoked tokens, and keeps live ones", async () => {
    const expired = await registered("eu");
    await clock.advance(23 * hour);
    const live = await registered("us");
    await revoke(await accessToken(expired.identity_assertion));
    expect(await count("eu", revokedTokens, expired.registration_id)).toBe(1);

    // The scheduled run comes due as the clock moves past the day of the first registration.
    await clock.advance(hour + 1000);

    expect(await count("eu", registrations, expired.registration_id)).toBe(0);
    expect(await count("eu", revokedTokens, expired.registration_id)).toBe(0);
    expect(await count("us", registrations, live.registration_id)).toBe(1);
  });

  test("the scheduled run deletes a revoked token whose registration expired, though the token has not expired itself", async () => {
    const expired = await registered("eu");
    const live = await registered("eu");
    for (const { identity_assertion: assertion } of [expired, live]) {
      await revoke(await accessToken(assertion));
    }
    const revocation = await regional(env, "eu")
      .accounts.prepare("SELECT expires_at FROM revoked_access_tokens WHERE registration_id = ?1")
      .bind(expired.registration_id)
      .first<{ expires_at: number }>();
    await expireRegistration("eu", expired.registration_id);

    // The scheduled run comes due, well before the revoked token would expire.
    await clock.advance(15 * 60 * 1000 + 1);
    expect(revocation?.expires_at).toBeGreaterThan(clock.now());

    expect(await count("eu", registrations, expired.registration_id)).toBe(0);
    expect(await count("eu", revokedTokens, expired.registration_id)).toBe(0);
    // The revoked token of a live registration, which has not expired either, is kept.
    expect(await count("eu", registrations, live.registration_id)).toBe(1);
    expect(await count("eu", revokedTokens, live.registration_id)).toBe(1);
  });
});
