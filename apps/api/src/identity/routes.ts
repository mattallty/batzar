import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Api, ApiEnv } from "../app.ts";
import { newId } from "../ids.ts";
import { isRegion, regional } from "../regions.ts";
import type { Region } from "../regions.ts";
import { addresses, issuer, jwksUri, originOf, regionsFrom } from "./issuers.ts";
import { regionKey } from "./keys.ts";
import { locationOf, nearestRegion } from "./nearest.ts";
import {
  accessTokenLifetimeMs,
  identityTypesSupported,
  postClaimScopes,
  preClaimScopeDescription,
  preClaimScopes,
  unclaimedLifetimeMs,
} from "./policy.ts";
import { rateLimitKey } from "./rate-limit.ts";
import { createRegistration, liveRegistration, revokeAccessToken } from "./registrations.ts";
import { newClaimToken, sha256Hex } from "./secrets.ts";
import { authSkill } from "./skill.ts";
import {
  mintAccessToken,
  mintIdentityAssertion,
  verifyAccessToken,
  verifyIdentityAssertion,
} from "./tokens.ts";

/**
 * The endpoints that auth.md fixes, outside `/v1` and outside the OpenAPI document: their
 * paths, their form-encoded bodies and their OAuth error shape do not fit ADR-0003, and the
 * CLI's authentication is hand-written anyway. Errors here are `{ error, error_description }`,
 * as auth.md and OAuth define them.
 */
export const jwtBearerGrant = "urn:ietf:params:oauth:grant-type:jwt-bearer";

type IdentityContext = Context<ApiEnv>;

function oauthError(
  c: IdentityContext,
  status: ContentfulStatusCode,
  error: string,
  description: string,
) {
  c.header("Cache-Control", "no-store");
  return c.json({ error, error_description: description }, status);
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The metadata of the authorization server of one Region (RFC 8414 with auth.md's `agent_auth`). */
function authorizationServerMetadata(origin: string, region: Region) {
  const at = addresses(origin);
  return {
    issuer: issuer(origin, region),
    resource: at.resource,
    authorization_servers: [issuer(origin, region)],
    scopes_supported: [...postClaimScopes],
    bearer_methods_supported: ["header"],
    token_endpoint: at.tokenEndpoint,
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint: at.revocationEndpoint,
    revocation_endpoint_auth_methods_supported: ["none"],
    jwks_uri: jwksUri(origin, region),
    grant_types_supported: [jwtBearerGrant],
    // Required by RFC 8414; empty, since there is no authorization endpoint: tokens come from
    // the jwt-bearer grant only.
    response_types_supported: [],
    agent_auth: {
      skill: at.skill,
      identity_endpoint: at.identityEndpoint,
      claim_endpoint: at.claimEndpoint,
      identity_types_supported: [...identityTypesSupported],
    },
  };
}

/** The body of a registration, before its values are checked one by one. */
const RegistrationBody = z.object({ type: z.string(), region: z.string().optional() });

async function readRegistration(
  c: IdentityContext,
): Promise<z.infer<typeof RegistrationBody> | undefined> {
  if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
    return undefined;
  }
  try {
    const parsed = RegistrationBody.safeParse(await c.req.json());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The Region named in the path, which the route pattern limits to `eu` or `us`. */
function regionParam(c: IdentityContext): Region {
  const region = c.req.param("region");
  if (!isRegion(region)) {
    throw new RangeError(`Unknown Region in the path: ${String(region)}.`);
  }
  return region;
}

async function readForm(c: IdentityContext): Promise<URLSearchParams | undefined> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header("content-type") ?? "")) {
    return undefined;
  }
  return new URLSearchParams(await c.req.text());
}

export function registerIdentity(api: Api): void {
  // Discovery: the 401 of an operation names this document (RFC 9728).
  api.get("/.well-known/oauth-protected-resource", (c) => {
    const origin = originOf(c.req.url);
    const nearest = nearestRegion(locationOf(c.req.raw));
    return c.json({
      resource: addresses(origin).resource,
      resource_name: "Batzar",
      resource_documentation: addresses(origin).skill,
      authorization_servers: regionsFrom(nearest).map((region) => issuer(origin, region)),
      scopes_supported: [...postClaimScopes],
      bearer_methods_supported: ["header"],
    });
  });

  // Each Region's metadata, where RFC 8414 puts it and where auth.md's agents look for it.
  // There is no document at the root: its issuer would have to be the bare origin (RFC 8414
  // section 3.3), which issues no token; clients start from the protected resource metadata.
  api.get("/.well-known/oauth-authorization-server/:region{eu|us}", (c) =>
    c.json(authorizationServerMetadata(originOf(c.req.url), regionParam(c))),
  );
  api.get("/:region{eu|us}/.well-known/oauth-authorization-server", (c) =>
    c.json(authorizationServerMetadata(originOf(c.req.url), regionParam(c))),
  );

  api.get("/:region{eu|us}/.well-known/jwks.json", async (c) => {
    const key = await regionKey(c.env, regionParam(c));
    return c.json({ keys: [key.publicJwk] });
  });

  api.get("/auth.md", (c) => {
    c.header("Content-Type", "text/markdown; charset=utf-8");
    return c.body(authSkill(originOf(c.req.url)));
  });

  // Registration (auth.md "type: anonymous"). Rate-limited per network address first; the
  // address goes to Cloudflare's rate limiter and is stored nowhere.
  api.post("/agent/identity", async (c) => {
    const key = rateLimitKey(c.req.header("cf-connecting-ip"));
    const { success } = await c.env.REGISTRATION_RATE_LIMIT.limit({ key });
    if (!success) {
      c.header("Retry-After", "60");
      return oauthError(
        c,
        429,
        "rate_limited",
        "Too many registrations from this network address. Wait a minute, then retry.",
      );
    }

    const body = await readRegistration(c);
    if (body === undefined) {
      return oauthError(
        c,
        400,
        "invalid_request",
        'Send a JSON object with a string field type and the header content-type: application/json, such as {"type":"anonymous"}.',
      );
    }
    const { type, region: named } = body;
    if (type === "service_auth") {
      return oauthError(
        c,
        400,
        "service_auth_not_enabled",
        'Registration on behalf of an Owner is not open yet. Register with {"type":"anonymous"}.',
      );
    }
    if (type === "identity_assertion") {
      return oauthError(
        c,
        400,
        "issuer_not_enabled",
        'No agent provider is trusted yet. Register with {"type":"anonymous"}.',
      );
    }
    if (type !== "anonymous") {
      return oauthError(
        c,
        400,
        "invalid_request",
        'The field type must be "anonymous", the identity type this service accepts.',
      );
    }
    const region = named ?? nearestRegion(locationOf(c.req.raw));
    if (!isRegion(region)) {
      return oauthError(
        c,
        400,
        "invalid_request",
        'The field region must be "eu" or "us", or be left out to use the Region nearest the request.',
      );
    }
    const origin = originOf(c.req.url);
    const now = Date.now();
    const expiresAt = now + unclaimedLifetimeMs;
    const id = newId("reg");
    const claimToken = newClaimToken();
    // Signed before anything is stored, so that a missing key leaves no registration behind.
    const identityAssertion = await mintIdentityAssertion(c.env, origin, {
      region,
      registrationId: id,
      issuedAt: now,
      expiresAt,
    });
    await createRegistration(regional(c.env, region), {
      id,
      type: "anonymous",
      status: "unclaimed",
      claimTokenHash: await sha256Hex(claimToken),
      createdAt: now,
      expiresAt,
    });

    c.header("Cache-Control", "no-store");
    return c.json(
      {
        registration_id: id,
        registration_type: "anonymous",
        region,
        identity_assertion: identityAssertion,
        assertion_expires: iso(expiresAt),
        pre_claim_scopes: [...preClaimScopes],
        pre_claim_scope_description: preClaimScopeDescription,
        claim_url: addresses(origin).claimEndpoint,
        claim_token: claimToken,
        claim_token_expires: iso(expiresAt),
        post_claim_scopes: [...postClaimScopes],
      },
      200,
    );
  });

  // The claim ceremony arrives with the Claim slice; until then the endpoint says so.
  api.post("/agent/identity/claim", (c) =>
    oauthError(
      c,
      501,
      "claim_not_available",
      "The claim ceremony is not open yet on this service. Keep working with the pre-claim scope.",
    ),
  );

  // The RFC 7523 exchange of an identity assertion for an access token. No refresh token.
  api.post("/oauth2/token", async (c) => {
    const form = await readForm(c);
    if (form === undefined) {
      return oauthError(
        c,
        400,
        "invalid_request",
        "Send a form-encoded body with the header content-type: application/x-www-form-urlencoded.",
      );
    }
    const grantType = form.get("grant_type");
    if (grantType === null) {
      return oauthError(c, 400, "invalid_request", "The parameter grant_type is missing.");
    }
    if (grantType !== jwtBearerGrant) {
      return oauthError(
        c,
        400,
        "unsupported_grant_type",
        `The grant type must be ${jwtBearerGrant}.`,
      );
    }
    const assertion = form.get("assertion");
    if (assertion === null || assertion === "") {
      return oauthError(c, 400, "invalid_request", "The parameter assertion is missing.");
    }
    const origin = originOf(c.req.url);
    const resource = form.get("resource");
    if (resource !== null && resource.replace(/\/$/, "") !== addresses(origin).resource) {
      return oauthError(
        c,
        400,
        "invalid_target",
        `The resource must be ${addresses(origin).resource}, or be left out.`,
      );
    }

    const now = Date.now();
    const verified = await verifyIdentityAssertion(c.env, origin, assertion);
    const registration =
      verified === undefined
        ? undefined
        : await liveRegistration(regional(c.env, verified.region), verified.registrationId, now);
    if (verified === undefined || registration === undefined) {
      return oauthError(
        c,
        400,
        "invalid_grant",
        "The identity assertion is expired, unknown or not valid. Register again at the identity endpoint.",
      );
    }

    const expiresAt = Math.min(now + accessTokenLifetimeMs, registration.expiresAt);
    const scope = [...preClaimScopes];
    const { token } = await mintAccessToken(c.env, origin, {
      region: verified.region,
      registrationId: registration.id,
      scope,
      issuedAt: now,
      expiresAt,
    });
    c.header("Cache-Control", "no-store");
    return c.json({
      access_token: token,
      token_type: "Bearer",
      expires_in: Math.floor((expiresAt - now) / 1000),
      scope: scope.join(" "),
    });
  });

  // RFC 7009: answers 200 whatever the token, so that nothing can be learnt from it.
  api.post("/oauth2/revoke", async (c) => {
    const form = await readForm(c);
    const token = form?.get("token");
    if (token === undefined || token === null || token === "") {
      return oauthError(
        c,
        400,
        "invalid_request",
        "Send the parameter token in a form-encoded body (content-type: application/x-www-form-urlencoded).",
      );
    }
    const verified = await verifyAccessToken(c.env, originOf(c.req.url), token);
    if (verified !== undefined) {
      await revokeAccessToken(regional(c.env, verified.region), verified);
    }
    return c.body(null, 200);
  });
}
