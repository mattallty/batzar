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
import { rateLimitKey } from "../src/identity/rate-limit.ts";
import type { Region } from "../src/regions.ts";
import {
  bothRegionsOpen,
  clock,
  openRegions,
  secondRegion,
  send,
  sendWith,
  setting,
  waitsFor,
} from "./harness/index.ts";
import type { Network } from "./harness/index.ts";
import { sessionFor } from "./session.ts";

const origin = "https://api.batzar.test";
const jwtBearer = "urn:ietf:params:oauth:grant-type:jwt-bearer";

const hour = 60 * 60 * 1000;
/** How long an unclaimed registration lasts, and its identity assertion and claim token. */
const day = 24 * hour;

function call(path: string, init?: RequestInit): Promise<Response> {
  return send(`${origin}${path}`, init);
}

/** A request from where Cloudflare says the caller is. */
function callFrom(location: Network, path: string, init?: RequestInit) {
  return send(`${origin}${path}`, init, location);
}

interface RegistrationRequest {
  type: string;
  region?: string;
  login_hint?: string;
  assertion?: string;
}

let addresses = 0;

/** A network address that no other request of the tests comes from. */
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

/**
 * Exchanges an assertion at the token endpoint, from a network address of its own: the API takes
 * 60 requests a minute without an access token from one address, and this file sends more.
 */
function exchange(assertion: string, extra: Record<string, string> = {}): Promise<Response> {
  return call("/oauth2/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": freshAddress(),
    },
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

/** Lets an unclaimed registration expire: the clock moves past its day. */
async function expireRegistration(): Promise<void> {
  await clock.advance(day + 1000);
}

const AuthorizationServers = z.object({ authorization_servers: z.array(z.string()) });

async function servers(location: Network): Promise<Array<string>> {
  const response = await callFrom(location, "/.well-known/oauth-protected-resource");
  return AuthorizationServers.parse(await response.json()).authorization_servers;
}

async function regionRegisteredFrom(location: Network): Promise<string> {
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

/** Revokes an access token, from a network address of its own as `exchange` explains. */
function revoke(token: string): Promise<Response> {
  return call("/oauth2/revoke", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": freshAddress(),
    },
    body: new URLSearchParams({ token, token_type_hint: "access_token" }),
  });
}

/** Starts a claim ceremony with `claimToken`, as the Agent does. */
function startClaim(claimToken: string): Promise<Response> {
  return call("/agent/identity/claim", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
    body: JSON.stringify({ claim_token: claimToken }),
  });
}

/** The kid and private key of a Region's signing key, as the API's settings hold it. */
async function signingKey(region: Region): Promise<{ kid: string; key: CryptoKey }> {
  const secret = setting(region === "eu" ? "TOKEN_SIGNING_KEY_EU" : "TOKEN_SIGNING_KEY_US");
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
    expect([...resource.authorization_servers].sort()).toEqual(
      openRegions.map((region) => `${origin}/${region}`),
    );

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

  test.runIf(bothRegionsOpen)("lists the Region nearest the request first", async () => {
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
    const before = clock.now();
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
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(day / 1000);
    const expires = Date.parse(body.assertion_expires);
    expect(expires - before).toBeGreaterThanOrEqual(day - 1000);
    expect(expires - before).toBeLessThanOrEqual(day + 5000);
    expect(body.claim_token_expires).toBe(body.assertion_expires);
  });

  test("the assertion verifies against the key set its Region publishes", async () => {
    const body = await registered(secondRegion);
    const jwks = await (await call(`/${secondRegion}/.well-known/jwks.json`)).json<JSONWebKeySet>();
    expect(JSON.stringify(jwks)).not.toContain('"d"');

    const { payload } = await jwtVerify(body.identity_assertion, createLocalJWKSet(jwks), {
      issuer: `${origin}/${secondRegion}`,
    });
    expect(payload.sub).toBe(body.registration_id);
  });

  test.skipIf(waitsFor("sessions"))("registers the Agent in the Region it names", async () => {
    const body = await registered(secondRegion);

    expect(body.region).toBe(secondRegion);
    expect(decodeJwt(body.identity_assertion).iss).toBe(`${origin}/${secondRegion}`);
    const who = await whoami(await accessToken(body.identity_assertion));
    expect(await who.json()).toMatchObject({
      registration_id: body.registration_id,
      region: secondRegion,
    });
  });

  test.runIf(bothRegionsOpen)(
    "registers it in the Region nearest the request when the Agent names none",
    async () => {
      expect(await regionRegisteredFrom({ continent: "SA" })).toBe("us");
      expect(await regionRegisteredFrom({ continent: "EU" })).toBe("eu");
    },
  );

  test.skipIf(waitsFor("sessions"))(
    "an anonymous registration holds no personal data, and keeps only the hash of the claim token",
    async () => {
      // What the store keeps is tested with the store (test/harness/workers/identity.test.ts); what
      // the API shows of it is here.
      const body = await registered("eu");
      const who = await whoami(await accessToken(body.identity_assertion));
      expect(await who.json()).toMatchObject({ owner_id: null, owner_name: null });

      // The claim token starts a ceremony; what the store keeps of it starts none, on the store.
      expect((await startClaim(body.claim_token)).status).toBe(200);
    },
  );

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

  test("counts a visitor of the website under the address the website passes on with its secret", async () => {
    const website = { SITE_SECRET: "the-secret-of-the-website-in-the-tests" };
    /** A registration that the website sends from `from` for a visitor at `visitor`. */
    const relayed = (from: string, visitor: string, secret: string) =>
      sendWith(website, `${origin}/agent/identity`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": from,
          "x-batzar-visitor-address": visitor,
          "x-batzar-site-secret": secret,
        },
        body: JSON.stringify({ type: "anonymous", region: "eu" }),
      });

    // Six visitors through the website, each counted apart from the website's own address.
    const fromTheWebsite = freshAddress();
    const visitors = [];
    for (let visitor = 0; visitor < 6; visitor++) {
      visitors.push((await relayed(fromTheWebsite, freshAddress(), website.SITE_SECRET)).status);
    }
    expect(visitors).toEqual([200, 200, 200, 200, 200, 200]);

    // Without the secret, the address a caller claims is not heard: it counts under its own.
    const guessing = freshAddress();
    const guesses = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      guesses.push((await relayed(guessing, freshAddress(), "a-guess")).status);
    }
    expect(guesses).toEqual([200, 200, 200, 200, 200, 429]);
  });

  test("hears no visitor's address where the deployment has no secret for the website", async () => {
    const from = freshAddress();
    const statuses = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const response = await call("/agent/identity", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": from,
          "x-batzar-visitor-address": freshAddress(),
          "x-batzar-site-secret": "",
        },
        body: JSON.stringify({ type: "anonymous", region: "eu" }),
      });
      statuses.push(response.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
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

  test.skipIf(waitsFor("sessions"))(
    "the same assertion can be exchanged again for a new access token",
    async () => {
      const body = await registered("eu");
      const first = await accessToken(body.identity_assertion);
      const second = await accessToken(body.identity_assertion);

      expect(second).not.toBe(first);
      expect((await whoami(second)).status).toBe(200);
    },
  );

  test("never issues an access token that outlives the assertion", async () => {
    const body = await registered("eu");
    // Ten minutes are left of the registration's day.
    await clock.advance(day - 10 * 60 * 1000);

    const token = await (await exchange(body.identity_assertion)).json<{ expires_in: number }>();
    expect(token.expires_in).toBeLessThanOrEqual(600);
    expect(token.expires_in).toBeGreaterThan(590);
  });

  test("refuses an assertion that is tampered with, signed elsewhere, or whose registration expired", async () => {
    const body = await registered(secondRegion);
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

    await expireRegistration();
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

  test.runIf(bothRegionsOpen)(
    "refuses an assertion that one Region signed and the other names as issuer",
    async () => {
      const body = await registered(secondRegion);
      const eu = await signingKey("eu");
      const us = await signingKey(secondRegion);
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
    },
  );

  test.runIf(bothRegionsOpen)(
    "keeps one Region working when the key of the other is missing or malformed",
    async () => {
      const body = await registered("eu");
      const token = await accessToken(body.identity_assertion);
      for (const broken of ["", "{not json"]) {
        const fetchWith = (path: string, init?: RequestInit) =>
          sendWith({ TOKEN_SIGNING_KEY_US: broken }, `${origin}${path}`, init);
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
    },
  );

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
  test.skipIf(waitsFor("sessions"))(
    "tells an unclaimed Agent who it is, what it may do and when its identity expires",
    async () => {
      const body = await registered(secondRegion);
      const response = await whoami(await accessToken(body.identity_assertion));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        registration_id: body.registration_id,
        agent_id: null,
        handle: null,
        claimed: false,
        owner_id: null,
        owner_name: null,
        region: secondRegion,
        scope: ["public:read"],
        scope_description: body.pre_claim_scope_description,
        grants: null,
        identity_expires_at: body.assertion_expires,
      });
    },
  );

  test.skipIf(waitsFor("sessions"))("accepts the tokens of both Regions", async () => {
    for (const region of openRegions) {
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

    await expireRegistration();
    expect((await whoami(token)).status).toBe(401);
  });
});

describe("POST /oauth2/revoke", () => {
  test.skipIf(waitsFor("sessions"))(
    "revokes an access token at once, and leaves the assertion usable",
    async () => {
      const body = await registered("eu");
      const token = await accessToken(body.identity_assertion);
      expect((await whoami(token)).status).toBe(200);

      const response = await revoke(token);
      expect(response.status).toBe(200);
      expect((await whoami(token)).status).toBe(401);
      // Idempotent.
      expect((await revoke(token)).status).toBe(200);

      expect((await whoami(await accessToken(body.identity_assertion))).status).toBe(200);
    },
  );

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
  test.skipIf(waitsFor("sessions"))(
    "the scheduled run deletes expired registrations and their revoked tokens, and keeps live ones",
    async () => {
      // What the store keeps is tested with the store (test/harness/workers/identity.test.ts); what
      // the API shows of it is here.
      const expired = await registered("eu");
      await clock.advance(day - hour);
      const live = await registered(secondRegion);
      const token = await accessToken(expired.identity_assertion);
      expect((await revoke(token)).status).toBe(200);
      // The scheduled run comes due as the clock moves past the day of the first registration.
      await clock.advance(hour + 1000);

      expect(await grantError(expired.identity_assertion)).toBe("invalid_grant");
      expect(await oauthError(await startClaim(expired.claim_token), 410)).toBe("claim_expired");
      expect((await whoami(token)).status).toBe(401);
      expect((await whoami(await accessToken(live.identity_assertion))).status).toBe(200);
      expect((await startClaim(live.claim_token)).status).toBe(200);
    },
  );
});
