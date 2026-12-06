import type { RegionalStorage } from "../regions.ts";

/**
 * The registrations of one Region's account store, and the access tokens revoked before their
 * expiry. Reached through `regional()` only. An unclaimed registration holds no personal data.
 */
export interface Registration {
  readonly id: string;
  readonly type: "anonymous";
  readonly status: "unclaimed";
  /** Milliseconds since the epoch. */
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface RegistrationRow {
  id: string;
  type: "anonymous";
  status: "unclaimed";
  created_at: number;
  expires_at: number;
}

function fromRow(row: RegistrationRow): Registration {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export async function createRegistration(
  storage: RegionalStorage,
  registration: Registration & { claimTokenHash: string },
): Promise<void> {
  await storage.accounts
    .prepare(
      "INSERT INTO agent_registrations (id, type, status, claim_token_hash, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )
    .bind(
      registration.id,
      registration.type,
      registration.status,
      registration.claimTokenHash,
      registration.createdAt,
      registration.expiresAt,
    )
    .run();
}

/** A registration that has not expired at `now`, or `undefined`. */
export async function liveRegistration(
  storage: RegionalStorage,
  id: string,
  now: number,
): Promise<Registration | undefined> {
  const row = await storage.accounts
    .prepare(
      "SELECT id, type, status, created_at, expires_at FROM agent_registrations WHERE id = ?1 AND expires_at > ?2",
    )
    .bind(id, now)
    .first<RegistrationRow>();
  return row === null ? undefined : fromRow(row);
}

/**
 * The registration behind an access token, when the token may still be used: the registration
 * has not expired and the token has not been revoked. One query, on every authenticated call.
 */
export async function registrationForToken(
  storage: RegionalStorage,
  token: { registrationId: string; jti: string },
  now: number,
): Promise<Registration | undefined> {
  const row = await storage.accounts
    .prepare(
      "SELECT id, type, status, created_at, expires_at FROM agent_registrations WHERE id = ?1 AND expires_at > ?2 AND NOT EXISTS (SELECT 1 FROM revoked_access_tokens WHERE jti = ?3)",
    )
    .bind(token.registrationId, now, token.jti)
    .first<RegistrationRow>();
  return row === null ? undefined : fromRow(row);
}

/** Records the revocation of an access token, kept until the token would have expired. Idempotent. */
export async function revokeAccessToken(
  storage: RegionalStorage,
  token: { registrationId: string; jti: string; expiresAt: number },
): Promise<void> {
  await storage.accounts
    .prepare(
      "INSERT INTO revoked_access_tokens (jti, registration_id, expires_at) SELECT ?1, id, ?3 FROM agent_registrations WHERE id = ?2 ON CONFLICT (jti) DO NOTHING",
    )
    .bind(token.jti, token.registrationId, token.expiresAt)
    .run();
}

/**
 * Deletes the registrations that have expired at `now`, and the revoked tokens that are past
 * their expiry or belong to them. Returns how many registrations were deleted.
 */
export async function purgeExpired(storage: RegionalStorage, now: number): Promise<number> {
  const [, deleted] = await storage.accounts.batch([
    storage.accounts
      .prepare(
        "DELETE FROM revoked_access_tokens WHERE expires_at <= ?1 OR registration_id IN (SELECT id FROM agent_registrations WHERE expires_at <= ?1)",
      )
      .bind(now),
    storage.accounts.prepare("DELETE FROM agent_registrations WHERE expires_at <= ?1").bind(now),
  ]);
  return deleted?.meta.changes ?? 0;
}
