import { newId } from "../ids.ts";
import { openRegions, regional } from "../regions.ts";
import type { RegionalBindings, RegionalStorage } from "../regions.ts";
import { authSecret, keyedHash } from "../owners/signing.ts";
import { claimCodeLifetimeMs, claimPollIntervalSeconds, wrongCodesPerClaim } from "./policy.ts";
import { newSecret, sha256Hex } from "./secrets.ts";
import type { Env } from "../env.ts";

/**
 * Claim ceremonies (auth.md, ADR-0005), stored in the Region of their registration. The Agent
 * starts one and shows its human a six-digit code and a link; the link carries a token that finds
 * the ceremony, and the signed-in Owner types the code on the claim page. Neither is stored as
 * sent: the link token as its SHA-256, the code as an HMAC with `AUTH_SECRET`.
 */
export type ClaimStatus = "initiated" | "completed" | "refused" | "superseded";

export interface ClaimAttempt {
  readonly id: string;
  readonly registrationId: string;
  readonly status: ClaimStatus;
  readonly wrongCodes: number;
  /** Milliseconds since the epoch. */
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** Six random digits, without modulo bias. */
function newUserCode(): string {
  // 4 294 000 000 is the largest multiple of a million under 2^32.
  for (;;) {
    const [value = 0] = crypto.getRandomValues(new Uint32Array(1));
    if (value < 4_294_000_000) {
      return String(value % 1_000_000).padStart(6, "0");
    }
  }
}

async function codeHash(env: Pick<Env, "AUTH_SECRET">, id: string, code: string) {
  return keyedHash(authSecret(env), `claim-code:${id}:${code}`);
}

/** A ceremony just started, with its code and link token in plaintext, this once. */
export interface StartedClaim {
  readonly id: string;
  readonly userCode: string;
  readonly linkToken: string;
  readonly expiresAt: number;
}

/**
 * Starts a ceremony for a registration, superseding the one in progress, if any. The code lives
 * ten minutes, never beyond the claim token. `deliver`, when given, runs before anything is
 * stored: when it throws, nothing is, and the ceremony in progress keeps working. Returns the code
 * and the link token, in plaintext this once.
 */
export async function startClaim(
  env: Pick<Env, "AUTH_SECRET">,
  storage: RegionalStorage,
  registration: { id: string; claimTokenExpiresAt: number },
  now: number,
  deliver?: (started: StartedClaim) => Promise<void>,
): Promise<StartedClaim> {
  const id = newId("cla", now);
  const userCode = newUserCode();
  const linkToken = newSecret("clk");
  const expiresAt = Math.min(now + claimCodeLifetimeMs, registration.claimTokenExpiresAt);
  const started = { id, userCode, linkToken, expiresAt };
  await deliver?.(started);
  await storage.accounts.claims.start({
    id,
    registrationId: registration.id,
    linkTokenHash: await sha256Hex(linkToken),
    codeHash: await codeHash(env, id, userCode),
    createdAt: now,
    expiresAt,
  });
  return started;
}

/** The ceremony a claim link names, in whichever Region holds it. */
export async function attemptForLink(
  env: RegionalBindings,
  linkToken: string,
): Promise<{ storage: RegionalStorage; attempt: ClaimAttempt } | undefined> {
  const hash = await sha256Hex(linkToken);
  const found = await Promise.all(
    openRegions(env).map(async (region) => {
      const storage = regional(env, region);
      const attempt = await storage.accounts.claims.findByLinkToken(hash);
      return attempt === undefined ? undefined : { storage, attempt };
    }),
  );
  return found.find((entry) => entry !== undefined);
}

/** The latest ceremony of a registration that was not superseded, if any. */
export async function latestAttempt(
  storage: RegionalStorage,
  registrationId: string,
): Promise<ClaimAttempt | undefined> {
  return storage.accounts.claims.latest(registrationId);
}

/**
 * Records a poll of the claim grant, and returns `false` when the previous one came sooner than
 * the interval allows (a second of slack, for the network).
 */
export async function recordPoll(
  storage: RegionalStorage,
  attemptId: string,
  now: number,
): Promise<boolean> {
  return storage.accounts.claims.recordPoll(
    attemptId,
    now,
    now - (claimPollIntervalSeconds - 1) * 1000,
  );
}

/** Whether `code` is the ceremony's code. */
export async function isCode(
  env: Pick<Env, "AUTH_SECRET">,
  storage: RegionalStorage,
  attemptId: string,
  code: string,
): Promise<boolean> {
  const stored = await storage.accounts.claims.codeHash(attemptId);
  return stored !== undefined && stored === (await codeHash(env, attemptId, code));
}

/**
 * Counts an attempt at the ceremony's code before it is checked, unless the ceremony has had its
 * share of wrong ones: the check and the count are one statement, so that attempts sent at once
 * cannot pass the limit together. Returns `false` when the ceremony accepts no more attempts. An
 * attempt that turns out right is given back.
 */
export async function takeAttempt(storage: RegionalStorage, attemptId: string): Promise<boolean> {
  return storage.accounts.claims.takeAttempt(attemptId, wrongCodesPerClaim);
}

/** Gives back an attempt counted by `takeAttempt` whose code was right. */
export async function giveBackAttempt(storage: RegionalStorage, attemptId: string): Promise<void> {
  await storage.accounts.claims.giveBackAttempt(attemptId);
}

/**
 * Ends a ceremony in progress as `completed` or `refused`. Returns `false` when it is no longer
 * in progress at `now`: decided, superseded or expired.
 */
export async function decide(
  storage: RegionalStorage,
  attemptId: string,
  status: "completed" | "refused",
  now: number,
): Promise<boolean> {
  return storage.accounts.claims.decide(attemptId, status, now);
}

/** Puts back in progress a ceremony whose completion failed after it was decided. */
export async function undecide(storage: RegionalStorage, attemptId: string): Promise<void> {
  await storage.accounts.claims.undecide(attemptId);
}
