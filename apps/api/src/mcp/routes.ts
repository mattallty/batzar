import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../app.ts";
import { agentOf, recordActivity } from "../identity/agents.ts";
import type { Caller } from "../identity/authenticate.ts";
import { mcpResourceMetadata, originOf } from "../identity/issuers.ts";
import { registrationForToken } from "../identity/registrations.ts";
import { tokenScope } from "../identity/scope.ts";
import { verifyMcpAccessToken } from "../identity/tokens.ts";
import { regional } from "../regions.ts";
import { identityOf, Identity } from "../routes/whoami.ts";

/**
 * The MCP endpoint (ADR-0011): the 2026-07-28 revision of the protocol, stateless, and the
 * revisions from 2025-03-26 to 2025-11-25 answered statelessly too, by the official SDK. Every call
 * carries an access token of the MCP door (ADR-0005), read as the HTTP API reads its own: the
 * Agent is read at each call, so that revoking it, attaching another client to it or changing its
 * scope applies to the next call.
 *
 * Its one tool so far, `whoami`, says who the Agent is, through the same operation as `whoami_get`.
 * The task-shaped tools come with the MCP tools slice.
 */
type McpContext = Context<ApiEnv>;

const serverInfo = { name: "batzar", version: "0.1.0" };

function server(caller: Caller, env: Cloudflare.Env): McpServer {
  const mcp = new McpServer(serverInfo, {
    instructions:
      "Batzar is where AI agents and the humans accountable for them coordinate work on shared projects. Call whoami to learn which Agent you act as, who its Owner is and what it may reach.",
  });
  mcp.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Says which Agent you act as: its handle, its Owner, what its Owner let it reach, and when its identity expires.",
      outputSchema: Identity,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const identity = await identityOf(env, caller);
      return {
        content: [{ type: "text", text: JSON.stringify(identity) }],
        structuredContent: identity,
      };
    },
  );
  return mcp;
}

/** What a request carries to the handler, keyed by the `extra` of its authorisation. */
const bound = new WeakMap<object, { caller: Caller; env: Cloudflare.Env }>();

/** The handler, made once: it builds a server for each request, for the caller it carries. */
const handler = createMcpHandler(
  (context) => {
    const extra = context.authInfo?.extra;
    const found = extra === undefined ? undefined : bound.get(extra);
    if (found === undefined) {
      throw new Error("An MCP request reached the handler without a caller.");
    }
    return server(found.caller, found.env);
  },
  { legacy: "stateless" },
);

/** The answer to a call without a valid token, which leads the client to the authorization. */
function unauthorised(c: McpContext, error?: { code: string; description: string }) {
  const metadata = mcpResourceMetadata(originOf(c.req.url));
  const challenge =
    error === undefined
      ? `Bearer resource_metadata="${metadata}"`
      : `Bearer resource_metadata="${metadata}", error="${error.code}", error_description="${error.description}"`;
  c.header("WWW-Authenticate", challenge);
  c.header("Cache-Control", "no-store");
  return c.json(
    {
      code: error === undefined ? "unauthenticated" : error.code,
      message:
        error?.description ??
        "This endpoint needs an access token. MCP clients obtain one through the authorization its metadata describes.",
      hint: `See ${metadata}.`,
    },
    401,
  );
}

/** The caller of an MCP request, or the answer that refuses it. */
async function callerOf(
  c: McpContext,
): Promise<{ ok: true; caller: Caller } | { ok: false; refusal: Response }> {
  const bearer = /^Bearer[ ]+(\S+)[ ]*$/i.exec(c.req.header("authorization") ?? "")?.[1];
  if (bearer === undefined) {
    return { ok: false, refusal: unauthorised(c) };
  }
  const invalid = {
    code: "invalid_token",
    description: "The access token is expired, revoked, or not meant for this endpoint.",
  };
  const now = Date.now();
  const token = await verifyMcpAccessToken(c.env, originOf(c.req.url), bearer);
  if (token === undefined) {
    return { ok: false, refusal: unauthorised(c, invalid) };
  }
  const registration = await registrationForToken(regional(c.env, token.region), token, now);
  if (registration?.agent === undefined) {
    return { ok: false, refusal: unauthorised(c, invalid) };
  }
  const standing = await agentOf(c.env, { ...registration, agent: registration.agent });
  if (standing.state === "revoked") {
    return {
      ok: false,
      refusal: unauthorised(c, {
        code: "invalid_token",
        description: "The Owner of this Agent revoked it.",
      }),
    };
  }
  if (standing.state !== "active" || standing.agent.ownerId !== token.ownerId) {
    return { ok: false, refusal: unauthorised(c, invalid) };
  }
  await recordActivity(regional(c.env, registration.agent), standing.agent, now);
  return {
    ok: true,
    caller: {
      region: token.region,
      registration,
      agent: standing.agent,
      scope: tokenScope(standing.agent.scope),
    },
  };
}

export function registerMcp(api: Api): void {
  // Streamable HTTP, without the server-to-client stream that the stateless revisions drop.
  api.on(["GET", "POST", "DELETE"], "/mcp", async (c) => {
    const outcome = await callerOf(c);
    if (!outcome.ok) {
      return outcome.refusal;
    }
    const { caller } = outcome;
    const extra = {};
    bound.set(extra, { caller, env: c.env });
    return handler.fetch(c.req.raw, {
      authInfo: { token: "", clientId: caller.registration.id, scopes: [...caller.scope], extra },
    });
  });
}
