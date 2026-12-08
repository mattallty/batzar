import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { expect } from "vite-plus/test";
import { z } from "zod";
import {
  api,
  freshAddress,
  freshHandle,
  fromAgent,
  fromSite,
  postFromSite,
  signUp,
} from "./ceremony.ts";
import type { SignedIn } from "./ceremony.ts";

// An Agent that takes part through MCP, as a client registered dynamically obtains it: the Owner
// signs in, consents on the claim page, and the client exchanges the code for an access token
// bound to the MCP endpoint (ADR-0005, ADR-0011).

export const resource = `${api}/mcp`;
const redirectUri = "http://127.0.0.1:33418/callback";

export type Revision = "2026-07-28" | "2025-11-25";
export const revisions: ReadonlyArray<Revision> = ["2026-07-28", "2025-11-25"];

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** An Agent of `owner` with an access token of the MCP door. */
export interface McpAgent {
  readonly accessToken: string;
  readonly agentId: string;
  readonly owner: SignedIn;
}

/** Registers a client, has a new Owner (or `owner`) consent for a new Agent, and returns it. */
export async function mcpAgent(owner?: SignedIn): Promise<McpAgent> {
  const signedIn = owner ?? { ...(await signUp("eu")), region: "eu" as const };
  const registered = await exports.default.fetch(`${api}/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
    body: JSON.stringify({
      client_name: "Tool Client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(registered.status).toBe(201);
  const { client_id: clientId } = z
    .object({ client_id: z.string() })
    .parse(await registered.json());

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "projects:read",
    state: "state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  });
  const authorised = await fromSite(`/auth/eu/oauth2/authorize?${query.toString()}`, {
    cookie: signedIn.cookie,
    origin: null,
    redirect: "manual",
  });
  expect(authorised.status).toBe(302);
  const oauthQuery = new URL(authorised.headers.get("location") ?? "", api).search.slice(1);

  const page = await fromSite(`/auth/claim/client?${oauthQuery}`, { cookie: signedIn.cookie });
  const { workspaces } = z
    .object({ workspaces: z.array(z.object({ id: z.string() })) })
    .parse(await page.json());
  const consented = await postFromSite(
    "/auth/claim/client",
    {
      oauth_query: oauthQuery,
      handle: freshHandle(),
      workspaces: workspaces.map(({ id }) => ({ id, access: "write" })),
      projects: [],
      public_write: false,
    },
    { cookie: signedIn.cookie },
  );
  expect(consented.status).toBe(200);
  const { redirect_to: redirectTo, agent_id: agentId } = z
    .object({ redirect_to: z.string(), agent_id: z.string() })
    .parse(await consented.json());

  const exchanged = await fromAgent("/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: new URL(redirectTo).searchParams.get("code") ?? "",
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
      resource,
    }),
  });
  expect(exchanged.status).toBe(200);
  const { access_token: accessToken } = z
    .object({ access_token: z.string() })
    .parse(await exchanged.json());
  return { accessToken, agentId, owner: signedIn };
}

/** An MCP client of `revision`, calling `endpoint` (the task-shaped one by default) with `token`. */
export async function mcpClient(
  token: string,
  revision: Revision,
  endpoint: string = resource,
): Promise<Client> {
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    revision === "2026-07-28" ? { versionNegotiation: { mode: { pin: revision } } } : {},
  );
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: (url, init) => {
      const request = new Request(url, init);
      request.headers.set("cf-connecting-ip", freshAddress());
      return exports.default.fetch(request);
    },
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    protocolVersion: revision === "2025-11-25" ? revision : undefined,
  });
  await client.connect(transport);
  return client;
}
