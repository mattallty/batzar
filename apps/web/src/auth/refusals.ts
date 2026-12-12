import type { Refused } from "./client.ts";

/**
 * What the sign-in and Waitlist pages say of each refusal, in the words of the page rather than of
 * the API: what happened, then what to do here. A code this module does not know, or none, shows
 * the API's own message.
 */

/** Why the check that a person is asking gave no token (`src/hooks/use-turnstile.ts`). */
export type CheckFailure = "not_offered" | "unreached" | "not_loaded" | "failed";

const codeRefusals = new Map([
  ["invalid_request", "This email address was not accepted. Check it, then try again."],
  [
    "challenge_failed",
    "The check that you are a person failed or expired. Try again, or sign in another way.",
  ],
  [
    "codes_unavailable",
    "Codes cannot be sent right now. Try again in a minute, or sign in another way.",
  ],
  [
    "rate_limited",
    "Too many codes were asked for this address or from your network. Wait a minute, then ask again. The last code sent still works for 5 minutes.",
  ],
  [
    "codes_paused",
    "Codes are paused: too many were sent in the last 24 hours. Sign in another way, or try again in an hour.",
  ],
  ["code_not_sent", "The code could not be sent. Try again in a moment."],
]);

/** The refusal to send a code. */
export function codeRefusal(refused: Refused): string {
  return codeRefusals.get(refused.code ?? "") ?? refused.message;
}

/**
 * The refusal of a code typed. The API answers alike for a wrong code and an expired one, so the
 * page tells them apart by `expired`: whether the code it asked for has outlived its time.
 */
export function wrongCodeRefusal(refused: Refused, expired: boolean): string {
  switch (refused.code) {
    case "invalid_code":
      return expired
        ? "This code has expired. Ask for a new one."
        : "This code is wrong, or was used already. Check the last email from Batzar, then try again.";
    case "too_many_attempts":
      return refused.status === 429
        ? "Too many wrong codes were entered for this address in the last hour. Wait an hour, or sign in another way."
        : "This code was tried too many times and no longer works. Ask for a new one.";
    default:
      return refused.message;
  }
}

const passkeyRefusals = new Map([
  [
    "rate_limited",
    "Too many passkey sign-ins were started from your network. Wait a minute, then try again.",
  ],
  [
    "passkey_not_found",
    "This passkey belongs to no account. Sign in another way, then add a passkey on this device.",
  ],
  ["passkey_refused", "This passkey could not be verified. Try again, or sign in another way."],
]);

/** The refusal of a sign-in with a passkey. */
export function passkeyRefusal(refused: Refused): string {
  return passkeyRefusals.get(refused.code ?? "") ?? refused.message;
}

/** The refusal to start a sign-in with the provider called `name`. */
export function providerRefusal(refused: Refused, name: string): string {
  switch (refused.code) {
    case "provider_not_offered":
      return `Batzar does not offer sign-in with ${name} right now. Choose another way.`;
    case "internal_error":
    case "invalid_request":
    case "forbidden_origin":
      return `The sign-in with ${name} could not start. Try again, or choose another way.`;
    default:
      return refused.message;
  }
}

const providerReturns = new Map([
  [
    "email_not_verified",
    "This account gives Batzar no verified email address. Verify your address with GitHub or Google, or sign in another way.",
  ],
  [
    "sign_in_expired",
    "This sign-in expired, or was started in another browser. Start again from here.",
  ],
  ["sign_in_cancelled", "The sign-in was cancelled. Try again, or choose another way."],
]);

/**
 * What to say when GitHub or Google sent the browser back without a sign-in, from the `error` of
 * `/sign-in?error=`. An address put on the Waitlist goes to its own page (`src/worker.ts`).
 */
export function providerReturn(error: string): string {
  return (
    providerReturns.get(error) ??
    "The sign-in did not go through. Try again, or choose another way."
  );
}

const waitlistRefusals = new Map([
  ["invalid_request", "This email address was not accepted. Check it, then try again."],
  ["challenge_failed", "The check that you are a person failed or expired. Try again."],
  [
    "waitlist_unavailable",
    "The Waitlist cannot take your address right now. Try again in a minute.",
  ],
  [
    "rate_limited",
    "Too many requests were made for this address or from your network. Wait a minute, then try again.",
  ],
]);

/** The refusal to join the Waitlist. */
export function waitlistRefusal(refused: Refused): string {
  return waitlistRefusals.get(refused.code ?? "") ?? refused.message;
}

const checkFailures = {
  code: {
    not_offered: "Codes cannot be sent right now. Sign in another way.",
    unreached: "Batzar could not be reached. Check the connection, then try again.",
    not_loaded:
      "The check that you are a person could not load. Try again, or sign in another way.",
    failed: "The check that you are a person failed. Try again, or sign in another way.",
  },
  waitlist: {
    not_offered: "The Waitlist cannot take your address right now. Try again later.",
    unreached: "Batzar could not be reached. Check the connection, then try again.",
    not_loaded:
      "The check that you are a person could not load. Allow challenges.cloudflare.com in your browser, then try again.",
    failed: "The check that you are a person failed. Try again.",
  },
} as const satisfies Record<string, Record<CheckFailure, string>>;

/** What to say when the check gave no token for a code, or to join the Waitlist. */
export function checkRefusal(purpose: keyof typeof checkFailures, why: CheckFailure): string {
  return checkFailures[purpose][why];
}
