import { z } from "zod";
import type { Answer } from "./backend.ts";

// The Internet as the API reaches it in the tests, with `fetch` in the process of the API: what
// the test answers in place of the hosts a request names, then Turnstile's stand-in, then the
// Internet itself. Both backends install it.

/** Tokens and secret keys of Turnstile that its stand-in, below, tells apart. */
export const turnstile = {
  /** A token of the widget that a person solved on the website: it passes. */
  human: "XXXX.DUMMY.TOKEN.XXXX",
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
  const solved = check.response === turnstile.human || check.response === turnstile.elsewhere;
  return Response.json({
    success: known && solved,
    hostname: check.response === turnstile.human ? "batzar.test" : "elsewhere.test",
    action: "sign-in-code",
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

/** Forgets what the test answered, as it ends. */
export function forgetAnswers(): void {
  answers.splice(0);
}

/** The `fetch` of the process before the stand-in took its place: the real Internet. */
export const realFetch = globalThis.fetch;

/**
 * Stands in for the Internet, which the API reaches with `fetch` in this process: a request that
 * no answer takes goes out as it would. Turnstile knows the secret key that `secretKey` gives.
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
    return verified ?? answerEmailService(request) ?? realFetch(request);
  };
}
