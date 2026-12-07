import { newId } from "../../ids.ts";
import type { RegionalStorage } from "../../regions.ts";
import { mcpConsentChoiceSeconds } from "../policy.ts";

/**
 * The registration an Owner made on the claim page, handed to Better Auth's consent that follows
 * it in the same request: Better Auth asks for it by Owner (`postLogin.consentReferenceId`), with
 * nothing of the request at hand. It waits a minute at most, in Better Auth's `verifications`
 * table of the Owner's Home Region, and is taken once.
 */
function identifier(ownerId: string): string {
  return `mcp-consent:${ownerId}`;
}

export async function holdChoice(
  storage: RegionalStorage,
  ownerId: string,
  registrationId: string,
): Promise<void> {
  const now = new Date();
  await storage.accounts.batch([
    storage.accounts
      .prepare("DELETE FROM verifications WHERE identifier = ?1")
      .bind(identifier(ownerId)),
    storage.accounts
      .prepare(
        "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
      )
      .bind(
        newId("ver"),
        identifier(ownerId),
        registrationId,
        new Date(now.getTime() + mcpConsentChoiceSeconds * 1000).toISOString(),
        now.toISOString(),
      ),
  ]);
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

export async function dropChoice(storage: RegionalStorage, ownerId: string): Promise<void> {
  await storage.accounts
    .prepare("DELETE FROM verifications WHERE identifier = ?1")
    .bind(identifier(ownerId))
    .run();
}
