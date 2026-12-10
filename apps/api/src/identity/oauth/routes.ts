import { callerAddress } from "../../caller-address.ts";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../../app.ts";
import { Directory, isPublishedIdentifier } from "../../directory.ts";
import { newId } from "../../ids.ts";
import { basePath, ownerAuth, siteOrigin } from "../../owners/auth.ts";
import { currentOwner } from "../../owners/routes.ts";
import {
  activeAgent,
  attachRegistration,
  countAgents,
  createAgent,
  detachRegistration,
  forgetAgent,
} from "../agents.ts";
import type { Attachment } from "../agents.ts";
import {
  agentLimitReached,
  agentNotFound,
  checkScope,
  failure,
  handleTaken,
  ownerChoices,
  ownerOfChange,
  readJson,
  ScopeChoice,
} from "../claim-page.ts";
import type { Owner } from "../claim-page.ts";
import { issuer } from "../issuers.ts";
import { agentsPerOwner, claimedLifetimeMs, mcpScopes } from "../policy.ts";
import { rateLimitKey } from "../rate-limit.ts";
import { createOAuthRegistration, deleteRegistration } from "../registrations.ts";
import { tokenScope } from "../scope.ts";
import { dropChoice, holdChoice } from "./consent-choice.ts";
import { apiOrigin } from "./plugins.ts";
import type { Env } from "../../env.ts";

/**
 * The OAuth endpoints of the MCP door (ADR-0005, ADR-0011), around Better Auth's.
 *
 * - `GET /auth/oauth2/authorize`, on the website's origin, signs the Owner in if needed, then
 *   hands the request to Better Auth, which sends the browser to the claim page.
 * - `GET /auth/claim/client` tells the claim page about the client and what the Owner can choose;
 *   `POST /auth/claim/client` makes the registration for the Agent created or attached, consents,
 *   and answers where to send the browser; `POST /auth/claim/client/refuse` refuses.
 * - The token endpoint passes the authorization code and refresh token grants to Better Auth; the
 *   revocation endpoint does the same for refresh tokens.
 * - `POST /oauth2/register` registers a client dynamically (RFC 7591), rate-limited per network
 *   address.
 */
type OAuthContext = Context<ApiEnv>;

/** The query Better Auth signed for the consent page, without its leading `?`. */
const OAuthQuery = z.string().min(1).max(8192);

const Consent = ScopeChoice.extend({
  oauth_query: OAuthQuery,
  handle: z.string().max(64).optional(),
  agent_id: z.string().max(64).optional(),
}).refine((body) => (body.handle === undefined) !== (body.agent_id === undefined));

const Refusal = z.object({ oauth_query: OAuthQuery });

/**
 * The address the browser goes back to the client with, naming the API's issuer, which the
 * client checks (RFC 9207).
 */
function towardsClient(env: Env, url: string): string {
  if (!URL.canParse(url)) {
    return url;
  }
  const target = new URL(url);
  if (target.searchParams.has("iss")) {
    target.searchParams.set("iss", issuer(apiOrigin(env)));
  }
  return target.toString();
}

/** A request to an operation of Better Auth, as the browser would send it. */
function toInstance(
  c: OAuthContext,
  path: string,
  init: { method: "GET" | "POST"; search?: string; json?: unknown; form?: URLSearchParams },
): Promise<Response> {
  const headers = new Headers();
  for (const name of ["cookie", "origin", "user-agent"]) {
    const value = c.req.header(name);
    if (value !== undefined) {
      headers.set(name, value);
    }
  }
  let body: string | undefined;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  } else if (init.form !== undefined) {
    headers.set("content-type", "application/x-www-form-urlencoded");
    body = init.form.toString();
  }
  const url = `${siteOrigin(c.env)}${basePath}/${path}${init.search ?? ""}`;
  return ownerAuth(c.env).handler(new Request(url, { method: init.method, headers, body }));
}

/** A token endpoint's answer, never cached. */
function noStore(response: Response): Response {
  const answer = new Response(response.body, response);
  answer.headers.set("Cache-Control", "no-store");
  answer.headers.delete("Set-Cookie");
  return answer;
}

/**
 * The authorization code and refresh token grants of the token endpoint, called by `routes.ts`
 * for those grant types: passed to Better Auth.
 */
export async function mcpTokenGrant(c: OAuthContext, form: URLSearchParams): Promise<Response> {
  return noStore(await toInstance(c, "oauth2/token", { method: "POST", form }));
}

/** Revokes a refresh token of an MCP client (RFC 7009). */
export async function revokeRefreshToken(
  c: OAuthContext,
  form: URLSearchParams,
): Promise<Response> {
  return noStore(await toInstance(c, "oauth2/revoke", { method: "POST", form }));
}

/** Better Auth's answer to a consent, as the address to send the browser to, or a failure. */
async function consentAnswer(
  c: OAuthContext,
  answer: Response,
): Promise<{ ok: true; url: string } | { ok: false; refusal: Response }> {
  const body: unknown = await answer.json().catch(() => null);
  const parsed = z.object({ url: z.string() }).safeParse(body);
  if (!answer.ok || !parsed.success) {
    return {
      ok: false,
      refusal: failure(
        c,
        400,
        "authorization_expired",
        "This authorisation request has expired, or is not valid.",
        "Go back to the client and connect it again.",
      ),
    };
  }
  return { ok: true, url: towardsClient(c.env, parsed.data.url) };
}

/**
 * Consents for a new Agent, created with `handle`, and the grant's registration claimed for it.
 * Each step that fails undoes the ones before it.
 */
async function consentForNewAgent(
  c: OAuthContext,
  body: z.infer<typeof Consent>,
  owner: Owner,
): Promise<Response> {
  const handle = (body.handle ?? "").trim().toLowerCase();
  if (!isPublishedIdentifier(handle)) {
    return failure(
      c,
      400,
      "invalid_handle",
      "A handle holds lowercase letters, digits and inner hyphens, at most 30 characters.",
      "Choose a handle such as build-bot or ada-reviewer-2.",
    );
  }
  const asked = await checkScope(c, owner, body);
  if (!asked.ok) {
    return asked.refusal;
  }
  const home = c.env.STORES;
  if ((await countAgents(home, owner.ownerId)) >= agentsPerOwner) {
    return agentLimitReached(c);
  }
  const directory = new Directory(c.env);
  if (await directory.handleTaken(handle)) {
    return handleTaken(c, handle);
  }
  const now = Date.now();
  const agentId = newId("agt", now);
  const registrationId = newId("reg", now);
  const consented = await consent(c, body, owner, registrationId, asked.value);
  if (!consented.ok) {
    return consented.refusal;
  }
  await directory.record(agentId);
  if (!(await directory.publish({ kind: "agent_handle", value: handle }, agentId))) {
    await directory.withdraw({ kind: "agent_handle", value: handle }, agentId);
    return handleTaken(c, handle);
  }
  const done = { agent: false, registration: false };
  const undo = async (): Promise<void> => {
    if (done.registration) {
      await deleteRegistration(home, registrationId);
    }
    if (done.agent) {
      await forgetAgent(home, agentId);
    }
    await directory.withdraw({ kind: "agent_handle", value: handle }, agentId);
  };
  try {
    done.agent = await createAgent(home, {
      id: agentId,
      ownerId: owner.ownerId,
      handle,
      scope: asked.value,
      registrationId,
      identityExpiresAt: now + claimedLifetimeMs,
      createdAt: now,
    });
    if (!done.agent) {
      await undo();
      return agentLimitReached(c);
    }
    await createOAuthRegistration(home, {
      id: registrationId,
      agentId,
      createdAt: now,
      expiresAt: now + claimedLifetimeMs,
    });
    done.registration = true;
  } catch (error) {
    await undo();
    throw error;
  }
  c.header("Cache-Control", "no-store");
  return c.json({ redirect_to: consented.url, agent_id: agentId, handle, attached: false });
}

/**
 * Consents for one of the Owner's Agents: the grant's registration is attached to it, and the
 * registration before it stops working (ADR-0005). Each step that fails undoes the ones before it.
 */
async function consentForAgent(
  c: OAuthContext,
  body: z.infer<typeof Consent> & { agent_id: string },
  owner: Owner,
): Promise<Response> {
  const asked = await checkScope(c, owner, body);
  if (!asked.ok) {
    return asked.refusal;
  }
  const home = c.env.STORES;
  const target = await activeAgent(c.env, body.agent_id);
  if (target === undefined || target.ownerId !== owner.ownerId) {
    return agentNotFound(c);
  }
  const now = Date.now();
  const registrationId = newId("reg", now);
  const consented = await consent(c, body, owner, registrationId, asked.value);
  if (!consented.ok) {
    return consented.refusal;
  }
  const done = { registration: false, previous: undefined as Attachment | undefined };
  const undo = async (): Promise<void> => {
    if (done.previous !== undefined) {
      await detachRegistration(home, target.id, registrationId, done.previous);
    }
    if (done.registration) {
      await deleteRegistration(home, registrationId);
    }
  };
  try {
    await createOAuthRegistration(home, {
      id: registrationId,
      agentId: target.id,
      createdAt: now,
      expiresAt: now + claimedLifetimeMs,
    });
    done.registration = true;
    done.previous = await attachRegistration(home, target, {
      registrationId,
      identityExpiresAt: now + claimedLifetimeMs,
      scope: asked.value,
    });
    if (done.previous === undefined) {
      await undo();
      return agentNotFound(c);
    }
  } catch (error) {
    await undo();
    throw error;
  }
  c.header("Cache-Control", "no-store");
  return c.json({
    redirect_to: consented.url,
    agent_id: target.id,
    handle: target.handle,
    attached: true,
  });
}

/**
 * Better Auth's consent for the registration `registrationId`, which it ties to the grant: the
 * authorization code, then every token, names it. The code reaches nobody unless the registration
 * is then stored, so a failure after this leaves nothing usable behind.
 */
async function consent(
  c: OAuthContext,
  body: z.infer<typeof Consent>,
  owner: Owner,
  registrationId: string,
  scope: Parameters<typeof tokenScope>[0],
) {
  const home = c.env.STORES;
  if (!(await holdChoice(home, owner.ownerId, registrationId))) {
    return {
      ok: false as const,
      refusal: failure(
        c,
        409,
        "consent_in_progress",
        "Another of your consents to a client is being made at this moment.",
        "Wait a few seconds, then try again.",
      ),
    };
  }
  try {
    const answer = await toInstance(c, "oauth2/consent", {
      method: "POST",
      json: {
        accept: true,
        oauth_query: body.oauth_query,
        scope: ["offline_access", ...tokenScope(scope)].join(" "),
      },
    });
    return await consentAnswer(c, answer);
  } finally {
    await dropChoice(home, owner.ownerId, registrationId);
  }
}

export function registerOAuth(api: Api): void {
  // The authorization endpoint of the metadata, on the website's origin.
  api.get("/auth/oauth2/authorize", async (c) => {
    const url = new URL(c.req.url);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const owner = await currentOwner(c);
    if (owner === undefined) {
      const next = `${url.pathname}${url.search}`;
      return c.redirect(`${siteOrigin(c.env)}/sign-in?next=${encodeURIComponent(next)}`, 302);
    }
    // The scope is set on the claim page, whatever the client asked for; `offline_access` lets
    // the grant outlive the Owner's website session. The claim page is always shown.
    const query = new URLSearchParams(url.search);
    query.set("scope", mcpScopes.join(" "));
    query.set("prompt", "consent");
    const answer = await toInstance(c, "oauth2/authorize", {
      method: "GET",
      search: `?${query.toString()}`,
    });
    const location = answer.headers.get("location");
    const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    for (const cookie of owner.setCookies) {
      headers.append("Set-Cookie", cookie);
    }
    if (location !== null && answer.status >= 300 && answer.status < 400) {
      headers.set("Location", towardsClient(c.env, location));
      return new Response(null, { status: 302, headers });
    }
    // An error Better Auth could not send back to the client: shown as it is.
    return new Response(answer.body, { status: answer.status, headers: answer.headers });
  });

  // What the claim page shows for a client: who it says it is, and what the Owner can choose.
  api.get("/auth/claim/client", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const query = new URLSearchParams(new URL(c.req.url).search);
    const clientId = query.get("client_id") ?? "";
    const client = await c.env.STORES.accounts.oauth.client(clientId);
    const redirect = query.get("redirect_uri");
    if (client === undefined || redirect === null || !URL.canParse(redirect) || !query.has("sig")) {
      return failure(
        c,
        404,
        "authorization_not_found",
        "This page was not reached from a client asking to connect, or its request is not valid.",
        "Go back to the client and connect it again.",
      );
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      client: {
        id: client.clientId,
        name: client.name,
        uri: client.uri,
        // Where the browser goes back to: what the Owner should recognise.
        redirect_host: new URL(redirect).host,
      },
      ...(await ownerChoices(c.env, owner)),
    });
  });

  api.post("/auth/claim/client", async (c) => {
    const body = await readJson(c, Consent);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the fields oauth_query, workspaces, projects and public_write, and either handle, for a new Agent, or agent_id, to attach the client to one of your Agents.",
        'For example {"oauth_query":"…","handle":"chat-bot","workspaces":[],"projects":[],"public_write":false}.',
      );
    }
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    return body.agent_id === undefined
      ? consentForNewAgent(c, body, owner)
      : consentForAgent(c, { ...body, agent_id: body.agent_id }, owner);
  });

  api.post("/auth/claim/client/refuse", async (c) => {
    const body = await readJson(c, Refusal);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the field oauth_query.",
        'For example {"oauth_query":"…"}.',
      );
    }
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const answer = await toInstance(c, "oauth2/consent", {
      method: "POST",
      json: { accept: false, oauth_query: body.oauth_query },
    });
    const refused = await consentAnswer(c, answer);
    if (!refused.ok) {
      return refused.refusal;
    }
    c.header("Cache-Control", "no-store");
    return c.json({ redirect_to: refused.url, refused: true });
  });

  // Dynamic client registration, for the clients that cannot publish a metadata document.
  api.post("/oauth2/register", async (c) => {
    const key = `client:${rateLimitKey(callerAddress(c.env, c.req.raw))}`;
    const { success } = await c.env.REGISTRATION_RATE_LIMIT.limit({ key });
    if (!success) {
      c.header("Retry-After", "60");
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          error: "rate_limited",
          error_description:
            "Too many clients were registered from this network address. Wait a minute, then retry.",
        },
        429,
      );
    }
    const body: unknown = await c.req.json().catch(() => undefined);
    if (typeof body !== "object" || body === null) {
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          error: "invalid_client_metadata",
          error_description: "Send the client's metadata as a JSON object (RFC 7591).",
        },
        400,
      );
    }
    // Better Auth would post to a back-channel logout URI with a plain `fetch`, which checks the
    // name but not the addresses it resolves to (client-metadata.ts). No MCP client needs one.
    if ("backchannel_logout_uri" in body || "backchannel_logout_session_required" in body) {
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          error: "invalid_client_metadata",
          error_description: "This server does not support back-channel logout.",
        },
        400,
      );
    }
    return noStore(await toInstance(c, "oauth2/register", { method: "POST", json: body }));
  });
}
