import { expect } from "vite-plus/test";
import { z } from "zod";
import type { AgentScope } from "../src/identity/scope.ts";
import { clock, emailsTo, providers, seed, send, turnstile } from "./harness/index.ts";
import type { ProviderPerson } from "./harness/index.ts";
import { sessionFor } from "./session.ts";

// The claim ceremony, as an Agent and its human go through it: the Agent registers and starts the
// ceremony on the API's origin; the human signs in on the website, whose `/auth/*` reaches the
// same Worker, and claims it there; the Agent, polling, learns how it ended. Shared by the tests
// that need an Owner, or a claimed Agent.

export const api = "https://api.batzar.test";
export const site = "https://batzar.test";
export const claimGrant = "urn:workos:agent-auth:grant-type:claim";
export const jwtBearer = "urn:ietf:params:oauth:grant-type:jwt-bearer";

// A token of Turnstile that passes, as the harness answers Turnstile in place of Cloudflare.
export const human = turnstile.human;

let addresses = 0;
let mailboxes = 0;

/** A network address that no other request of these tests comes from. */
export function freshAddress(): string {
  addresses++;
  return `192.168.${(addresses >> 8) & 255}.${addresses & 255}`;
}

export interface Call extends RequestInit {
  cookie?: string;
  origin?: string | null;
}

/** A request from the website, as the browser sends it through the website's Worker. */
export function fromSite(path: string, init: Call = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.origin !== null) {
    headers.set("origin", init.origin ?? site);
  }
  headers.set("cf-connecting-ip", freshAddress());
  if (init.cookie !== undefined) {
    headers.set("cookie", init.cookie);
  }
  return send(`${site}${path}`, { ...init, headers });
}

export function postFromSite(path: string, body: unknown, init: Call = {}): Promise<Response> {
  return fromSite(path, {
    ...init,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * A request from an Agent to the API. A call to `/v1` with an access token names the Agent's
 * Session, as the CLI does, unless the request sets the `Batzar-Session` header itself: the tests
 * of Sessions set it, or send it empty to name none.
 */
export async function fromAgent(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", freshAddress());
  const token = /^Bearer (\S+)$/.exec(headers.get("authorization") ?? "")?.[1];
  if (
    token !== undefined &&
    path.startsWith("/v1/") &&
    path !== "/v1/sessions" &&
    !headers.has("batzar-session")
  ) {
    headers.set("batzar-session", await sessionFor(token));
  }
  return send(`${api}${path}`, { ...init, headers });
}

export function form(path: string, fields: Record<string, string>): Promise<Response> {
  return fromAgent(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

export function json(path: string, body: unknown): Promise<Response> {
  return fromAgent(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A mailbox that no other test of these files writes to. */
export function freshMailbox(): string {
  mailboxes++;
  return `claimer${mailboxes}-${Date.now().toString(36)}@example.com`;
}

/**
 * Signs an Owner up with an emailed code, or in when the address has an account already, and
 * returns the session cookie and the Owner. The address is admitted from the Waitlist first.
 */
export async function signUp(email = freshMailbox()): Promise<{ cookie: string; ownerId: string }> {
  await seed.admit(email);
  const sent = await postFromSite("/auth/code", { email, turnstile_token: human });
  expect(sent.status).toBe(200);
  const code = /\b(\d{6})\b/.exec(emailsTo(email).at(-1)?.subject ?? "")?.[1];
  const signedIn = await postFromSite("/auth/code/verify", { email, code });
  expect(signedIn.status).toBe(200);
  const { owner_id: ownerId } = z.object({ owner_id: z.string() }).parse(await signedIn.json());
  const cookie = signedIn.headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .filter((pair) => !/=$/.test(pair ?? ""))
    .join("; ");
  return { cookie, ownerId };
}

export const Registered = z.object({
  registration_id: z.string(),
  identity_assertion: z.string(),
  claim_token: z.string(),
  claim_token_expires: z.iso.datetime(),
});

export async function register() {
  const response = await json("/agent/identity", { type: "anonymous" });
  expect(response.status).toBe(200);
  return Registered.parse(await response.json());
}

export const ClaimStarted = z.object({
  registration_id: z.string(),
  claim_attempt_id: z.string().regex(/^cla_[0-9A-HJKMNP-TV-Z]{26}$/),
  status: z.literal("initiated"),
  expires_at: z.iso.datetime(),
  claim_attempt: z.object({
    user_code: z.string().regex(/^\d{6}$/),
    verification_uri: z.string(),
    expires_in: z.number(),
    interval: z.number(),
  }),
});

export async function startClaim(claimToken: string) {
  const response = await json("/agent/identity/claim", { claim_token: claimToken });
  expect(response.status).toBe(200);
  const started = ClaimStarted.parse(await response.json());
  const link = new URL(started.claim_attempt.verification_uri);
  return { ...started, link, attempt: link.searchParams.get("attempt") ?? "" };
}

export function poll(claimToken: string): Promise<Response> {
  return form("/oauth2/token", { grant_type: claimGrant, claim_token: claimToken });
}

export async function oauthError(response: Response): Promise<string> {
  return z.object({ error: z.string() }).parse(await response.json()).error;
}

export async function apiError(response: Response): Promise<string> {
  return z.object({ code: z.string() }).parse(await response.json()).code;
}

/** Lets the next poll through: the clock moves past the interval the API asks pollers to keep. */
export async function waitInterval(): Promise<void> {
  await clock.advance(10 * 1000);
}

/** Lets a ceremony's code expire: the clock moves eleven minutes, past the code's ten. */
export async function expire(): Promise<void> {
  await clock.advance(11 * 60 * 1000);
}

export const ClaimPage = z.object({
  claim: z.object({ state: z.string(), expires_at: z.iso.datetime() }),
  workspaces: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  projects: z.array(z.unknown()),
  agents: z.object({
    count: z.number(),
    limit: z.number(),
    items: z.array(z.object({ id: z.string(), handle: z.string(), scope: z.unknown() })),
  }),
});

export async function claimPage(cookie: string, attempt: string) {
  const response = await fromSite(`/auth/claim?attempt=${encodeURIComponent(attempt)}`, { cookie });
  expect(response.status).toBe(200);
  return ClaimPage.parse(await response.json());
}

let handles = 0;

export function freshHandle(): string {
  handles++;
  return `agent-${handles}-${Date.now().toString(36)}`;
}

export interface Completion {
  attempt: string;
  code: string;
  handle?: string;
  workspaces?: Array<{ id: string; access: "read" | "write" }>;
  projects?: Array<{ id: string; access: "read" | "write" }>;
  public_write?: boolean;
}

export function complete(
  cookie: string,
  completion: Completion,
  init: Call = {},
): Promise<Response> {
  return postFromSite(
    "/auth/claim",
    {
      handle: freshHandle(),
      workspaces: [],
      projects: [],
      public_write: false,
      ...completion,
    },
    { cookie, ...init },
  );
}

/** A code that is not the ceremony's. */
export function wrongCode(code: string): string {
  return code === "000000" ? "000001" : "000000";
}

export const Claimed = z.object({
  access_token: z.string(),
  token_type: z.literal("Bearer"),
  expires_in: z.number(),
  scope: z.string(),
  identity_assertion: z.string(),
  assertion_expires: z.iso.datetime(),
});

export const year = 365 * 24 * 60 * 60 * 1000;

/** An Owner signed in on the website, with their personal Workspace. */
export interface SignedIn {
  cookie: string;
  ownerId: string;
}

/** A claimed Agent, ready to call the API. */
export interface ClaimedAgent {
  accessToken: string;
  identityAssertion: string;
  agentId: string;
  owner: SignedIn;
  /** The Owner's personal Workspace. */
  workspace: { id: string; slug: string; name: string };
}

/**
 * Registers an Agent and has `owner`, or a new Owner, claim it with the scope that `scope` makes
 * from the Owner's personal Workspace: write on it if left out.
 */
export async function claimedAgent(
  options: {
    owner?: SignedIn;
    scope?: (workspace: { id: string }) => z.input<typeof AgentScope>;
  } = {},
): Promise<ClaimedAgent> {
  const owner = options.owner ?? (await signUp());
  const registered = await register();
  const started = await startClaim(registered.claim_token);
  const page = await claimPage(owner.cookie, started.attempt);
  const [workspace] = page.workspaces;
  if (workspace === undefined) {
    throw new Error("The Owner has no personal Workspace.");
  }
  const scope = options.scope?.(workspace) ?? {
    workspaces: [{ id: workspace.id, access: "write" }],
    projects: [],
    public_write: false,
  };
  const completed = await complete(owner.cookie, {
    attempt: started.attempt,
    code: started.claim_attempt.user_code,
    ...scope,
  });
  expect(completed.status).toBe(200);
  const { agent_id: agentId } = z.object({ agent_id: z.string() }).parse(await completed.json());
  await waitInterval();
  const answer = await poll(registered.claim_token);
  expect(answer.status).toBe(200);
  const claimed = Claimed.parse(await answer.json());
  return {
    accessToken: claimed.access_token,
    identityAssertion: claimed.identity_assertion,
    agentId,
    owner,
    workspace,
  };
}

/** A provider an Owner signs in with (ADR-0032), which the harness stands in for. */
export type Provider = "github" | "google";

/** The `name=value` pairs a response sets, without those it expires. */
function setCookies(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((header) => header.split(";")[0] ?? "")
    .filter((pair) => !/=$/.test(pair))
    .join("; ");
}

/** Joins cookie headers, later values of a name replacing earlier ones. */
function jar(...headers: ReadonlyArray<string | undefined>): string {
  const values = new Map<string, string>();
  for (const header of headers) {
    for (const pair of (header ?? "").split(";")) {
      const at = pair.indexOf("=");
      if (at > 0) {
        values.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
      }
    }
  }
  return [...values].map(([name, value]) => `${name}=${value}`).join("; ");
}

/**
 * Starts a sign-in with the provider on the website: the address of the provider's page, and the
 * cookie of the sign-in's state.
 */
export async function startProviderSignIn(
  provider: Provider,
  body: unknown = {},
  init: Call = {},
): Promise<{ url: string; cookie: string }> {
  const started = await postFromSite(`/auth/providers/${provider}/sign-in`, body, init);
  expect(started.status).toBe(200);
  const { url } = z.object({ url: z.string() }).parse(await started.json());
  return { url, cookie: setCookies(started) };
}

/** Where the API's callback sent the browser back to, with the cookies it set. */
export interface ProviderReturn {
  readonly status: number;
  readonly location: URL;
  readonly cookie: string;
}

/** Follows the provider's redirect back to the API's callback, through the website. */
export async function providerCallback(url: string, cookie: string): Promise<ProviderReturn> {
  const back = new URL(url);
  expect(back.origin).toBe(site);
  const answer = await fromSite(`${back.pathname}${back.search}`, { cookie, origin: null });
  return {
    status: answer.status,
    location: new URL(answer.headers.get("location") ?? "", site),
    cookie: setCookies(answer),
  };
}

/**
 * Signs `person` in at the provider, from a browser that holds `cookie`, and follows the provider
 * back to the website.
 */
export async function signInWith(
  provider: Provider,
  person: ProviderPerson,
  cookie?: string,
): Promise<ProviderReturn> {
  const started = await startProviderSignIn(provider, {}, { cookie });
  return providerCallback(
    providers.signInAtProvider(started.url, person),
    jar(cookie, started.cookie),
  );
}
