import type { AccountDeletion, AccountDeletionPlan } from "../accounts/store.ts";
import { sendEmail, takeFromBudget } from "../email.ts";
import { regional } from "../regions.ts";
import { logServerEvent } from "../request-log.ts";
import type { Region } from "../regions.ts";
import { deletionEmail } from "./messages.ts";
import type { Env } from "../env.ts";

/**
 * The deletion of an Owner's account (#109, ADR-0027), from the website or from the operator's
 * command: the account store deletes it in one step, then a notice goes to the address it held,
 * which nothing keeps after.
 */

/** What deleting the account of `ownerId` would do now; `undefined` when there is no such Owner. */
export async function accountDeletionPlan(
  env: Env,
  region: Region,
  ownerId: string,
): Promise<AccountDeletionPlan | undefined> {
  return regional(env, region).accounts.owners.deletion(ownerId);
}

/**
 * Deletes the account of `ownerId`, in their Home Region `region`, and tells its address. Only
 * one Region is open (ADR-0021): an Owner's memberships are all in it, so the deletion reaches
 * every Workspace they belong to. `lastOwner` says what becomes of a Workspace of which they are
 * the last `owner`: the website refuses, the operator promotes (`OwnerStore.delete`).
 */
export async function deleteOwnerAccount(
  env: Env,
  region: Region,
  ownerId: string,
  lastOwner: "refuse" | "promote",
): Promise<AccountDeletion> {
  const deleted = await regional(env, region).accounts.owners.delete(
    ownerId,
    Date.now(),
    lastOwner,
  );
  if (deleted.status === "deleted") {
    await sendDeletionNotice(env, deleted.email);
  }
  return deleted;
}

/**
 * The notice of the deletion, while the deployment's budget of notices allows: the address is
 * held in memory only, the account being gone. A notice that cannot go out does not undo the
 * deletion, and is logged without the address.
 */
async function sendDeletionNotice(env: Env, to: string): Promise<void> {
  try {
    if (!(await takeFromBudget(env, "notice"))) {
      logServerEvent({ event: "deletion_notice_not_sent", pid: process.pid, reason: "budget" });
      return;
    }
    await sendEmail(env, deletionEmail(to, env.SITE_ORIGIN));
  } catch {
    // The account is deleted; failing the request would only hide that. The log says so, without
    // the address.
    logServerEvent({ event: "deletion_notice_not_sent", pid: process.pid, reason: "failed" });
  }
}
