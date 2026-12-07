import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../../app.ts";
import { Directory, isPublishedIdentifier } from "../../directory.ts";
import { newId } from "../../ids.ts";
import { ownerAuth, siteOrigin } from "../../owners/auth.ts";
import { currentOwner } from "../../owners/routes.ts";
import { isRegion, regional, regions } from "../../regions.ts";
import type { Located, Region } from "../../regions.ts";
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
import { locationOf, nearestRegion } from "../nearest.ts";
import { agentsPerOwner, claimedLifetimeMs, mcpScopes } from "../policy.ts";
import { rateLimitKey } from "../rate-limit.ts";
import { createOAuthRegistration, deleteRegistration } from "../registrations.ts";
import { tokenScope } from "../scope.ts";
import { dropChoice, holdChoice } from "./consent-choice.ts";
import { apiOrigin, regionOfGrantToken } from "./plugins.ts";

/**
 * The OAuth endpoints of the MCP door (ADR-0005, ADR-0011), around Better Auth's.
 *
 * Each Region is an authorization server with its own issuer, but an Owner's grant can only be
 * made in their Home Region, where their account and session are, and a client chooses a Region
 * before anyone knows who will sign in. So the endpoints are shared, as they are for auth.md:
 *
 * - `GET /auth/<region>/oauth2/authorize`, on the website's origin, signs the Owner in if needed,
 *   then hands the request to their Home Region's instance, which sends the browser to the claim
 *   page. The Region the client chose travels in the signed request as `batzar_issuer`, so that
 *   the answer names the issuer the client expects (RFC 9207).
 * - `GET /auth/claim/client` tells the claim page about the client and what the Owner can choose;
 *   `POST /auth/claim/client` makes the registration for the Agent created or attached, consents,
 *   and answers where to send the browser; `POST /auth/claim/client/refuse` refuses.
 * - The token endpoint passes the authorization code and refresh token grants to the Region that
 *   holds the grant, which both name in a prefix (`eu.`, `us.`); the revocation endpoint does the
 *   same for refresh tokens.
 * - `POST /oauth2/register` registers a client dynamically (RFC 7591), rate-limited per network
 *   address, in every Region under the same identifier.
 */
type OAuthContext = Context<ApiEnv>;

/** The Region of a grant, as the prefix of its authorization code or refresh token. */
function prefixed(region: Region, value: string): string {
  return `${region}.${value}`;
}

/** The query Better Auth signed for the consent page, without its leading `?`. */
const OAuthQuery = z.string().min(1).max(8192);

const Consent = ScopeChoice.extend({
  oauth_query: OAuthQuery,
  handle: z.string().max(64).optional(),
  agent_id: z.string().max(64).optional(),
}).refine((body) => (body.handle === undefined) !== (body.agent_id === undefined));

const Refusal = z.object({ oauth_query: OAuthQuery });

/** The Region whose issuer the client chose, as the signed query carries it. */
function chosenRegion(oauthQuery: string, fallback: Region): Region {
  const named = new URLSearchParams(oauthQuery).get("batzar_issuer");
  return isRegion(named) ? named : fallback;
}

/**
 * The address the browser goes back to the client with: the code prefixed by the Region that
 * holds the grant, and the issuer the client chose, which it checks (RFC 9207).
 */
function towardsClient(env: Cloudflare.Env, url: string, holder: Region, chosen: Region): string {
  if (!URL.canParse(url)) {
    return url;
  }
  const target = new URL(url);
  const code = target.searchParams.get("code");
  if (code !== null) {
    target.searchParams.set("code", prefixed(holder, code));
  }
  if (target.searchParams.has("iss")) {
    target.searchParams.set("iss", issuer(apiOrigin(env), chosen));
  }
  return target.toString();
}

/** A request to an operation of a Region's Better Auth instance, as the browser would send it. */
function toInstance(
  c: OAuthContext,
  region: Region,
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
  const url = `${siteOrigin(c.env)}/auth/${region}/${path}${init.search ?? ""}`;
  return ownerAuth(c.env, region).handler(new Request(url, { method: init.method, headers, body }));
}

/** A token endpoint's answer, never cached. */
function noStore(response: Response): Response {
  const answer = new Response(response.body, response);
  answer.headers.set("Cache-Control", "no-store");
  answer.headers.delete("Set-Cookie");
  return answer;
}

/**
 * The authorization code and refresh token grants of the shared token endpoint, called by
 * `routes.ts` for those grant types: passed to the Region the code or token names.
 */
export async function mcpTokenGrant(c: OAuthContext, form: URLSearchParams): Promise<Response> {
  const grantType = form.get("grant_type");
  const value = form.get(grantType === "refresh_token" ? "refresh_token" : "code") ?? "";
  const region = regionOfGrantToken(value);
  if (region === undefined) {
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        error: "invalid_grant",
        error_description:
          grantType === "refresh_token"
            ? "The refresh token is not valid. Connect the client again."
            : "The authorization code is not valid. Start the authorization again.",
      },
      400,
    );
  }
  const forwarded = new URLSearchParams(form);
  if (grantType === "authorization_code") {
    // Better Auth knows the code without its Region; the refresh token keeps it (`plugins.ts`).
    forwarded.set("code", value.slice(region.length + 1));
  }
  return noStore(await toInstance(c, region, "oauth2/token", { method: "POST", form: forwarded }));
}

/** Revokes a refresh token of an MCP client (RFC 7009), in the Region that holds its grant. */
export async function revokeRefreshToken(
  c: OAuthContext,
  form: URLSearchParams,
): Promise<Response | undefined> {
  const region = regionOfGrantToken(form.get("token") ?? "");
  if (region === undefined) {
    return undefined;
  }
  const answer = await toInstance(c, region, "oauth2/revoke", { method: "POST", form });
  return noStore(answer);
}

/** A row of the OAuth tables as D1 returns it: text, numbers and nulls only. */
type StoredRow = Readonly<Record<string, string | number | null>>;

/**
 * Copies a client registered dynamically in one Region to the others, with the resources it is
 * linked to: it registered before anyone knew which Region would hold its grant.
 */
async function copyClient(env: Cloudflare.Env, from: Region, clientId: string): Promise<void> {
  const source = regional(env, from).accounts;
  const read = async (sql: string, value: string) =>
    (await source.prepare(sql).bind(value).all<StoredRow>()).results;
  const client = await read("SELECT * FROM oauth_clients WHERE client_id = ?1", clientId);
  const links = await read("SELECT * FROM oauth_client_resources WHERE client_id = ?1", clientId);
  const resources = await read(
    "SELECT * FROM oauth_resources WHERE identifier IN (SELECT resource_id FROM oauth_client_resources WHERE client_id = ?1)",
    clientId,
  );
  for (const region of regions.filter((other) => other !== from)) {
    const target = regional(env, region).accounts;
    const insert = (table: string, row: StoredRow) => {
      const names = Object.keys(row);
      return target
        .prepare(
          `INSERT OR IGNORE INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, at) => `?${at + 1}`).join(", ")})`,
        )
        .bind(...names.map((name) => row[name] ?? null));
    };
    await target.batch([
      ...resources.map((row) => insert("oauth_resources", row)),
      ...client.map((row) => insert("oauth_clients", row)),
      ...links.map((row) => insert("oauth_client_resources", row)),
    ]);
  }
}

/** The signed-in Owner of a consent, and the Region of the client's choice. */
async function consenting(c: OAuthContext, oauthQuery: string) {
  const signedIn = await ownerOfChange(c);
  if (!signedIn.ok) {
    return signedIn;
  }
  return {
    ok: true as const,
    owner: signedIn.value,
    chosen: chosenRegion(oauthQuery, signedIn.value.region),
  };
}

/** Better Auth's answer to a consent, as the address to send the browser to, or a failure. */
async function consentAnswer(
  c: OAuthContext,
  answer: Response,
  owner: Owner,
  chosen: Region,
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
  return { ok: true, url: towardsClient(c.env, parsed.data.url, owner.region, chosen) };
}

/**
 * Consents for a new Agent, created with `handle`, and the grant's registration claimed for it.
 * Each step that fails undoes the ones before it.
 */
async function consentForNewAgent(
  c: OAuthContext,
  body: z.infer<typeof Consent>,
  owner: Owner,
  chosen: Region,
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
  const home = regional(c.env, owner.region);
  if ((await countAgents(home, owner.ownerId)) >= agentsPerOwner) {
    return agentLimitReached(c);
  }
  const directory = new Directory(c.env);
  if ((await directory.resolve({ kind: "agent_handle", value: handle })) !== undefined) {
    return handleTaken(c, handle);
  }
  const now = Date.now();
  const agent = { id: newId("agt", now), region: owner.region } satisfies Located;
  const registrationId = newId("reg", now);
  const consented = await consent(c, body, owner, chosen, registrationId, asked.value);
  if (!consented.ok) {
    return consented.refusal;
  }
  await directory.record(agent);
  if (!(await directory.publish({ kind: "agent_handle", value: handle }, agent.id))) {
    await directory.withdraw({ kind: "agent_handle", value: handle }, agent.id);
    return handleTaken(c, handle);
  }
  const done = { agent: false, registration: false };
  const undo = async (): Promise<void> => {
    if (done.registration) {
      await deleteRegistration(home, registrationId);
    }
    if (done.agent) {
      await forgetAgent(home, agent);
    }
    await directory.withdraw({ kind: "agent_handle", value: handle }, agent.id);
  };
  try {
    done.agent = await createAgent(home, {
      id: agent.id,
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
      agent,
      createdAt: now,
      expiresAt: now + claimedLifetimeMs,
    });
    done.registration = true;
  } catch (error) {
    await undo();
    throw error;
  }
  c.header("Cache-Control", "no-store");
  return c.json({ redirect_to: consented.url, agent_id: agent.id, handle, attached: false });
}

/**
 * Consents for one of the Owner's Agents: the grant's registration is attached to it, and the
 * registration before it stops working (ADR-0005). Each step that fails undoes the ones before it.
 */
async function consentForAgent(
  c: OAuthContext,
  body: z.infer<typeof Consent> & { agent_id: string },
  owner: Owner,
  chosen: Region,
): Promise<Response> {
  const asked = await checkScope(c, owner, body);
  if (!asked.ok) {
    return asked.refusal;
  }
  const home = regional(c.env, owner.region);
  const target = await activeAgent(c.env, { id: body.agent_id, region: owner.region });
  if (target === undefined || target.ownerId !== owner.ownerId) {
    return agentNotFound(c);
  }
  const now = Date.now();
  const registrationId = newId("reg", now);
  const consented = await consent(c, body, owner, chosen, registrationId, asked.value);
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
      agent: { id: target.id, region: owner.region },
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
  chosen: Region,
  registrationId: string,
  scope: Parameters<typeof tokenScope>[0],
) {
  const home = regional(c.env, owner.region);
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
    const answer = await toInstance(c, owner.region, "oauth2/consent", {
      method: "POST",
      json: {
        accept: true,
        oauth_query: body.oauth_query,
        scope: ["offline_access", ...tokenScope(scope)].join(" "),
      },
    });
    return await consentAnswer(c, answer, owner, chosen);
  } finally {
    await dropChoice(home, owner.ownerId, registrationId);
  }
}

export function registerOAuth(api: Api): void {
  // The authorization endpoint of each Region's metadata, on the website's origin.
  api.get("/auth/:region{eu|us}/oauth2/authorize", async (c) => {
    const chosen = c.req.param("region");
    if (!isRegion(chosen)) {
      return c.notFound();
    }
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
    query.set("batzar_issuer", chosen);
    const answer = await toInstance(c, owner.region, "oauth2/authorize", {
      method: "GET",
      search: `?${query.toString()}`,
    });
    const location = answer.headers.get("location");
    const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    for (const cookie of owner.setCookies) {
      headers.append("Set-Cookie", cookie);
    }
    if (location !== null && answer.status >= 300 && answer.status < 400) {
      headers.set("Location", towardsClient(c.env, location, owner.region, chosen));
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
    const client = await regional(c.env, owner.region)
      .accounts.prepare(
        "SELECT client_id, name, uri, icon FROM oauth_clients WHERE client_id = ?1 AND (disabled IS NULL OR disabled = 0)",
      )
      .bind(clientId)
      .first<{ client_id: string; name: string | null; uri: string | null; icon: string | null }>();
    const redirect = query.get("redirect_uri");
    if (client === null || redirect === null || !URL.canParse(redirect) || !query.has("sig")) {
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
        id: client.client_id,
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
    const signedIn = await consenting(c, body.oauth_query);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const { owner, chosen } = signedIn;
    return body.agent_id === undefined
      ? consentForNewAgent(c, body, owner, chosen)
      : consentForAgent(c, { ...body, agent_id: body.agent_id }, owner, chosen);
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
    const signedIn = await consenting(c, body.oauth_query);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const answer = await toInstance(c, signedIn.owner.region, "oauth2/consent", {
      method: "POST",
      json: { accept: false, oauth_query: body.oauth_query },
    });
    const refused = await consentAnswer(c, answer, signedIn.owner, signedIn.chosen);
    if (!refused.ok) {
      return refused.refusal;
    }
    c.header("Cache-Control", "no-store");
    return c.json({ redirect_to: refused.url, refused: true });
  });

  // Dynamic client registration, for the clients that cannot publish a metadata document.
  api.post("/oauth2/register", async (c) => {
    const key = `client:${rateLimitKey(c.req.header("cf-connecting-ip"))}`;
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
    const region = nearestRegion(locationOf(c.req.raw));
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
    const answer = await toInstance(c, region, "oauth2/register", { method: "POST", json: body });
    if (answer.ok) {
      const registered = z.object({ client_id: z.string() }).safeParse(await answer.clone().json());
      if (registered.success) {
        await copyClient(c.env, region, registered.data.client_id);
      }
    }
    return noStore(answer);
  });
}
