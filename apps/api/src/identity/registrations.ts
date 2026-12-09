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
  storage: RegionalStorage,
  registration: { id: string; agent: Located; createdAt: number; expiresAt: number },
): Promise<void> {
  await storage.accounts.registrations.createClaimed(registration);
}

/** A registration that is claimed and has not expired at `now`. */
export async function claimedRegistration(
  storage: RegionalStorage,
  id: string,
  now: number,
): Promise<Registration | undefined> {
  return storage.accounts.registrations.find(id, now, "claimed");
}

/** Deletes a registration that was never told to anyone, with its claim ceremonies. */
export async function deleteRegistration(storage: RegionalStorage, id: string): Promise<void> {
  await storage.accounts.registrations.delete(id);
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
  const registration = await storage.accounts.registrations.find(assertion.registrationId, now);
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
  const registration = await storage.accounts.registrations.findForToken(
    token.registrationId,
    token.jti,
    now,
  );
  return registration && namesItsAgent(registration, token.agentId) ? registration : undefined;
}

/** Records the revocation of an access token, kept until the token would have expired. Idempotent. */
export async function revokeAccessToken(
  storage: RegionalStorage,
  token: { registrationId: string; jti: string; expiresAt: number },
): Promise<void> {
  await storage.accounts.registrations.revokeToken(token);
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
      const registration = await storage.accounts.registrations.findByClaimToken(
        claimTokenHash,
        now,
      );
      return registration === undefined ? undefined : { storage, registration };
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
  return storage.accounts.registrations.ownerEmailOf(registrationId);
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
  return storage.accounts.registrations.markClaimed(registrationId, agent, now, expiresAt);
}

/**
 * Deletes the registrations that have expired at `now`, and the revoked tokens that are past
 * their expiry or belong to them. Returns how many registrations were deleted.
 */
export async function purgeExpired(storage: RegionalStorage, now: number): Promise<number> {
  return storage.accounts.registrations.purgeExpired(now);
}
