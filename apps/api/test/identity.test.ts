import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  SignJWT,
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  generateKeyPair,
  importJWK,
  jwtVerify,
} from "jose";
import type { CryptoKey } from "jose";
import type { JSONWebKeySet } from "jose";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { createApi } from "../src/app.ts";
import worker from "../src/index.ts";
import { rateLimitKey } from "../src/identity/rate-limit.ts";
import { regional } from "../src/regions.ts";
import type { Region } from "../src/regions.ts";
import { sessionFor } from "./session.ts";

const origin = "https://api.batzar.test";
const jwtBearer = "urn:ietf:params:oauth:grant-type:jwt-bearer";

function call(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(`${origin}${path}`, init);
}

/** Where Cloudflare says a request comes from. */
interface Location {
  continent?: string;
  longitude?: string;
}

/** A request with the location Cloudflare would attach, which `exports.default` cannot set. */
function callFrom(location: Location, path: string, init?: RequestInit) {
  // Only the fields the API reads are given; the runtime passes them through as they are.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const cf = location as IncomingRequestCfProperties;
  return createApi().fetch(new Request(`${origin}${path}`, { ...init, cf }), env);
}

interface RegistrationRequest {
  type: string;
  region?: string;
  login_hint?: string;
  assertion?: string;
}

let addresses = 0;

/** A network address that no other registration of the tests comes from. */
function freshAddress(): string {
  addresses++;
  return `10.${(addresses >> 16) & 255}.${(addresses >> 8) & 255}.${addresses & 255}`;
}

/** A registration, from a network address of its own unless one is given (null for none). */
function register(
  body: RegistrationRequest = { type: "anonymous" },
  address: string | null = freshAddress(),
) {
  const headers = new Headers({ "content-type": "application/json" });
  if (address !== null) {
    headers.set("cf-connecting-ip", address);
  }
  return call("/agent/identity", { method: "POST", headers, body: JSON.stringify(body) });
}

const Registered = z.object({
  registration_id: z.string().regex(/^reg_[0-9A-HJKMNP-TV-Z]{26}$/),
  registration_type: z.literal("anonymous"),
  region: z.enum(["eu", "us"]),
  identity_assertion: z.string(),
  assertion_expires: z.iso.datetime(),
  pre_claim_scopes: z.array(z.string()),
  pre_claim_scope_description: z.string(),
  claim_url: z.string(),
  claim_token: z.string().regex(/^clm_[0-9A-Za-z]{32}$/),
  claim_token_expires: z.iso.datetime(),
  post_claim_scopes: z.array(z.string()),
});

async function registered(region: Region = "eu") {
  const response = await register({ type: "anonymous", region });
  expect(response.status).toBe(200);
  return Registered.parse(await response.json());
}

function exchange(assertion: string, extra: Record<string, string> = {}): Promise<Response> {
  return call("/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: jwtBearer, assertion, ...extra }),
  });
}

async function accessToken(assertion: string): Promise<string> {
  const response = await exchange(assertion);
  expect(response.status).toBe(200);
  return z.object({ access_token: z.string() }).parse(await response.json()).access_token;
}

/** The answer of the token endpoint, every field kept so that a refresh token would show. */
const TokenResponse = z.looseObject({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number(),
  scope: z.string(),
});

/** A registration in the EU from one network address, as the rate limiter sees it. */
function registerFrom(address: string | null): Promise<Response> {
  return register({ type: "anonymous", region: "eu" }, address);
}

async function grantError(assertion: string): Promise<string> {
  return oauthError(await exchange(assertion));
}

async function whoami(token?: string): Promise<Response> {
  return call("/v1/whoami", {
    headers:
      token === undefined
        ? {}
        : { authorization: `Bearer ${token}`, "batzar-session": await sessionFor(token) },
  });
}

async function expireRegistration(region: Region, id: string): Promise<void> {
  await regional(env, region)
    .accounts.prepare(
      "UPDATE agent_registrations SET created_at = created_at - 100000000, expires_at = ?2 WHERE id = ?1",
    )
    .bind(id, Date.now() - 1000)
    .run();
}

const AuthorizationServers = z.object({ authorization_servers: z.array(z.string()) });

async function servers(location: Location): Promise<Array<string>> {
  const response = await callFrom(location, "/.well-known/oauth-protected-resource");
  return AuthorizationServers.parse(await response.json()).authorization_servers;
}

async function regionRegisteredFrom(location: Location): Promise<string> {
  const response = await callFrom(location, "/agent/identity", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
    body: JSON.stringify({ type: "anonymous" }),
  });
  return Registered.parse(await response.json()).region;
}

const OAuthError = z.object({ error: z.string(), error_description: z.string() });

/** The OAuth error code of a response, after checking its status. */
async function oauthError(response: Response, status = 400): Promise<string> {
  expect(response.status).toBe(status);
  return OAuthError.parse(await response.json()).error;
}

function revoke(token: string): Promise<Response> {
  return call("/oauth2/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token, token_type_hint: "access_token" }),
  });
}

async function count(region: Region, sql: string, id: string): Promise<number | undefined> {
  const row = await regional(env, region).accounts.prepare(sql).bind(id).first<{ n: number }>();
  return row?.n;
}

/** The kid and private key of a Region's signing key, as the tests' bindings hold it. */
async function signingKey(region: Region): Promise<{ kid: string; key: CryptoKey }> {
  const secret = region === "eu" ? env.TOKEN_SIGNING_KEY_EU : env.TOKEN_SIGNING_KEY_US;
  const jwk = z
    .object({ kid: z.string() })
    .loose()
    .parse(JSON.parse(secret ?? ""));
  const key = await importJWK({ ...jwk, alg: "ES256" }, "ES256");
  if (ArrayBuffer.isView(key)) {
    throw new Error("An EC key imports as a CryptoKey.");
  }
  return { kid: jwk.kid, key };
}

/**
 * An identity assertion shaped as a Region issues it for a registration, but signed with `key`
 * under `kid` and naming `iss` as its issuer.
 */
function assertionSignedWith(
  key: CryptoKey,
  kid: string,
  iss: string,
  registrationId: string,
): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", typ: "oauth-id-jag+jwt", kid })
    .setIssuer(iss)
    .setAudience(iss)
    .setSubject(registrationId)
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);
}

describe("discovery from a 401", () => {
  test("a protected operation without credentials answers 401 and leads to the agent_auth block", async () => {
    const denied = await whoami();
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ code: "unauthenticated" });
    const challenge = denied.headers.get("www-authenticate") ?? "";
    const metadataUrl = /^Bearer resource_metadata="([^"]+)"$/.exec(challenge)?.[1];
    expect(metadataUrl).toBe(`${origin}/.well-known/oauth-protected-resource`);

    const resource = z
      .object({
        resource: z.string(),
        authorization_servers: z.array(z.string()),
        bearer_methods_supported: z.array(z.string()),
      })
      .parse(await (await call(new URL(metadataUrl ?? "").pathname)).json());
    expect(resource.resource).toBe(origin);
    expect(resource.bearer_methods_supported).toEqual(["header"]);
    expect([...resource.authorization_servers].sort()).toEqual([`${origin}/eu`, `${origin}/us`]);

    for (const server of resource.authorization_servers) {
      const region = server.slice(origin.length + 1);
      // Where auth.md's agents look (appended) and where RFC 8414 puts it (inserted).
      for (const path of [
        `/${region}/.well-known/oauth-authorization-server`,
        `/.well-known/oauth-authorization-server/${region}`,
      ]) {
        const response = await call(path);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          issuer: server,
          resource: origin,
          token_endpoint: `${origin}/oauth2/token`,
          revocation_endpoint: `${origin}/oauth2/revoke`,
          jwks_uri: `${server}/.well-known/jwks.json`,
          grant_types_supported: [
            "authorization_code",
            "refresh_token",
            jwtBearer,
            "urn:workos:agent-auth:grant-type:claim",
          ],
          response_types_supported: ["code"],
          agent_auth: {
            skill: `${origin}/auth.md`,
            identity_endpoint: `${origin}/agent/identity`,
            claim_endpoint: `${origin}/agent/identity/claim`,
            identity_types_supported: ["anonymous", "service_auth"],
          },
        });
      }
    }
    // No metadata at the root: its issuer would have to be the bare origin (RFC 8414).
    expect((await call("/.well-known/oauth-authorization-server")).status).toBe(404);
  });

  test("lists the Region nearest the request first", async () => {
    expect(await servers({ continent: "NA" })).toEqual([`${origin}/us`, `${origin}/eu`]);
    expect(await servers({ continent: "EU" })).toEqual([`${origin}/eu`, `${origin}/us`]);
    expect(await servers({ continent: "AS", longitude: "139.69" })).toEqual([
      `${origin}/us`,
      `${origin}/eu`,
    ]);
    expect(await servers({})).toEqual([`${origin}/eu`, `${origin}/us`]);
  });

  test("serves /auth.md, which describes how to register here", async () => {
    const response = await call("/auth.md");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/markdown/);
    const text = await response.text();
    expect(text).toContain(`POST ${origin}/agent/identity`);
    expect(text).toContain(`POST ${origin}/oauth2/token`);
    expect(text).toContain("anonymous");
    expect(text).toContain("read Public Projects and nothing else");
    expect(text).toContain(`POST ${origin}/agent/identity/claim`);
    expect(text).toContain("grant_type=urn:workos:agent-auth:grant-type:claim&claim_token=");
  });
});

describe("POST /agent/identity", () => {
  test("registers an anonymous Agent with a 24-hour assertion, a claim token and the pre-claim scope", async () => {
    const before = Date.now();
    const body = await registered("eu");

    expect(body.pre_claim_scopes).toEqual(["public:read"]);
    expect(body.pre_claim_scope_description).toContain("read Public Projects and nothing else");
    expect(body.claim_url).toBe(`${origin}/agent/identity/claim`);
    expect(body.post_claim_scopes).toContain("projects:write");

    const header = decodeProtectedHeader(body.identity_assertion);
    expect(header).toMatchObject({ alg: "ES256", typ: "oauth-id-jag+jwt" });
    const claims = decodeJwt(body.identity_assertion);
    expect(claims).toMatchObject({
      iss: `${origin}/eu`,
      aud: `${origin}/eu`,
      sub: body.registration_id,
    });
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(24 * 60 * 60);
    const expires = Date.parse(body.assertion_expires);
    expect(expires - before).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 1000);
    expect(expires - before).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5000);
    expect(body.claim_token_expires).toBe(body.assertion_expires);
  });

  test("the assertion verifies against the key set its Region publishes", async () => {
    const body = await registered("us");
    const jwks = await (await call("/us/.well-known/jwks.json")).json<JSONWebKeySet>();
    expect(JSON.stringify(jwks)).not.toContain('"d"');

    const { payload } = await jwtVerify(body.identity_assertion, createLocalJWKSet(jwks), {
      issuer: `${origin}/us`,
    });
    expect(payload.sub).toBe(body.registration_id);
  });

  test("stores the registration in the Region the Agent names, and nowhere else", async () => {
    const body = await registered("us");
    const find = (region: Region) =>
      regional(env, region)
        .accounts.prepare("SELECT id FROM agent_registrations WHERE id = ?1")
        .bind(body.registration_id)
        .first();

    expect(body.region).toBe("us");
    expect(await find("us")).not.toBeNull();
    expect(await find("eu")).toBeNull();
  });

  test("stores it in the Region nearest the request when the Agent names none", async () => {
    expect(await regionRegisteredFrom({ continent: "SA" })).toBe("us");
    expect(await regionRegisteredFrom({ continent: "EU" })).toBe("eu");
  });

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
    const stored = await regional(env, "eu")
      .accounts.prepare("SELECT owner_email FROM agent_registrations WHERE id = ?1")
      .bind(body.registration_id)
      .first<{ owner_email: string | null }>();
    expect(stored?.owner_email).toBeNull();
  });

  test("refuses the identity types it does not accept, and malformed bodies", async () => {
    expect(await oauthError(await register({ type: "identity_assertion", assertion: "x" }))).toBe(
      "issuer_not_enabled",
    );
    expect(await oauthError(await register({ type: "robot" }))).toBe("invalid_request");
    expect(await oauthError(await register({ type: "anonymous", region: "asia" }))).toBe(
      "invalid_request",
    );
    expect(
      await oauthError(
        await call("/agent/identity", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
          body: "{not json",
        }),
      ),
    ).toBe("invalid_request");
  });

  test("is rate-limited per network address", async () => {
    const statuses = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      statuses.push((await registerFrom("203.0.113.7")).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    const limited = await registerFrom("203.0.113.7");
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await limited.json()).toMatchObject({ error: "rate_limited" });
    // Another address is counted apart.
    expect((await registerFrom("198.51.100.4")).status).toBe(200);
  });

  test("counts an IPv6 address with the rest of its /64 network", async () => {
    const statuses = [];
    for (let host = 1; host <= 6; host++) {
      statuses.push((await registerFrom(`2001:db8:7:1::${host}`)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect((await registerFrom("2001:0db8:0007:0001:ffff::9")).status).toBe(429);
    // The next /64 is counted apart.
    expect((await registerFrom("2001:db8:7:2::1")).status).toBe(200);
  });

  test("counts every request without a network address together, rather than not at all", async () => {
    const statuses = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      statuses.push((await registerFrom(null)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe("the rate limiter's key", () => {
  test("is the address for IPv4, the /64 network for IPv6, and one shared key without an address", () => {
    expect(rateLimitKey("203.0.113.7")).toBe("v4:203.0.113.7");
    expect(rateLimitKey("2001:db8:7:1::1")).toBe(
      rateLimitKey("2001:0db8:0007:0001:abcd:ef01:2345:6789"),
    );
    expect(rateLimitKey("2001:db8:7:1::1")).toBe("v6:2001:db8:7:1::/64");
    expect(rateLimitKey("2001:db8:7:2::1")).not.toBe(rateLimitKey("2001:db8:7:1::1"));
    expect(rateLimitKey("::1")).toBe("v6:0:0:0:0::/64");
    expect(rateLimitKey("::ffff:192.0.2.1")).toBe("v6:0:0:0:0::/64");
    expect(rateLimitKey("fe80::1%eth0")).toBe("v6:fe80:0:0:0::/64");
    expect(rateLimitKey(undefined)).toBe("unknown");
    expect(rateLimitKey("")).toBe("unknown");
    expect(rateLimitKey("1:2:3")).toBe("other:1:2:3");
  });
});

describe("POST /oauth2/token", () => {
  test("exchanges the assertion for a one-hour access token, with no refresh token", async () => {
    const body = await registered("eu");
    const response = await exchange(body.identity_assertion, { resource: origin });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const token = TokenResponse.parse(await response.json());
    expect(token).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "public:read" });
    expect(token).not.toHaveProperty("refresh_token");

    const claims = decodeJwt(token.access_token);
    expect(decodeProtectedHeader(token.access_token).typ).toBe("at+jwt");
    expect(claims).toMatchObject({ iss: `${origin}/eu`, aud: origin, sub: body.registration_id });
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(3600);
  });

  test("the same assertion can be exchanged again for a new access token", async () => {
    const body = await registered("eu");
    const first = await accessToken(body.identity_assertion);
    const second = await accessToken(body.identity_assertion);

    expect(second).not.toBe(first);
    expect((await whoami(second)).status).toBe(200);
  });

  test("never issues an access token that outlives the assertion", async () => {
    const body = await registered("eu");
    const soon = Date.now() + 10 * 60 * 1000;
    await regional(env, "eu")
      .accounts.prepare("UPDATE agent_registrations SET expires_at = ?2 WHERE id = ?1")
      .bind(body.registration_id, soon)
      .run();

    const token = await (await exchange(body.identity_assertion)).json<{ expires_in: number }>();
    expect(token.expires_in).toBeLessThanOrEqual(600);
    expect(token.expires_in).toBeGreaterThan(590);
  });

  test("refuses an assertion that is tampered with, signed elsewhere, or whose registration expired", async () => {
    const body = await registered("us");
    const [header, payload, signature] = body.identity_assertion.split(".");
    const forged = `${header}.${btoa(
      JSON.stringify({
        ...decodeJwt(body.identity_assertion),
        sub: "reg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
      }),
    )
      .replace(/=+$/, "")
      .replaceAll("+", "-")
      .replaceAll("/", "_")}.${signature}`;
    expect(payload).toBeDefined();
    expect(await grantError(forged)).toBe("invalid_grant");
    expect(await grantError("not-a-jwt")).toBe("invalid_grant");

    const accessAsAssertion = await accessToken(body.identity_assertion);
    expect(await grantError(accessAsAssertion)).toBe("invalid_grant");

    await expireRegistration("us", body.registration_id);
    expect(await grantError(body.identity_assertion)).toBe("invalid_grant");
  });

  test("refuses an assertion signed with a key that is not a Region's, under a Region's kid", async () => {
    const body = await registered("eu");
    const { kid } = await signingKey("eu");
    const { privateKey } = await generateKeyPair("ES256");
    const foreign = await assertionSignedWith(
      privateKey,
      kid,
      `${origin}/eu`,
      body.registration_id,
    );
    expect(await grantError(foreign)).toBe("invalid_grant");
  });

  test("refuses an assertion that one Region signed and the other names as issuer", async () => {
    const body = await registered("us");
    const eu = await signingKey("eu");
    const us = await signingKey("us");
    // Signed by the EU, issued in the name of the US.
    expect(
      await grantError(
        await assertionSignedWith(eu.key, eu.kid, `${origin}/us`, body.registration_id),
      ),
    ).toBe("invalid_grant");
    // Signed by the EU under the kid of the US.
    expect(
      await grantError(
        await assertionSignedWith(eu.key, us.kid, `${origin}/us`, body.registration_id),
      ),
    ).toBe("invalid_grant");
    // The same assertion, signed by the US as it should be, is accepted.
    expect(
      (
        await exchange(
          await assertionSignedWith(us.key, us.kid, `${origin}/us`, body.registration_id),
        )
      ).status,
    ).toBe(200);
  });

  test("keeps one Region working when the key of the other is missing or malformed", async () => {
    const body = await registered("eu");
    const token = await accessToken(body.identity_assertion);
    for (const broken of ["", "{not json"]) {
      const partial = { ...env, TOKEN_SIGNING_KEY_US: broken };
      const fetchWith = (path: string, init?: RequestInit) =>
        createApi().fetch(new Request(`${origin}${path}`, init), partial);
      const session = await fetchWith("/v1/sessions", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(session.status).toBe(201);
      const { id } = z.object({ id: z.string() }).parse(await session.json());
      const who = await fetchWith("/v1/whoami", {
        headers: { authorization: `Bearer ${token}`, "batzar-session": id },
      });
      expect(who.status).toBe(200);
      expect((await fetchWith("/eu/.well-known/jwks.json")).status).toBe(200);
      expect((await fetchWith("/us/.well-known/jwks.json")).status).toBe(500);
    }
  });

  test("refuses other grants, another resource and non-form bodies", async () => {
    const body = await registered("eu");
    expect(
      await oauthError(
        await call("/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "client_credentials" }),
        }),
      ),
    ).toBe("unsupported_grant_type");
    expect(
      await oauthError(await exchange(body.identity_assertion, { resource: "https://evil.test" })),
    ).toBe("invalid_target");
    expect(
      await oauthError(
        await call("/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ grant_type: jwtBearer }),
        }),
      ),
    ).toBe("invalid_request");
  });
});

describe("GET /v1/whoami", () => {
  test("tells an unclaimed Agent who it is, what it may do and when its identity expires", async () => {
    const body = await registered("us");
    const response = await whoami(await accessToken(body.identity_assertion));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      registration_id: body.registration_id,
      agent_id: null,
      handle: null,
      claimed: false,
      owner_id: null,
      owner_name: null,
      region: "us",
      scope: ["public:read"],
      scope_description: body.pre_claim_scope_description,
      grants: null,
      identity_expires_at: body.assertion_expires,
    });
  });

  test("accepts the tokens of both Regions", async () => {
    for (const region of ["eu", "us"] as const) {
      const body = await registered(region);
      const response = await whoami(await accessToken(body.identity_assertion));
      expect(await response.json()).toMatchObject({ region });
    }
  });

  test("refuses an invalid, expired or unknown token with invalid_token", async () => {
    const body = await registered("eu");
    const token = await accessToken(body.identity_assertion);

    const bad = await whoami(`${token.slice(0, -4)}AAAA`);
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(await bad.json()).toMatchObject({ code: "invalid_token" });

    // An identity assertion is not an access token.
    expect((await whoami(body.identity_assertion)).status).toBe(401);

    await expireRegistration("eu", body.registration_id);
    expect((await whoami(token)).status).toBe(401);
  });
});

describe("POST /oauth2/revoke", () => {
  test("revokes an access token at once, and leaves the assertion usable", async () => {
    const body = await registered("eu");
    const token = await accessToken(body.identity_assertion);
    expect((await whoami(token)).status).toBe(200);

    const response = await revoke(token);
    expect(response.status).toBe(200);
    expect((await whoami(token)).status).toBe(401);
    // Idempotent.
    expect((await revoke(token)).status).toBe(200);

    expect((await whoami(await accessToken(body.identity_assertion))).status).toBe(200);
  });

  test("answers 200 for a token it does not know, and 400 without one", async () => {
    expect((await revoke("not-a-token")).status).toBe(200);
    const missing = await call("/oauth2/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "invalid_request" });
  });
});

describe("the purge of expired registrations", () => {
  test("the scheduled run deletes expired registrations and their revoked tokens, and keeps live ones", async () => {
    const expired = await registered("eu");
    const live = await registered("us");
    const token = await accessToken(expired.identity_assertion);
    await call("/oauth2/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    });
    await expireRegistration("eu", expired.registration_id);

    const controller = createScheduledController({
      scheduledTime: Date.now(),
      cron: "*/15 * * * *",
    });
    const ctx = createExecutionContext();
    worker.scheduled(controller, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(
      await count(
        "eu",
        "SELECT count(*) AS n FROM agent_registrations WHERE id = ?1",
        expired.registration_id,
      ),
    ).toBe(0);
    expect(
      await count(
        "eu",
        "SELECT count(*) AS n FROM revoked_access_tokens WHERE registration_id = ?1",
        expired.registration_id,
      ),
    ).toBe(0);
    expect(
      await count(
        "us",
        "SELECT count(*) AS n FROM agent_registrations WHERE id = ?1",
        live.registration_id,
      ),
    ).toBe(1);
  });
});
