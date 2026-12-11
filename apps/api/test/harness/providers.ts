import { randomBytes } from "node:crypto";

// GitHub and Google as the API reaches them in the tests (ADR-0032): stand-ins that answer their
// token endpoints and GitHub's user endpoints in place of github.com and googleapis.com, for the
// OAuth applications of the test settings. A test signs in at a provider by choosing who the
// provider says signed in, with `signInAtProvider`: no real application or credential is needed.

/** The OAuth applications of the test settings, which the stand-ins know. */
export const providerApps = {
  github: { clientId: "test-github-client", clientSecret: "test-github-secret" },
  google: {
    clientId: "test-google-client.apps.googleusercontent.com",
    clientSecret: "test-google-secret",
  },
} as const;

/** Who a provider says signed in. */
export interface ProviderPerson {
  /** The provider's identifier of the account: GitHub's number, Google's `sub`. */
  readonly id: string;
  readonly email: string;
  /** Whether the provider marks the address verified. */
  readonly verified: boolean;
  readonly name?: string;
}

type ProviderId = keyof typeof providerApps;

/** An authorization the person gave at the provider, until the API exchanges its code. */
interface Grant {
  readonly provider: ProviderId;
  readonly person: ProviderPerson;
  readonly redirectUri: string;
}

const grants = new Map<string, Grant>();
const accessTokens = new Map<string, Grant>();

/** What the provider's authorization page asked for, as its address carries it. */
export interface Authorization {
  readonly provider: ProviderId;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: ReadonlyArray<string>;
  readonly state: string;
}

const authorizePages = new Map<string, ProviderId>([
  ["https://github.com/login/oauth/authorize", "github"],
  ["https://accounts.google.com/o/oauth2/v2/auth", "google"],
]);

/** Reads the address of a provider's authorization page, to which the API sent the browser. */
export function readAuthorization(url: string): Authorization {
  const parsed = new URL(url);
  const provider = authorizePages.get(`${parsed.origin}${parsed.pathname}`);
  if (provider === undefined) {
    throw new Error(`${parsed.origin}${parsed.pathname} is the authorization page of no provider.`);
  }
  return {
    provider,
    clientId: parsed.searchParams.get("client_id") ?? "",
    redirectUri: parsed.searchParams.get("redirect_uri") ?? "",
    scopes: (parsed.searchParams.get("scope") ?? "").split(/[\s,]+/).filter((s) => s !== ""),
    state: parsed.searchParams.get("state") ?? "",
  };
}

/**
 * Signs `person` in at the provider whose authorization page `url` names, as the browser does,
 * and returns the address the provider sends the browser back to: the API's callback, with a code
 * and the state.
 */
export function signInAtProvider(url: string, person: ProviderPerson): string {
  const authorization = readAuthorization(url);
  const code = randomBytes(16).toString("hex");
  grants.set(code, {
    provider: authorization.provider,
    person,
    redirectUri: authorization.redirectUri,
  });
  const callback = new URL(authorization.redirectUri);
  callback.searchParams.set("code", code);
  callback.searchParams.set("state", authorization.state);
  return callback.href;
}

/** Forgets the grants, as a test ends. */
export function forgetProviders(): void {
  grants.clear();
  accessTokens.clear();
}

const tokenEndpoints = new Map<string, ProviderId>([
  ["https://github.com/login/oauth/access_token", "github"],
  ["https://oauth2.googleapis.com/token", "google"],
]);

/** The client that authenticated a request to a token endpoint, by its body or Basic header. */
function clientOf(request: Request, body: URLSearchParams) {
  const basic = /^Basic (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (basic !== undefined) {
    const [id = "", secret = ""] = Buffer.from(basic, "base64")
      .toString("utf8")
      .split(":")
      .map(decodeURIComponent);
    return { id, secret };
  }
  return { id: body.get("client_id") ?? "", secret: body.get("client_secret") ?? "" };
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** An ID token as Google signs one: Better Auth reads its claims from the token endpoint's answer. */
function googleIdToken(person: ProviderPerson): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://accounts.google.com",
    aud: providerApps.google.clientId,
    azp: providerApps.google.clientId,
    sub: person.id,
    email: person.email,
    email_verified: person.verified,
    name: person.name ?? "Ada Lovelace",
    iat: now,
    exp: now + 3600,
  };
  return `${base64url({ alg: "RS256", kid: "test", typ: "JWT" })}.${base64url(claims)}.c2lnbmF0dXJl`;
}

/** Answers a provider's token endpoint, which exchanges a code for tokens. */
async function answerToken(request: Request, provider: ProviderId): Promise<Response> {
  const body = new URLSearchParams(await request.text());
  const client = clientOf(request, body);
  const app = providerApps[provider];
  if (client.id !== app.clientId || client.secret !== app.clientSecret) {
    return Response.json({ error: "invalid_client" }, { status: 401 });
  }
  const code = body.get("code") ?? "";
  const grant = grants.get(code);
  grants.delete(code);
  if (
    grant === undefined ||
    grant.provider !== provider ||
    grant.redirectUri !== body.get("redirect_uri")
  ) {
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  const accessToken = randomBytes(16).toString("hex");
  accessTokens.set(accessToken, grant);
  if (provider === "github") {
    return Response.json({
      access_token: accessToken,
      token_type: "bearer",
      scope: "read:user,user:email",
    });
  }
  return Response.json({
    access_token: accessToken,
    token_type: "Bearer",
    scope: "openid email profile",
    id_token: googleIdToken(grant.person),
    expires_in: 3599,
    refresh_token: "refresh",
  });
}

/** Answers GitHub's user endpoints, for an access token it gave. */
function answerGitHubUser(request: Request, path: string): Response {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const grant = token === undefined ? undefined : accessTokens.get(token);
  if (grant === undefined || grant.provider !== "github") {
    return Response.json({ message: "Bad credentials" }, { status: 401 });
  }
  const { person } = grant;
  if (path === "/user") {
    return Response.json({
      login: `user${person.id}`,
      id: Number(person.id),
      name: person.name ?? null,
      // As on GitHub, the address is not public: Better Auth reads it from /user/emails.
      email: null,
      avatar_url: `https://avatars.githubusercontent.com/u/${person.id}`,
    });
  }
  return Response.json([
    { email: person.email, primary: true, verified: person.verified, visibility: "private" },
  ]);
}

/** Answers the requests the API sends to GitHub and Google, or `undefined` for the others. */
export async function answerProviders(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  const endpoint = `${url.origin}${url.pathname}`;
  const tokenProvider = tokenEndpoints.get(endpoint);
  if (tokenProvider !== undefined && request.method === "POST") {
    return answerToken(request, tokenProvider);
  }
  if (url.origin === "https://api.github.com" && ["/user", "/user/emails"].includes(url.pathname)) {
    return answerGitHubUser(request, url.pathname);
  }
  return undefined;
}
