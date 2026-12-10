import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  form,
  freshMailbox,
  json,
  jwtBearer,
  oauthError,
  register,
  signUp,
} from "../../ceremony.ts";
import { clock } from "../index.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// What the account store of the server keeps of registrations (test/identity.test.ts and
// test/service-auth.test.ts test them over HTTP): no personal data in an anonymous one, the claim
// token as a hash only, the address of a registration on behalf of an Owner never in the
// Directory, and nothing of a registration once it expired, its revoked tokens included.

const hour = 60 * 60 * 1000;

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 2 });
});

afterAll(async () => {
  await pool.end();
});

async function accessToken(assertion: string): Promise<string> {
  const response = await form("/oauth2/token", { grant_type: jwtBearer, assertion });
  expect(response.status).toBe(200);
  return z.object({ access_token: z.string() }).parse(await response.json()).access_token;
}

async function revoke(token: string): Promise<void> {
  expect((await form("/oauth2/revoke", { token })).status).toBe(200);
}

/**
 * Writes a registration's expiry into the past, and its creation further back, while what it
 * issued keeps its own expiry: a state that no operation of the API creates, since nothing it
 * issues outlives its registration.
 */
async function expireRegistration(id: string): Promise<void> {
  await pool.query(
    `UPDATE agent_registrations
     SET created_at = created_at - interval '2 days', expires_at = $2
     WHERE id = $1`,
    [id, new Date(clock.now() - 1000)],
  );
}

async function count(table: "agent_registrations" | "revoked_access_tokens", id: string) {
  const column = table === "agent_registrations" ? "id" : "registration_id";
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`,
    [id],
  );
  return rows[0]?.n;
}

/** Every value of the Directory's tables, as text. */
async function directoryText(): Promise<string> {
  const { rows } = await pool.query<{ value: string }>(
    `SELECT i::text AS value FROM identifiers i UNION ALL SELECT p::text FROM published_identifiers p`,
  );
  return rows.map((row) => row.value).join("\n");
}

describe("an anonymous registration on the server", () => {
  test("holds no personal data, and keeps only the hash of the claim token", async () => {
    const body = await register("eu");
    const { rows } = await pool.query<{ claim_token_hash: string; owner_email: string | null }>(
      "SELECT claim_token_hash, owner_email FROM agent_registrations WHERE id = $1",
      [body.registration_id],
    );
    const row = rows[0];
    expect(row?.owner_email).toBeNull();
    expect(row?.claim_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.claim_token_hash).not.toContain(body.claim_token);
    // What the store keeps of the claim token starts no ceremony: only the token does.
    const byHash = await json("/agent/identity/claim", { claim_token: row?.claim_token_hash });
    expect(byHash.status).toBe(410);
    expect(await oauthError(byHash)).toBe("claim_expired");
  });
});

describe("a registration on behalf of an Owner, on the server", () => {
  test("keeps the address with the registration until its Claim, never in the Directory", async () => {
    const email = freshMailbox();
    const response = await json("/agent/identity", {
      type: "service_auth",
      login_hint: email,
      region: "eu",
    });
    expect(response.status).toBe(200);
    const { registration_id: id } = z
      .object({ registration_id: z.string() })
      .parse(await response.json());
    const { rows } = await pool.query(
      "SELECT type, status, owner_email FROM agent_registrations WHERE id = $1",
      [id],
    );
    expect(rows[0]).toEqual({ type: "service_auth", status: "unclaimed", owner_email: email });
    expect(await directoryText()).not.toContain(email);

    // An address that has an account is never in the Directory either.
    const owner = freshMailbox();
    await signUp("eu", owner);
    expect(
      (await json("/agent/identity", { type: "service_auth", login_hint: owner, region: "eu" }))
        .status,
    ).toBe(200);
    expect(await directoryText()).not.toContain(owner);
  });
});

describe("the purge of expired registrations on the server", () => {
  test("deletes expired registrations and their revoked tokens, and keeps live ones", async () => {
    const expired = await register("eu");
    await clock.advance(23 * hour);
    const live = await register("eu");
    await revoke(await accessToken(expired.identity_assertion));
    expect(await count("revoked_access_tokens", expired.registration_id)).toBe(1);

    // The purge comes due as the clock moves past the day of the first registration.
    await clock.advance(hour + 1000);

    expect(await count("agent_registrations", expired.registration_id)).toBe(0);
    expect(await count("revoked_access_tokens", expired.registration_id)).toBe(0);
    expect(await count("agent_registrations", live.registration_id)).toBe(1);
  });

  test("deletes a revoked token whose registration expired, though the token has not expired itself", async () => {
    const expired = await register("eu");
    const live = await register("eu");
    for (const { identity_assertion: assertion } of [expired, live]) {
      await revoke(await accessToken(assertion));
    }
    const { rows } = await pool.query<{ expires_at: Date }>(
      "SELECT expires_at FROM revoked_access_tokens WHERE registration_id = $1",
      [expired.registration_id],
    );
    await expireRegistration(expired.registration_id);

    // The purge comes due, well before the revoked token would expire.
    await clock.advance(15 * 60 * 1000 + 1);
    expect(rows[0]?.expires_at.getTime()).toBeGreaterThan(clock.now());

    expect(await count("agent_registrations", expired.registration_id)).toBe(0);
    expect(await count("revoked_access_tokens", expired.registration_id)).toBe(0);
    // The revoked token of a live registration, which has not expired either, is kept.
    expect(await count("agent_registrations", live.registration_id)).toBe(1);
    expect(await count("revoked_access_tokens", live.registration_id)).toBe(1);
  });
});
