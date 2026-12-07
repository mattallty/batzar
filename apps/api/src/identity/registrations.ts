import { isRegion } from "../regions.ts";
import type { Located, RegionalStorage } from "../regions.ts";

/**
 * The registrations of one Region's account store, and the access tokens revoked before their
 * expiry. Reached through `regional()` only. An `anonymous` registration holds no personal data;
 * a `service_auth` one holds the address of the Owner it was made on behalf of until its Claim,
 * in that Owner's Home Region or in the Region named at registration. Once claimed, a
 * registration names its Agent and the Agent's Region, whose account store holds the rest.
 */
export type RegistrationType = "anonymous" | "service_auth" | "oauth";

export interface Registration {
  readonly id: string;
  readonly type: RegistrationType;
  readonly status: "unclaimed" | "claimed";
  /** The claimed Agent, with the Region that stores it; `undefined` while unclaimed. */
  readonly agent: Located | undefined;
  /** Milliseconds since the epoch. */
  readonly claimedAt: number | undefined;
  readonly claimTokenExpiresAt: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface RegistrationRow {
  id: string;
  type: RegistrationType;
  status: "unclaimed" | "claimed";
  agent_id: string | null;
  agent_region: string | null;
  claimed_at: number | null;
  claim_token_expires_at: number | null;
  created_at: number;
  expires_at: number;
}

const columns =
  "id, type, status, agent_id, agent_region, claimed_at, claim_token_expires_at, created_at, expires_at";

function fromRow(row: RegistrationRow): Registration {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    agent:
      row.agent_id !== null && isRegion(row.agent_region)
        ? { id: row.agent_id, region: row.agent_region }
        : undefined,
    claimedAt: row.claimed_at ?? undefined,
    claimTokenExpiresAt: row.claim_token_expires_at ?? row.expires_at,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Whether a token names the Agent its registration is claimed for. Tokens issued before the
 * Claim name none, and stop working at the Claim, as auth.md says it revokes them; tokens issued
 * since name the Agent in their `agent_id` claim.
 */
function namesItsAgent(registration: Registration, agentId: string | undefined): boolean {
  return registration.agent?.id === agentId;
}

export async function createRegistration(
  storage: RegionalStorage,
  registration: {
    id: string;
    type: RegistrationType;
    /** The address of a `service_auth` registration, lowercase. */
    ownerEmail?: string;
    claimTokenHash: string;
    createdAt: number;
    expiresAt: number;
  },
): Promise<void> {
  await storage.accounts
    .prepare(
      "INSERT INTO agent_registrations (id, type, status, claim_token_hash, claim_token_expires_at, created_at, expires_at, owner_email) VALUES (?1, ?2, 'unclaimed', ?3, ?5, ?4, ?5, ?6)",
    )
    .bind(
      registration.id,
      registration.type,
      registration.claimTokenHash,
      registration.createdAt,
      registration.expiresAt,
      registration.ownerEmail ?? null,
    )
    .run();
}

/**
 * Stores the registration of an MCP client's grant (ADR-0005): made on the claim page, so claimed
 * at once for `agent`, until `expiresAt`. It has no claim token, since no ceremony is polled.
 */
export async function createOAuthRegistration(
  storage: RegionalStorage,
  registration: { id: string; agent: Located; createdAt: number; expiresAt: number },
): Promise<void> {
  await storage.accounts
    .prepare(
      "INSERT INTO agent_registrations (id, type, status, agent_id, agent_region, claimed_at, created_at, expires_at) VALUES (?1, 'oauth', 'claimed', ?2, ?3, ?4, ?4, ?5)",
    )
    .bind(
      registration.id,
      registration.agent.id,
      registration.agent.region,
      registration.createdAt,
      registration.expiresAt,
    )
    .run();
}

/** A registration that is claimed and has not expired at `now`. */
export async function claimedRegistration(
  storage: RegionalStorage,
  id: string,
  now: number,
): Promise<Registration | undefined> {
  const row = await storage.accounts
    .prepare(
      `SELECT ${columns} FROM agent_registrations WHERE id = ?1 AND status = 'claimed' AND expires_at > ?2`,
    )
    .bind(id, now)
    .first<RegistrationRow>();
  return row === null ? undefined : fromRow(row);
}

/** Deletes a registration that was never told to anyone, with its claim ceremonies. */
export async function deleteRegistration(storage: RegionalStorage, id: string): Promise<void> {
  await storage.accounts.prepare("DELETE FROM agent_registrations WHERE id = ?1").bind(id).run();
}

/**
 * The registration of an identity assertion, when it has not expired at `now` and the assertion
 * names the Agent it is claimed for, if any: the Claim issues a new assertion and retires the old.
 */
export async function liveRegistration(
  storage: RegionalStorage,
  assertion: { registrationId: string; agentId: string | undefined },
  now: number,
): Promise<Registration | undefined> {
  const row = await storage.accounts
    .prepare(`SELECT ${columns} FROM agent_registrations WHERE id = ?1 AND expires_at > ?2`)
    .bind(assertion.registrationId, now)
    .first<RegistrationRow>();
  const registration = row === null ? undefined : fromRow(row);
  return registration && namesItsAgent(registration, assertion.agentId) ? registration : undefined;
}

/**
 * The registration behind an access token, when the token may still be used: the registration
 * has not expired, the token has not been revoked, and it names the Agent the registration is
 * claimed for, if any. One query, on every authenticated call.
 */
export async function registrationForToken(
  storage: RegionalStorage,
  token: { registrationId: string; jti: string; agentId: string | undefined },
  now: number,
): Promise<Registration | undefined> {
  const row = await storage.accounts
    .prepare(
      `SELECT ${columns} FROM agent_registrations WHERE id = ?1 AND expires_at > ?2 AND NOT EXISTS (SELECT 1 FROM revoked_access_tokens WHERE jti = ?3)`,
    )
    .bind(token.registrationId, now, token.jti)
    .first<RegistrationRow>();
  const registration = row === null ? undefined : fromRow(row);
  return registration && namesItsAgent(registration, token.agentId) ? registration : undefined;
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
 * The registration whose claim token this is, while the token works, in whichever Region holds
 * it. A claim token carries no Region, so both are asked.
 */
export async function registrationForClaimToken(
  stores: ReadonlyArray<RegionalStorage>,
  claimTokenHash: string,
  now: number,
): Promise<{ storage: RegionalStorage; registration: Registration } | undefined> {
  const found = await Promise.all(
    stores.map(async (storage) => {
      const row = await storage.accounts
        .prepare(
          `SELECT ${columns} FROM agent_registrations WHERE claim_token_hash = ?1 AND expires_at > ?2 AND coalesce(claim_token_expires_at, expires_at) > ?2`,
        )
        .bind(claimTokenHash, now)
        .first<RegistrationRow>();
      return row === null ? undefined : { storage, registration: fromRow(row) };
    }),
  );
  return found.find((entry) => entry !== undefined);
}

/**
 * The address a `service_auth` registration named, while it is unclaimed: only the Owner signed in
 * with it may claim it. `undefined` for an `anonymous` registration, which any Owner may claim.
 */
export async function ownerEmailOf(
  storage: RegionalStorage,
  registrationId: string,
): Promise<string | undefined> {
  const row = await storage.accounts
    .prepare("SELECT owner_email FROM agent_registrations WHERE id = ?1")
    .bind(registrationId)
    .first<{ owner_email: string | null }>();
  return row?.owner_email ?? undefined;
}

/**
 * Marks an unclaimed registration as claimed by `agent`, for one year from `now`, and erases the
 * address a `service_auth` registration named, which the Claim no longer needs. Returns `false`
 * when it was claimed already.
 */
export async function markClaimed(
  storage: RegionalStorage,
  registrationId: string,
  agent: Located,
  now: number,
  expiresAt: number,
): Promise<boolean> {
  const result = await storage.accounts
    .prepare(
      "UPDATE agent_registrations SET status = 'claimed', agent_id = ?2, agent_region = ?3, claimed_at = ?4, expires_at = ?5, owner_email = NULL WHERE id = ?1 AND status = 'unclaimed'",
    )
    .bind(registrationId, agent.id, agent.region, now, expiresAt)
    .run();
  return result.meta.changes === 1;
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
