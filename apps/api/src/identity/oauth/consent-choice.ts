import { newId } from "../../ids.ts";
import type { RegionalStorage } from "../../regions.ts";
import { mcpConsentChoiceSeconds } from "../policy.ts";

/**
 * The registration an Owner made on the claim page, handed to Better Auth's consent that follows
 * it in the same request: Better Auth asks for it by Owner (`postLogin.consentReferenceId`), with
 * nothing of the request at hand. It waits a minute at most, in Better Auth's `verifications`
 * table of the Owner's Home Region.
 *
 * Since the choice is known by Owner only, an Owner has one consent in progress at a time: a
 * second one, from another tab, is refused while the first holds its choice, so that no client
 * is ever given the Agent another one was meant for.
 */
function identifier(ownerId: string): string {
  return `mcp-consent:${ownerId}`;
}

/** Holds the choice of a consent; `false` when another consent of the Owner holds one. */
export async function holdChoice(
  storage: RegionalStorage,
  ownerId: string,
  registrationId: string,
): Promise<boolean> {
  const now = Date.now();
  return storage.accounts.verifications.hold(
    { id: newId("ver"), identifier: identifier(ownerId), value: registrationId },
    now,
    now + mcpConsentChoiceSeconds * 1000,
  );
}

/** The registration chosen for the Owner's consent in progress, if any. */
export async function pendingChoice(
  storage: RegionalStorage,
  ownerId: string,
): Promise<string | undefined> {
  return storage.accounts.verifications.heldValue(identifier(ownerId), Date.now());
}

/** Releases the choice of a consent, and only that one. */
export async function dropChoice(
  storage: RegionalStorage,
  ownerId: string,
  registrationId: string,
): Promise<void> {
  await storage.accounts.verifications.release(identifier(ownerId), registrationId);
}
