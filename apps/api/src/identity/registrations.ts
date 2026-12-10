import type { Stores } from "../stores.ts";

/**
 * The registrations of the account store, and the access tokens revoked before their expiry. An
 * `anonymous` registration holds no personal data; a `service_auth` one holds the address of the
 * Owner it was made on behalf of until its Claim. Once claimed, a registration names its Agent.
 */
export type RegistrationType = "anonymous" | "service_auth" | "oauth";

export interface Registration {
  readonly id: string;
  readonly type: RegistrationType;
  readonly status: "unclaimed" | "claimed";
  /** The claimed Agent; `undefined` while unclaimed. */
  readonly agentId: string | undefined;
  /** Milliseconds since the epoch. */
  readonly claimedAt: number | undefined;
  readonly claimTokenExpiresAt: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/**
 * Whether a token names the Agent its registration is claimed for. Tokens issued before the
 * Claim name none, and stop working at the Claim, as auth.md says it revokes them; tokens issued
 * since name the Agent in their `agent_id` claim.
 */
export function namesItsAgent(registration: Registration, agentId: string | undefined): boolean {
  return registration.agentId === agentId;
}

export async function createRegistration(
  storage: Stores,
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
  await storage.accounts.registrations.create({
    ...registration,
    ownerEmail: registration.ownerEmail,
  });
}

/**
 * Stores the registration of an MCP client's grant (ADR-0005): made on the claim page, so claimed
 * at once for `agent`, until `expiresAt`. It has no claim token, since no ceremony is polled.
 */
export async function createOAuthRegistration(
  storage: Stores,
  registration: { id: string; agentId: string; createdAt: number; expiresAt: number },
): Promise<void> {
  await storage.accounts.registrations.createClaimed(registration);
}

/** A registration that is claimed and has not expired at `now`. */
export async function claimedRegistration(
  storage: Stores,
  id: string,
  now: number,
): Promise<Registration | undefined> {
  return storage.accounts.registrations.find(id, now, "claimed");
}

/** Deletes a registration that was never told to anyone, with its claim ceremonies. */
export async function deleteRegistration(storage: Stores, id: string): Promise<void> {
  await storage.accounts.registrations.delete(id);
}

/**
 * The registration of an identity assertion, when it has not expired at `now` and the assertion
 * names the Agent it is claimed for, if any: the Claim issues a new assertion and retires the old.
 */
export async function liveRegistration(
  storage: Stores,
  assertion: { registrationId: string; agentId: string | undefined },
  now: number,
): Promise<Registration | undefined> {
  const registration = await storage.accounts.registrations.find(assertion.registrationId, now);
  return registration && namesItsAgent(registration, assertion.agentId) ? registration : undefined;
}

/**
 * The registration behind an access token, when the token may still be used: the registration
 * has not expired, the token has not been revoked, and it names the Agent the registration is
 * claimed for, if any. One query, on every authenticated call.
 */
export async function registrationForToken(
  storage: Stores,
  token: { registrationId: string; jti: string; agentId: string | undefined },
  now: number,
): Promise<Registration | undefined> {
  const registration = await storage.accounts.registrations.findForToken(
    token.registrationId,
    token.jti,
    now,
  );
  return registration && namesItsAgent(registration, token.agentId) ? registration : undefined;
}

/** Records the revocation of an access token, kept until the token would have expired. Idempotent. */
export async function revokeAccessToken(
  storage: Stores,
  token: { registrationId: string; jti: string; expiresAt: number },
): Promise<void> {
  await storage.accounts.registrations.revokeToken(token);
}

/** The registration whose claim token this is, while the token works. */
export async function registrationForClaimToken(
  storage: Stores,
  claimTokenHash: string,
  now: number,
): Promise<Registration | undefined> {
  return storage.accounts.registrations.findByClaimToken(claimTokenHash, now);
}

/**
 * The address a `service_auth` registration named, while it is unclaimed: only the Owner signed in
 * with it may claim it. `undefined` for an `anonymous` registration, which any Owner may claim.
 */
export async function ownerEmailOf(
  storage: Stores,
  registrationId: string,
): Promise<string | undefined> {
  return storage.accounts.registrations.ownerEmailOf(registrationId);
}

/**
 * Marks an unclaimed registration as claimed by `agentId`, for one year from `now`, and erases the
 * address a `service_auth` registration named, which the Claim no longer needs. Returns `false`
 * when it was claimed already.
 */
export async function markClaimed(
  storage: Stores,
  registrationId: string,
  agentId: string,
  now: number,
  expiresAt: number,
): Promise<boolean> {
  return storage.accounts.registrations.markClaimed(registrationId, agentId, now, expiresAt);
}

/**
 * Deletes the registrations that have expired at `now`, and the revoked tokens that are past
 * their expiry or belong to them. Returns how many registrations were deleted.
 */
export async function purgeExpired(storage: Stores, now: number): Promise<number> {
  return storage.accounts.registrations.purgeExpired(now);
}
