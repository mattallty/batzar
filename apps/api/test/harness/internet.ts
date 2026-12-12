import { z } from "zod";
import { standInForTheNetwork } from "../../src/identity/oauth/client-metadata.ts";
import type { ResolvedAddress } from "../../src/identity/oauth/client-metadata.ts";
import type { Answer } from "./backend.ts";
import { answerProviders, forgetProviders } from "./providers.ts";

// The Internet as the API reaches it in the tests, with `fetch` in the process of the API: what
// the test answers in place of the hosts a request names, then the stand-ins of Turnstile, of
// GitHub and Google (./providers.ts) and of Email Service, then the Internet itself.

/** Tokens and secret keys of Turnstile that its stand-in, below, tells apart. */
export const turnstile = {
  /** A token of the widget that a person solved on the website: it passes. */
  human: "XXXX.DUMMY.TOKEN.XXXX",
  /** A token of the widget that a person solved on the Waitlist's form: it passes, from there. */
  humanOnWaitlist: "XXXX.DUMMY.WAITLIST.TOKEN.XXXX",
  /** A token of the widget solved on another site: it passes, from another hostname. */
  elsewhere: "token-from-another-site",
  /** A secret key that is not one of Cloudflare's test keys, and that Cloudflare knows. */
  realSecret: "0x4AAAAAAAnotARealSecretKey",
  /** A secret key with which Cloudflare answers 500, as when it cannot check a token. */
  downSecret: "0x4AAAAAAAdownSecretKey",
} as const;

const siteverify = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Answers Turnstile's verification in place of Cloudflare, which knows `secretKey`. */
async function answerTurnstile(
  request: Request,
  secretKey: string | undefined,
): Promise<Response | undefined> {
  if (request.url !== siteverify) {
    return undefined;
  }
  const check = z
    .object({ secret: z.unknown(), response: z.unknown() })
    .parse(await request.json());
  if (check.secret === turnstile.downSecret) {
    return new Response("Internal Server Error", { status: 500 });
  }
  const known = check.secret === secretKey || check.secret === turnstile.realSecret;
  const solved =
    check.response === turnstile.human ||
    check.response === turnstile.humanOnWaitlist ||
    check.response === turnstile.elsewhere;
  return Response.json({
    success: known && solved,
    hostname: check.response === turnstile.elsewhere ? "elsewhere.test" : "batzar.test",
    action: check.response === turnstile.humanOnWaitlist ? "waitlist" : "sign-in-code",
  });
}

/** The tokens of Email Service's REST API that its stand-in, below, tells apart. */
export const emailService = {
  /** A token with which every message is refused, as when the sending quota is spent. */
  downToken: "email-service-down",
} as const;

const emailSending =
  /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]+\/email\/sending\/send$/;

/** Answers the REST API of Email Service in place of Cloudflare: it sends, but with `downToken`. */
function answerEmailService(request: Request): Response | undefined {
  if (request.method !== "POST" || !emailSending.test(request.url)) {
    return undefined;
  }
  if (request.headers.get("authorization") === `Bearer ${emailService.downToken}`) {
    return Response.json(
      {
        success: false,
        errors: [{ code: 10_203, message: "email.sending.error.sending_disabled" }],
        messages: [],
        result: null,
      },
      { status: 403 },
    );
  }
  return Response.json({
    success: true,
    errors: [],
    messages: [],
    result: { message_id: "test-message", delivered: [], queued: [], permanent_bounces: [] },
  });
}

/** What the test answers in place of the Internet, tried in order, then the stand-ins. */
const answers: Array<Answer> = [];

/** Answers the requests the API sends out with `handler`, until the test ends. */
export function answer(handler: Answer): void {
  answers.push(handler);
}

/** The addresses of a name, as DNS answers it, or `undefined` when the handler does not know it. */
export type NameAnswer = (host: string) => ReadonlyArray<string> | undefined;

/** What the test answers in place of DNS, tried in order. */
const names: Array<NameAnswer> = [];

/** Answers the names the API resolves with `handler`, until the test ends. */
export function answerNames(handler: NameAnswer): void {
  names.push(handler);
}

/** A connection the API opened to fetch a client's metadata: the URL, and where it connected. */
export interface Connection {
  readonly url: string;
  readonly addresses: ReadonlyArray<string>;
}

const connections: Array<Connection> = [];

/** The connections the API opened to fetch clients' metadata since the test began. */
export function metadataConnections(): ReadonlyArray<Connection> {
  return connections;
}

/** Forgets what the test answered, as it ends. */
export function forgetAnswers(): void {
  answers.splice(0);
  names.splice(0);
  connections.splice(0);
  forgetProviders();
}

/** The `fetch` of the process before the stand-in took its place: the real Internet. */
export const realFetch = globalThis.fetch;

/** The addresses the test's DNS gives `host`: a name no handler knows does not exist. */
function resolveName(host: string): ReadonlyArray<ResolvedAddress> {
  for (const handler of names) {
    const addresses = handler(host);
    if (addresses !== undefined) {
      return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    }
  }
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
}

/**
 * Stands in for the Internet, which the API reaches with `fetch` in this process: a request that
 * no answer takes goes out as it would. Turnstile knows the secret key that `secretKey` gives.
 * The metadata of clients goes over a network of the test: its names resolve as `answerNames`
 * says, and its connections, kept for `metadataConnections`, are answered by the same handlers.
 */
export function standInForTheInternet(secretKey: () => string | undefined): void {
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    for (const handler of answers) {
      const response = await handler(request.clone());
      if (response !== undefined) {
        return response;
      }
    }
    const verified = await answerTurnstile(request.clone(), secretKey());
    const provider = verified ?? (await answerProviders(request.clone()));
    return provider ?? answerEmailService(request) ?? realFetch(request);
  };
  standInForTheNetwork({
    resolve: async (host) => resolveName(host),
    connect: (url, addresses, { method, headers, signal }) => {
      connections.push({ url: url.href, addresses: addresses.map(({ address }) => address) });
      return globalThis.fetch(url, { method, headers, signal, redirect: "manual" });
    },
  });
}
