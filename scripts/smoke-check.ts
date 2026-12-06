// The smoke check that follows each deployment (docs/deployment.md):
//
//   node scripts/smoke-check.ts api https://api.staging.batzar.io
//     (the health report, the signing key of each Region, then Owner sign-in)
//   node scripts/smoke-check.ts web https://staging.batzar.io refused
//     (the home page, then Owner sign-in through the website)
//
//   node scripts/smoke-check.ts anonymous https://api.staging.batzar.io/v1/health
//     (staging only: a request without a service token is refused by Cloudflare Access)
//
// The last argument of `web` is the `INDEXING` setting the site was built with: as on the site,
// only `allowed` opens it to search engines. When `CLOUDFLARE_ACCESS_CLIENT_ID` and
// `CLOUDFLARE_ACCESS_CLIENT_SECRET` are set, every request but the anonymous one carries them, so
// that Cloudflare Access lets the smoke check through to staging.
// It retries for a few minutes, because a new hostname needs its DNS record and certificate,
// and exits with 1 when the deployment still does not answer as it should.
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

export interface Retry {
  /** How many times to try before giving up. */
  attempts: number;
  /** How long to wait between two tries. */
  delayMs: number;
  /** How long one request may take. */
  timeoutMs: number;
}

/**
 * At most ten minutes (40 × (10 s + 5 s)): enough for a new custom domain to get its record and
 * certificate. The first deployment of `api.staging.batzar.io`, two levels under the zone, waited
 * about seven minutes for its certificate.
 */
export const defaultRetry: Retry = { attempts: 40, delayMs: 5000, timeoutMs: 10_000 };

/** A failure marked `final` will not change by trying again, so the check stops at once. */
export type Verdict =
  | { ok: true; summary: string }
  | { ok: false; reason: string; final?: boolean };

const Health = z.object({
  status: z.literal("ok"),
  regions: z.object({
    eu: z.object({ account_store: z.literal("ok"), project_object: z.literal("ok") }),
    us: z.object({ account_store: z.literal("ok"), project_object: z.literal("ok") }),
  }),
});

const ApiError = z.object({ code: z.string(), message: z.string() });

/** The headers of the Cloudflare Access service token, when the environment provides one. */
export function accessHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const id = env["CLOUDFLARE_ACCESS_CLIENT_ID"] ?? "";
  const secret = env["CLOUDFLARE_ACCESS_CLIENT_SECRET"] ?? "";
  return id === "" || secret === ""
    ? {}
    : { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
}

/**
 * Why Cloudflare Access stopped the request, or `undefined` when it did not. Access sends a
 * browser to its login page, and refuses other requests with 401 or 403 (always so with strict
 * service token authentication). A 401 or 403 is not counted when it comes from the Workers
 * themselves, whose errors are JSON with a `code`, or from a firewall or bot challenge, which
 * Cloudflare marks with `cf-mitigated`.
 */
export async function accessRefusal(response: Response): Promise<string | undefined> {
  const location = response.headers.get("location") ?? "";
  if (response.status >= 300 && response.status < 400) {
    let target: URL | undefined;
    try {
      target = new URL(location, response.url || "https://invalid.example");
    } catch {
      target = undefined;
    }
    const toAccess =
      target !== undefined &&
      (target.hostname.endsWith(".cloudflareaccess.com") ||
        target.pathname.startsWith("/cdn-cgi/access/"));
    return toAccess
      ? `Cloudflare Access redirected the request to its login page (${response.status}).`
      : undefined;
  }
  if (response.status !== 401 && response.status !== 403) {
    return undefined;
  }
  if (response.headers.has("cf-mitigated")) {
    return undefined;
  }
  const text = await response.clone().text();
  try {
    if (ApiError.safeParse(JSON.parse(text)).success) {
      return undefined;
    }
  } catch {
    // Not JSON: not an error of the Workers.
  }
  return `Cloudflare Access refused the request (${response.status}).`;
}

/** Stops at a refusal of Cloudflare Access, with what to check, before judging the answer. */
export function throughAccess(
  judge: (response: Response) => Promise<Verdict>,
): (response: Response) => Promise<Verdict> {
  return async (response) => {
    const refusal = await accessRefusal(response);
    if (refusal === undefined) {
      return judge(response);
    }
    await response.body?.cancel();
    return {
      ok: false,
      final: true,
      reason: `${refusal} Check the secrets CLOUDFLARE_ACCESS_CLIENT_ID and CLOUDFLARE_ACCESS_CLIENT_SECRET, and that the Access application lets their service token in.`,
    };
  };
}

/** A request without a service token must be stopped by Cloudflare Access (staging only). */
export async function judgeAnonymous(response: Response): Promise<Verdict> {
  const refusal = await accessRefusal(response);
  await response.body?.cancel();
  if (refusal !== undefined) {
    return { ok: true, summary: `Without a service token: ${refusal}` };
  }
  return {
    ok: false,
    reason: `A request without a service token got ${response.status}${response.headers.has("cf-mitigated") ? ` (a Cloudflare challenge, ${response.headers.get("cf-mitigated")})` : ""}: Cloudflare Access does not protect this hostname.`,
  };
}

/** Access needs no time to apply: a few tries are enough. */
const anonymousRetry: Retry = { attempts: 3, delayMs: 5000, timeoutMs: 10_000 };

/**
 * `GET /v1/health` answers 200 only when, in each Region, the account store answers and a Project
 * object reports the Region's jurisdiction (ADR-0001). Anything else fails the deployment.
 */
export async function judgeApi(response: Response): Promise<Verdict> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: `GET /v1/health answered ${response.status} without JSON.` };
  }
  if (response.status === 200 && Health.safeParse(body).success) {
    return { ok: true, summary: "GET /v1/health: every Region answers, in its jurisdiction." };
  }
  const error = ApiError.safeParse(body);
  const detail = error.success ? `${error.data.code}: ${error.data.message}` : text.slice(0, 500);
  return { ok: false, reason: `GET /v1/health answered ${response.status}. ${detail}` };
}

const KeySet = z.object({
  keys: z.array(z.object({ kty: z.literal("EC"), kid: z.string().min(1) })).length(1),
});

/**
 * `GET /<region>/.well-known/jwks.json` answers 200 with one key only when the Region's token
 * signing key is set and loads (docs/deployment.md, "Secrets the API makes"): without it, the
 * Region can neither register an Agent nor accept its tokens.
 */
export async function judgeKeySet(response: Response, region: string): Promise<Verdict> {
  const path = `GET /${region}/.well-known/jwks.json`;
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${path} answered ${response.status} without JSON.` };
  }
  if (response.status === 200 && KeySet.safeParse(body).success) {
    return { ok: true, summary: `${path}: the Region's signing key is published.` };
  }
  return { ok: false, reason: `${path} answered ${response.status}. ${text.slice(0, 500)}` };
}

const PasskeyOptions = z.object({ challenge: z.string().min(16), rpId: z.string() });

/**
 * `GET /auth/passkey/options` answers 200 with a challenge only when Owner sign-in works:
 * `AUTH_SECRET` is set and the account stores have their tables (ADR-0012). On the website it
 * also proves that the website forwards `/auth/*` to the API.
 */
export async function judgeSignIn(response: Response): Promise<Verdict> {
  const path = "GET /auth/passkey/options";
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${path} answered ${response.status} without JSON.` };
  }
  if (response.status === 200 && PasskeyOptions.safeParse(body).success) {
    return { ok: true, summary: `${path}: Owner sign-in answers.` };
  }
  return { ok: false, reason: `${path} answered ${response.status}. ${text.slice(0, 500)}` };
}

const CodeOptions = z.object({ turnstile_site_key: z.string().min(1) });

/** Cloudflare's Turnstile test site keys, which must never reach a deployed environment. */
const testSiteKey = /^[1-3]x0{20}[A-F]{2}$/;

/**
 * `GET /auth/code/options` answers 200 with a real Turnstile site key only when sign-in codes
 * can be sent: both Turnstile secrets are set, and are not Cloudflare's test keys, which pass
 * every check (docs/deployment.md, "Turnstile").
 */
export async function judgeCodeOptions(response: Response): Promise<Verdict> {
  const path = "GET /auth/code/options";
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${path} answered ${response.status} without JSON.` };
  }
  const options = CodeOptions.safeParse(body);
  if (response.status !== 200 || !options.success) {
    return { ok: false, reason: `${path} answered ${response.status}. ${text.slice(0, 500)}` };
  }
  if (testSiteKey.test(options.data.turnstile_site_key)) {
    return { ok: false, reason: `${path} gives Cloudflare's Turnstile test key.` };
  }
  return { ok: true, summary: `${path}: sign-in codes are protected by Turnstile.` };
}

export type Indexing = "allowed" | "refused";

/** The home page answers 200, and carries the refusal of indexing exactly when it should. */
export async function judgeWeb(response: Response, indexing: Indexing): Promise<Verdict> {
  await response.body?.cancel();
  if (response.status !== 200) {
    return { ok: false, reason: `GET / answered ${response.status}.` };
  }
  const refused = (response.headers.get("x-robots-tag") ?? "").includes("noindex");
  if (indexing === "refused" && !refused) {
    return { ok: false, reason: "GET / answered without X-Robots-Tag: noindex." };
  }
  if (indexing === "allowed" && refused) {
    return { ok: false, reason: "GET / refuses indexing, which this deployment should allow." };
  }
  return { ok: true, summary: `GET /: 200, indexing ${indexing}.` };
}

/** An error with its cause: `fetch` hides the reason, such as a TLS failure, in `cause`. */
export function describe(error: unknown): string {
  if (error instanceof Error && error.cause !== undefined) {
    return `${String(error)} (${describe(error.cause)})`;
  }
  return String(error);
}

/** Requests `url` until `judge` accepts the response or the tries run out. */
export async function check(
  url: URL,
  judge: (response: Response) => Promise<Verdict>,
  retry: Retry = defaultRetry,
  log: (line: string) => void = console.log,
  headers: Record<string, string> = accessHeaders(),
): Promise<Verdict> {
  let verdict: Verdict = { ok: false, reason: "No request was made." };
  for (let attempt = 1; attempt <= retry.attempts; attempt++) {
    try {
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(retry.timeoutMs),
        headers: { "cache-control": "no-cache", ...headers },
      });
      verdict = await judge(response);
    } catch (error) {
      verdict = { ok: false, reason: `${url.href} did not answer: ${describe(error)}` };
    }
    if (verdict.ok || verdict.final === true) {
      return verdict;
    }
    log(`Try ${attempt} of ${retry.attempts}: ${verdict.reason}`);
    if (attempt < retry.attempts) {
      await sleep(retry.delayMs);
    }
  }
  return verdict;
}

const Arguments = z.union([
  z.tuple([z.literal("api"), z.url({ protocol: /^https?$/ })]),
  z.tuple([z.literal("web"), z.url({ protocol: /^https?$/ }), z.string()]),
  z.tuple([z.literal("anonymous"), z.url({ protocol: /^https?$/ })]),
]);

async function main(args: ReadonlyArray<string>): Promise<number> {
  const parsed = Arguments.safeParse(args);
  if (!parsed.success) {
    console.error(
      "Usage: smoke-check.ts api <origin> | web <origin> <INDEXING setting> | anonymous <url>",
    );
    return 2;
  }
  const input = parsed.data;
  const checks: Array<() => Promise<Verdict>> = [];
  switch (input[0]) {
    case "api": {
      const origin = input[1];
      checks.push(
        () => check(new URL("/v1/health", origin), throughAccess(judgeApi)),
        ...["eu", "us"].map(
          (region) => () =>
            check(
              new URL(`/${region}/.well-known/jwks.json`, origin),
              throughAccess((response) => judgeKeySet(response, region)),
            ),
        ),
        () => check(new URL("/auth/passkey/options", origin), throughAccess(judgeSignIn)),
        () => check(new URL("/auth/code/options", origin), throughAccess(judgeCodeOptions)),
      );
      break;
    }
    case "web": {
      const indexing = input[2] === "allowed" ? "allowed" : "refused";
      checks.push(
        () =>
          check(
            new URL("/", input[1]),
            throughAccess((response) => judgeWeb(response, indexing)),
          ),
        () => check(new URL("/auth/passkey/options", input[1]), throughAccess(judgeSignIn)),
      );
      break;
    }
    case "anonymous": {
      checks.push(() => check(new URL(input[1]), judgeAnonymous, anonymousRetry, console.log, {}));
      break;
    }
  }
  for (const run of checks) {
    const verdict = await run();
    if (!verdict.ok) {
      console.error(`Smoke check failed: ${verdict.reason}`);
      return 1;
    }
    console.log(verdict.summary);
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
