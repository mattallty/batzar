import { DurableObject } from "cloudflare:workers";
import type { EmailKind } from "./email.ts";

/** The window the sending quota is counted over: the last 24 hours, in hourly buckets. */
const windowHours = 24;

/** The bucket of an instant: its kind and its hour, such as `code:2026-12-06T13`. */
function bucket(kind: EmailKind, at: Date): string {
  return `${kind}:${at.toISOString().slice(0, 13)}`;
}

/**
 * The count of emails sent in each environment over the last 24 hours, per kind, in one object
 * for the whole environment, so that sign-in codes stop before the account's sending quota is
 * spent and notices have a share of their own (`src/email.ts`). Cloudflare does not say whether
 * its daily quota is a calendar day or a sliding one, so the window slides. It holds kinds, hours
 * and counts only.
 */
export class EmailBudget extends DurableObject<Cloudflare.Env> {
  /** Counts one email of `kind` and says yes, unless `limit` went out in the last 24 hours. */
  async take(kind: EmailKind, limit: number, now = Date.now()): Promise<boolean> {
    const counts = await this.ctx.storage.list<number>({ prefix: `${kind}:` });
    const oldest = bucket(kind, new Date(now - (windowHours - 1) * 3600 * 1000));
    let sent = 0;
    const stale: Array<string> = [];
    for (const [key, count] of counts) {
      if (key < oldest) {
        stale.push(key);
      } else {
        sent += count;
      }
    }
    if (stale.length > 0) {
      await this.ctx.storage.delete(stale.slice(0, 128));
    }
    if (sent >= limit) {
      return false;
    }
    const current = bucket(kind, new Date(now));
    await this.ctx.storage.put(current, (counts.get(current) ?? 0) + 1);
    return true;
  }

  /** The emails of `kind` counted over the last 24 hours. */
  async sent(kind: EmailKind, now = Date.now()): Promise<number> {
    const counts = await this.ctx.storage.list<number>({ prefix: `${kind}:` });
    const oldest = bucket(kind, new Date(now - (windowHours - 1) * 3600 * 1000));
    let sent = 0;
    for (const [key, count] of counts) {
      if (key >= oldest) {
        sent += count;
      }
    }
    return sent;
  }
}
