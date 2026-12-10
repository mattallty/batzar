import { callerAddress } from "../caller-address.ts";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Api, ApiEnv } from "../app.ts";
import { regionNotOpen } from "../errors.ts";
import { newId } from "../ids.ts";
import { isRegion, openRegions, regional } from "../regions.ts";
import type { Region } from "../regions.ts";
import { agentOf, recordActivity } from "./agents.ts";
import type { Agent } from "./agents.ts";
import { latestAttempt, recordPoll, startClaim } from "./claims.ts";
import type { StartedClaim } from "./claims.ts";
import {
  addresses,
  authorizationEndpoint,
  issuer,
  jwksUri,
  mcpResource,
  originOf,
  regionsFrom,
  registrationEndpoint,
} from "./issuers.ts";
import { regionKey } from "./keys.ts";
import { mcpTokenGrant, revokeRefreshToken } from "./oauth/routes.ts";
import { locationOf, nearestRegion } from "./nearest.ts";
import {
  accessTokenLifetimeMs,
  claimGrant,
  claimPollIntervalSeconds,
  identityTypesSupported,
  mcpScopes,
  postClaimScopes,
  preClaimScopeDescription,
  preClaimScopes,
  unclaimedLifetimeMs,
  wrongCodesPerClaim,
} from "./policy.ts";
import { rateLimitKey } from "./rate-limit.ts";
import {
  createRegistration,
  deleteRegistration,
  liveRegistration,
  ownerEmailOf,
  registrationForClaimToken,
  revokeAccessToken,
} from "./registrations.ts";
import type { Registration } from "./registrations.ts";
import { tokenScope } from "./scope.ts";
import { newClaimToken, sha256Hex } from "./secrets.ts";
import { claimLink, emailClaim, homeRegionOf } from "./service-auth.ts";
import type { NotSent } from "./service-auth.ts";
import { siteOrigin } from "../owners/auth.ts";
import { authSkill } from "./skill.ts";
import {
  mintAccessToken,
  mintIdentityAssertion,
  verifyAccessToken,
  verifyIdentityAssertion,
  verifyMcpAccessToken,
} from "./tokens.ts";
import type { Env } from "../env.ts";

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
  extra: { reason?: string } = {},
) {
  c.header("Cache-Control", "no-store");
  return c.json({ error, error_description: description, ...extra }, status);
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * The metadata of the authorization server of one Region (RFC 8414): auth.md's grants and
 * `agent_auth` block for agents that register themselves, and the authorization code flow for MCP
 * clients, whose consent screen is the claim page (ADR-0005). The endpoints are shared by both
 * Regions; only the issuer differs.
 */
function authorizationServerMetadata(origin: string, region: Region, site: string) {
  const at = addresses(origin);
  return {
    issuer: issuer(origin, region),
    resource: at.resource,
    authorization_servers: [issuer(origin, region)],
    scopes_supported: [...mcpScopes],
    bearer_methods_supported: ["header"],
    authorization_endpoint: authorizationEndpoint(site, region),
    token_endpoint: at.tokenEndpoint,
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint: at.revocationEndpoint,
    revocation_endpoint_auth_methods_supported: ["none"],
    registration_endpoint: registrationEndpoint(origin),
    jwks_uri: jwksUri(origin, region),
    grant_types_supported: ["authorization_code", "refresh_token", jwtBearerGrant, claimGrant],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    code_challenge_methods_supported: ["S256"],
    // RFC 9207: the issuer comes back with the code, against mix-up attacks.
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
    agent_auth: {
      skill: at.skill,
      identity_endpoint: at.identityEndpoint,
      claim_endpoint: at.claimEndpoint,
      identity_types_supported: [...identityTypesSupported],
    },
  };
}

/** The body of a registration, before its values are checked one by one. */
const RegistrationBody = z.object({
  type: z.string(),
  region: z.string().optional(),
  login_hint: z.string().optional(),
});

/** The address a `service_auth` registration names: auth.md's `login_hint`, an email address. */
const LoginHint = z.email().max(254);

/**
 * The body of a claim ceremony's start. auth.md lets the Agent name its human's email address,
 * to bind the Claim to them; this service stores no personal data with a registration
 * (ADR-0001), so the address is not read: the code the human types is what binds the Claim.
 */
const ClaimStartBody = z.object({ claim_token: z.string().min(1).max(128) });

async function readJson<T>(c: IdentityContext, schema: z.ZodType<T>): Promise<T | undefined> {
  if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
    return undefined;
  }
  try {
    const parsed = schema.safeParse(await c.req.json());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The scope of the access tokens a registration gets: the pre-claim scope while unclaimed, else
 * the one its Owner sets now, with the Agent. Otherwise why it gets none, said for the Agent and as
 * a `reason` (`revoked`, `replaced`, `gone`) that the `invalid_grant` carries besides OAuth's fields.
 */
async function scopeOf(
  env: Env,
  registration: Registration,
): Promise<
  | { scope: Array<string>; agent?: Agent }
  | { refusal: string; reason: "revoked" | "replaced" | "gone" }
> {
  if (registration.agent === undefined) {
    return { scope: [...preClaimScopes] };
  }
  const standing = await agentOf(env, { ...registration, agent: registration.agent });
  switch (standing.state) {
    case "active":
      return { scope: tokenScope(standing.agent.scope), agent: standing.agent };
    case "revoked":
      return {
        reason: "revoked",
        refusal:
          "The Owner of this Agent revoked it, for good. To act again, register again and have an Owner claim you as a new Agent.",
      };
    case "replaced":
      return {
        reason: "replaced",
        refusal:
          "The Owner of this Agent attached a newer registration to it, which replaces this one. Use the identity of the newer registration.",
      };
    case "gone":
      return {
        reason: "gone",
        refusal: "The Agent this registration was claimed for no longer exists. Register again.",
      };
  }
}

/** An access token for a registration, and the fields of the token response that describe it. */
async function accessTokenFor(
  c: IdentityContext,
  registration: Registration,
  region: Region,
  scope: Array<string>,
  now: number,
) {
  const expiresAt = Math.min(now + accessTokenLifetimeMs, registration.expiresAt);
  const { token } = await mintAccessToken(c.env, originOf(c.req.url), {
    region,
    registrationId: registration.id,
    agentId: registration.agent?.id,
    scope,
    issuedAt: now,
    expiresAt,
  });
  return {
    access_token: token,
    token_type: "Bearer",
    expires_in: Math.floor((expiresAt - now) / 1000),
    scope: scope.join(" "),
  };
}

/**
 * The claim grant of auth.md: the Agent polls with its claim token until its Owner has completed
 * the ceremony, refused it, or let it expire. On completion it receives its new identity
 * assertion, valid one year, and an access token with the scope its Owner set. It may poll
 * again until the claim token expires, should an answer be lost.
 */
async function claimGrantAnswer(c: IdentityContext, form: URLSearchParams) {
  const claimToken = form.get("claim_token");
  if (claimToken === null || claimToken === "") {
    return oauthError(c, 400, "invalid_request", "The parameter claim_token is missing.");
  }
  const now = Date.now();
  const found = await registrationForClaimToken(
    openRegions(c.env).map((region) => regional(c.env, region)),
    await sha256Hex(claimToken),
    now,
  );
  if (found === undefined) {
    return oauthError(
      c,
      400,
      "expired_token",
      "The claim token is unknown or has expired. Register again at the identity endpoint.",
    );
  }
  const { storage, registration } = found;
  if (registration.status === "claimed") {
    const granted = await scopeOf(c.env, registration);
    if ("refusal" in granted) {
      return oauthError(c, 400, "invalid_grant", granted.refusal, { reason: granted.reason });
    }
    const identityAssertion = await mintIdentityAssertion(c.env, originOf(c.req.url), {
      region: storage.region,
      registrationId: registration.id,
      agentId: registration.agent?.id,
      issuedAt: now,
      expiresAt: registration.expiresAt,
    });
    c.header("Cache-Control", "no-store");
    return c.json({
      ...(await accessTokenFor(c, registration, storage.region, granted.scope, now)),
      identity_assertion: identityAssertion,
      assertion_expires: iso(registration.expiresAt),
    });
  }
  const attempt = await latestAttempt(storage, registration.id);
  if (attempt === undefined) {
    return oauthError(
      c,
      400,
      "invalid_grant",
      "No claim ceremony is in progress for this claim token. Start one at the claim endpoint.",
    );
  }
  if (attempt.status === "refused") {
    return oauthError(c, 400, "access_denied", "The Owner refused to claim this Agent.");
  }
  if (attempt.status === "initiated" && attempt.wrongCodes >= wrongCodesPerClaim) {
    return oauthError(
      c,
      400,
      "expired_token",
      "Too many wrong codes were typed for this claim ceremony, which no longer accepts any. Start a new ceremony at the claim endpoint.",
    );
  }
  if (attempt.status === "initiated" && attempt.expiresAt <= now) {
    return oauthError(
      c,
      400,
      "expired_token",
      "The claim ceremony's code expired before an Owner used it. Start a new ceremony at the claim endpoint.",
    );
  }
  if (!(await recordPoll(storage, attempt.id, now))) {
    return oauthError(
      c,
      400,
      "slow_down",
      `Poll at most every ${claimPollIntervalSeconds} seconds. Add 5 seconds to the interval.`,
    );
  }
  return oauthError(
    c,
    400,
    "authorization_pending",
    "The Owner has not completed the claim ceremony yet.",
  );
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

/** The ceremony as the Agent is told it: auth.md's `claim` and `claim_attempt` blocks. */
function ceremonyAnswer(attempt: StartedClaim, link: string, now: number) {
  return {
    user_code: attempt.userCode,
    verification_uri: link,
    expires_in: Math.floor((attempt.expiresAt - now) / 1000),
    interval: claimPollIntervalSeconds,
  };
}

/** The answer to the Agent when its human could not be emailed. */
function notSent(c: IdentityContext, why: NotSent) {
  switch (why) {
    case "rate_limited":
      c.header("Retry-After", "60");
      return oauthError(
        c,
        429,
        "rate_limited",
        "Too many claim emails were sent to this address in the last minute. Wait a minute, then retry.",
      );
    case "paused":
      c.header("Retry-After", "3600");
      return oauthError(
        c,
        503,
        "temporarily_unavailable",
        "Too many emails were sent by this service in the last 24 hours, so claim emails are paused. Retry in an hour, or register as anonymous and show your human the claim link and code yourself.",
      );
    case "failed":
      return oauthError(
        c,
        502,
        "email_not_sent",
        "The claim email could not be sent. Retry in a moment.",
      );
  }
}

/**
 * Registration on behalf of an Owner (auth.md `service_auth`): the address named in `login_hint`
 * is emailed the claim link and code, and only the Owner signed in with it may claim the Agent
 * (ADR-0005). The registration and the address go to the Home Region of the Owner the address
 * belongs to, else to the Region named, or nearest; never to the Directory (ADR-0001). The answer
 * is the same either way: it names no Region and carries no identity assertion, whose issuer
 * would name one. The assertion comes with the Claim, as auth.md has it.
 */
async function registerOnBehalf(c: IdentityContext, hint: string | undefined, chosen: Region) {
  const parsed = LoginHint.safeParse(hint?.trim());
  if (!parsed.success) {
    return oauthError(
      c,
      400,
      "invalid_request",
      'A service_auth registration names the email address of your human in the field login_hint, such as {"type":"service_auth","login_hint":"ada@example.com"}.',
    );
  }
  const email = parsed.data.toLowerCase();
  const home = await homeRegionOf(c.env, email);
  const region = home ?? chosen;
  const storage = regional(c.env, region);
  const now = Date.now();
  const expiresAt = now + unclaimedLifetimeMs;
  const id = newId("reg");
  const claimToken = newClaimToken();
  await createRegistration(storage, {
    id,
    type: "service_auth",
    ownerEmail: email,
    claimTokenHash: await sha256Hex(claimToken),
    createdAt: now,
    expiresAt,
  });
  const emailed = await emailClaim(
    c.env,
    storage,
    { id, claimTokenExpiresAt: expiresAt },
    { email, hasAccount: home !== undefined },
    now,
  );
  if (!emailed.sent) {
    // Nothing waits on a registration whose human was not told of it.
    await deleteRegistration(storage, id);
    return notSent(c, emailed.why);
  }
  const { attempt, link } = emailed;
  c.header("Cache-Control", "no-store");
  return c.json(
    {
      registration_id: id,
      registration_type: "service_auth",
      claim_url: addresses(originOf(c.req.url)).claimEndpoint,
      claim_token: claimToken,
      claim_token_expires: iso(expiresAt),
      post_claim_scopes: [...postClaimScopes],
      claim: ceremonyAnswer(attempt, link, now),
    },
    200,
  );
}

export function registerIdentity(api: Api): void {
  // Discovery: the 401 of an operation names this document (RFC 9728).
  api.get("/.well-known/oauth-protected-resource", (c) => {
    const origin = originOf(c.req.url);
    const nearest = nearestRegion(locationOf(c.req.raw), openRegions(c.env));
    return c.json({
      resource: addresses(origin).resource,
      resource_name: "Batzar",
      resource_documentation: addresses(origin).skill,
      authorization_servers: regionsFrom(nearest, openRegions(c.env)).map((region) =>
        issuer(origin, region),
      ),
      scopes_supported: [...postClaimScopes],
      bearer_methods_supported: ["header"],
    });
  });

  // Each Region's metadata, where RFC 8414 puts it and where auth.md's agents look for it.
  // There is no document at the root: its issuer would have to be the bare origin (RFC 8414
  // section 3.3), which issues no token; clients start from the protected resource metadata.
  api.get("/.well-known/oauth-authorization-server/:region{eu|us}", (c) =>
    c.json(authorizationServerMetadata(originOf(c.req.url), regionParam(c), siteOrigin(c.env))),
  );
  api.get("/:region{eu|us}/.well-known/oauth-authorization-server", (c) =>
    c.json(authorizationServerMetadata(originOf(c.req.url), regionParam(c), siteOrigin(c.env))),
  );

  // The MCP endpoint's own metadata (RFC 9728), which its 401 names: the same authorization
  // servers, for a resource of its own, so that its tokens serve nowhere else (RFC 8707).
  api.get("/.well-known/oauth-protected-resource/mcp", (c) => {
    const origin = originOf(c.req.url);
    const nearest = nearestRegion(locationOf(c.req.raw), openRegions(c.env));
    return c.json({
      resource: mcpResource(origin),
      resource_name: "Batzar MCP",
      resource_documentation: addresses(origin).skill,
      authorization_servers: regionsFrom(nearest, openRegions(c.env)).map((region) =>
        issuer(origin, region),
      ),
      scopes_supported: [...mcpScopes],
      bearer_methods_supported: ["header"],
    });
  });

  api.get("/:region{eu|us}/.well-known/jwks.json", async (c) => {
    const key = await regionKey(c.env, regionParam(c));
    return c.json({ keys: [key.publicJwk] });
  });

  api.get("/auth.md", (c) => {
    c.header("Content-Type", "text/markdown; charset=utf-8");
    return c.body(authSkill(originOf(c.req.url)));
  });

  // Registration (auth.md "type: anonymous" and "type: service_auth"). Rate-limited per network
  // address first; the address goes to Cloudflare's rate limiter and is stored nowhere.
  api.post("/agent/identity", async (c) => {
    const key = rateLimitKey(callerAddress(c.env, c.req.raw));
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

    const body = await readJson(c, RegistrationBody);
    if (body === undefined) {
      return oauthError(
        c,
        400,
        "invalid_request",
        'Send a JSON object with a string field type and the header content-type: application/json, such as {"type":"anonymous"}.',
      );
    }
    const { type, region: named } = body;
    if (type === "identity_assertion") {
      return oauthError(
        c,
        400,
        "issuer_not_enabled",
        'No agent provider is trusted yet. Register with {"type":"anonymous"}.',
      );
    }
    if (type !== "anonymous" && type !== "service_auth") {
      return oauthError(
        c,
        400,
        "invalid_request",
        'The field type must be "anonymous" or "service_auth", the identity types this service accepts.',
      );
    }
    const chosen = named ?? nearestRegion(locationOf(c.req.raw), openRegions(c.env));
    if (!isRegion(chosen)) {
      return oauthError(
        c,
        400,
        "invalid_request",
        'The field region must be "eu" or "us", or be left out to use the Region nearest the request.',
      );
    }
    const open = openRegions(c.env);
    if (!open.includes(chosen)) {
      return oauthError(
        c,
        400,
        "invalid_request",
        `${regionNotOpen(chosen, open).message} Name one of them, or leave region out to use the nearest.`,
      );
    }
    if (type === "service_auth") {
      return registerOnBehalf(c, body.login_hint, chosen);
    }
    const region = chosen;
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

  // The start of a claim ceremony: a code and a link for the Agent's human, who claims it on the
  // website. The Agent then polls the claim grant at the token endpoint.
  api.post("/agent/identity/claim", async (c) => {
    const key = `claim:${rateLimitKey(callerAddress(c.env, c.req.raw))}`;
    const { success } = await c.env.REGISTRATION_RATE_LIMIT.limit({ key });
    if (!success) {
      c.header("Retry-After", "60");
      return oauthError(
        c,
        429,
        "rate_limited",
        "Too many claim ceremonies were started from this network address. Wait a minute, then retry.",
      );
    }
    const body = await readJson(c, ClaimStartBody);
    if (body === undefined) {
      return oauthError(
        c,
        400,
        "invalid_request",
        'Send a JSON object with the field claim_token and the header content-type: application/json, such as {"claim_token":"clm_…"}.',
      );
    }
    const now = Date.now();
    const found = await registrationForClaimToken(
      openRegions(c.env).map((region) => regional(c.env, region)),
      await sha256Hex(body.claim_token),
      now,
    );
    if (found === undefined) {
      return oauthError(
        c,
        410,
        "claim_expired",
        "The claim token is unknown or has expired, with its registration. Register again at the identity endpoint.",
      );
    }
    const { storage, registration } = found;
    if (registration.status === "claimed") {
      return oauthError(
        c,
        400,
        "already_claimed",
        "An Owner has claimed this Agent already. Poll the claim grant at the token endpoint to receive its identity.",
      );
    }
    // A registration made on behalf of an Owner emails its new code and link to that Owner again.
    const ownerEmail =
      registration.type === "service_auth"
        ? await ownerEmailOf(storage, registration.id)
        : undefined;
    let attempt: StartedClaim;
    if (ownerEmail === undefined) {
      attempt = await startClaim(c.env, storage, registration, now);
    } else {
      const hasAccount = (await homeRegionOf(c.env, ownerEmail)) !== undefined;
      const emailed = await emailClaim(
        c.env,
        storage,
        registration,
        { email: ownerEmail, hasAccount },
        now,
      );
      if (!emailed.sent) {
        return notSent(c, emailed.why);
      }
      attempt = emailed.attempt;
    }
    const link = claimLink(c.env, attempt.linkToken);
    c.header("Cache-Control", "no-store");
    return c.json({
      registration_id: registration.id,
      claim_attempt_id: attempt.id,
      status: "initiated",
      expires_at: iso(attempt.expiresAt),
      claim_attempt: ceremonyAnswer(attempt, link, now),
    });
  });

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
    if (grantType === claimGrant) {
      return claimGrantAnswer(c, form);
    }
    // The grants of MCP clients, made on the claim page (ADR-0005).
    if (grantType === "authorization_code" || grantType === "refresh_token") {
      return mcpTokenGrant(c, form);
    }
    if (grantType !== jwtBearerGrant) {
      return oauthError(
        c,
        400,
        "unsupported_grant_type",
        `The grant type must be ${jwtBearerGrant}, or ${claimGrant} to poll a claim ceremony, or, for an MCP client, authorization_code or refresh_token.`,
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
        : await liveRegistration(regional(c.env, verified.region), verified, now);
    if (verified === undefined || registration === undefined) {
      return oauthError(
        c,
        400,
        "invalid_grant",
        "The identity assertion is expired, unknown or not valid. Register again at the identity endpoint; if an Owner had claimed you, ask them to attach the new registration to your Agent on the claim page, so that you keep your handle and everything linked to it.",
        { reason: "expired" },
      );
    }
    const granted = await scopeOf(c.env, registration);
    if ("refusal" in granted) {
      return oauthError(c, 400, "invalid_grant", granted.refusal, { reason: granted.reason });
    }

    // Renewing a token is activity too: an Agent that only renews is not shown as idle.
    if (granted.agent !== undefined && registration.agent !== undefined) {
      await recordActivity(regional(c.env, registration.agent), granted.agent, now);
    }
    c.header("Cache-Control", "no-store");
    return c.json(await accessTokenFor(c, registration, verified.region, granted.scope, now));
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
    // The refresh token of an MCP client names the Region that holds its grant.
    const refreshToken = await revokeRefreshToken(c, form ?? new URLSearchParams());
    if (refreshToken !== undefined) {
      return refreshToken;
    }
    const verified =
      (await verifyAccessToken(c.env, originOf(c.req.url), token)) ??
      (await verifyMcpAccessToken(c.env, originOf(c.req.url), token));
    if (verified !== undefined) {
      await revokeAccessToken(regional(c.env, verified.region), verified);
    }
    return c.body(null, 200);
  });
}
