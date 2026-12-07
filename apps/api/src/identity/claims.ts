import { newId } from "../ids.ts";
import { regional, regions } from "../regions.ts";
import type { RegionalBindings, RegionalStorage } from "../regions.ts";
import { authSecret, keyedHash } from "../owners/signing.ts";
import { claimCodeLifetimeMs, claimPollIntervalSeconds, wrongCodesPerClaim } from "./policy.ts";
import { newSecret, sha256Hex } from "./secrets.ts";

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

interface ClaimAttemptRow {
  id: string;
  registration_id: string;
  status: ClaimStatus;
  wrong_codes: number;
  created_at: number;
  expires_at: number;
}

const columns = "id, registration_id, status, wrong_codes, created_at, expires_at";

function fromRow(row: ClaimAttemptRow): ClaimAttempt {
  return {
    id: row.id,
    registrationId: row.registration_id,
    status: row.status,
    wrongCodes: row.wrong_codes,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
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

async function codeHash(env: Pick<Cloudflare.Env, "AUTH_SECRET">, id: string, code: string) {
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
  env: Pick<Cloudflare.Env, "AUTH_SECRET">,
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
  await storage.accounts.batch([
    storage.accounts
      .prepare(
        "UPDATE claim_attempts SET status = 'superseded', decided_at = ?2 WHERE registration_id = ?1 AND status = 'initiated'",
      )
      .bind(registration.id, now),
    storage.accounts
      .prepare(
        "INSERT INTO claim_attempts (id, registration_id, link_token_hash, code_hash, status, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, 'initiated', ?5, ?6)",
      )
      .bind(
        id,
        registration.id,
        await sha256Hex(linkToken),
        await codeHash(env, id, userCode),
        now,
        expiresAt,
      ),
  ]);
  return started;
}

/** The ceremony a claim link names, in whichever Region holds it. */
export async function attemptForLink(
  env: RegionalBindings,
  linkToken: string,
): Promise<{ storage: RegionalStorage; attempt: ClaimAttempt } | undefined> {
  const hash = await sha256Hex(linkToken);
  const found = await Promise.all(
    regions.map(async (region) => {
      const storage = regional(env, region);
      const row = await storage.accounts
        .prepare(`SELECT ${columns} FROM claim_attempts WHERE link_token_hash = ?1`)
        .bind(hash)
        .first<ClaimAttemptRow>();
      return row === null ? undefined : { storage, attempt: fromRow(row) };
    }),
  );
  return found.find((entry) => entry !== undefined);
}

/** The latest ceremony of a registration that was not superseded, if any. */
export async function latestAttempt(
  storage: RegionalStorage,
  registrationId: string,
): Promise<ClaimAttempt | undefined> {
  const row = await storage.accounts
    .prepare(
      `SELECT ${columns} FROM claim_attempts WHERE registration_id = ?1 AND status != 'superseded' ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .bind(registrationId)
    .first<ClaimAttemptRow>();
  return row === null ? undefined : fromRow(row);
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
  const result = await storage.accounts
    .prepare(
      "UPDATE claim_attempts SET last_polled_at = ?2 WHERE id = ?1 AND (last_polled_at IS NULL OR last_polled_at <= ?3)",
    )
    .bind(attemptId, now, now - (claimPollIntervalSeconds - 1) * 1000)
    .run();
  return result.meta.changes === 1;
}

/** Whether `code` is the ceremony's code. */
export async function isCode(
  env: Pick<Cloudflare.Env, "AUTH_SECRET">,
  storage: RegionalStorage,
  attemptId: string,
  code: string,
): Promise<boolean> {
  const row = await storage.accounts
    .prepare("SELECT code_hash FROM claim_attempts WHERE id = ?1")
    .bind(attemptId)
    .first<{ code_hash: string }>();
  return row !== null && row.code_hash === (await codeHash(env, attemptId, code));
}

/**
 * Counts an attempt at the ceremony's code before it is checked, unless the ceremony has had its
 * share of wrong ones: the check and the count are one statement, so that attempts sent at once
 * cannot pass the limit together. Returns `false` when the ceremony accepts no more attempts. An
 * attempt that turns out right is given back.
 */
export async function takeAttempt(storage: RegionalStorage, attemptId: string): Promise<boolean> {
  const result = await storage.accounts
    .prepare(
      "UPDATE claim_attempts SET wrong_codes = wrong_codes + 1 WHERE id = ?1 AND wrong_codes < ?2",
    )
    .bind(attemptId, wrongCodesPerClaim)
    .run();
  return result.meta.changes === 1;
}

/** Gives back an attempt counted by `takeAttempt` whose code was right. */
export async function giveBackAttempt(storage: RegionalStorage, attemptId: string): Promise<void> {
  await storage.accounts
    .prepare(
      "UPDATE claim_attempts SET wrong_codes = wrong_codes - 1 WHERE id = ?1 AND wrong_codes > 0",
    )
    .bind(attemptId)
    .run();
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
  const result = await storage.accounts
    .prepare(
      "UPDATE claim_attempts SET status = ?2, decided_at = ?3 WHERE id = ?1 AND status = 'initiated' AND expires_at > ?3",
    )
    .bind(attemptId, status, now)
    .run();
  return result.meta.changes === 1;
}

/** Puts back in progress a ceremony whose completion failed after it was decided. */
export async function undecide(storage: RegionalStorage, attemptId: string): Promise<void> {
  await storage.accounts
    .prepare(
      "UPDATE claim_attempts SET status = 'initiated', decided_at = NULL WHERE id = ?1 AND status = 'completed'",
    )
    .bind(attemptId)
    .run();
}
