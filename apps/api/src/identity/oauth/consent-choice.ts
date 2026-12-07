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
  const now = new Date();
  const [, inserted] = await storage.accounts.batch([
    storage.accounts
      .prepare("DELETE FROM verifications WHERE identifier = ?1 AND expires_at <= ?2")
      .bind(identifier(ownerId), now.toISOString()),
    storage.accounts
      .prepare(
        "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) SELECT ?1, ?2, ?3, ?4, ?5, ?5 WHERE NOT EXISTS (SELECT 1 FROM verifications WHERE identifier = ?2)",
      )
      .bind(
        newId("ver"),
        identifier(ownerId),
        registrationId,
        new Date(now.getTime() + mcpConsentChoiceSeconds * 1000).toISOString(),
        now.toISOString(),
      ),
  ]);
  return (inserted?.meta.changes ?? 0) === 1;
}

/** The registration chosen for the Owner's consent in progress, if any. */
export async function pendingChoice(
  storage: RegionalStorage,
  ownerId: string,
): Promise<string | undefined> {
  const row = await storage.accounts
    .prepare("SELECT value FROM verifications WHERE identifier = ?1 AND expires_at > ?2")
    .bind(identifier(ownerId), new Date().toISOString())
    .first<{ value: string }>();
  return row?.value;
}

/** Releases the choice of a consent, and only that one. */
export async function dropChoice(
  storage: RegionalStorage,
  ownerId: string,
  registrationId: string,
): Promise<void> {
  await storage.accounts
    .prepare("DELETE FROM verifications WHERE identifier = ?1 AND value = ?2")
    .bind(identifier(ownerId), registrationId)
    .run();
}
