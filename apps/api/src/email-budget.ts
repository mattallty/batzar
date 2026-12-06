import { DurableObject } from "cloudflare:workers";

/** Days of counts kept, for looking back; older ones are deleted as new days start. */
const keptDays = 7;

/**
 * The count of emails sent each day (UTC), in one object for the whole environment, so that
 * sign-in codes stop before the account's daily sending quota is spent and notices still go
 * out (`src/email.ts`). It holds dates and counts only.
 */
export class EmailBudget extends DurableObject<Cloudflare.Env> {
  /** Counts one email on `day` and says yes, unless `limit` went out that day already. */
  async take(day: string, limit: number): Promise<boolean> {
    const sent = (await this.ctx.storage.get<number>(day)) ?? 0;
    if (sent >= limit) {
      return false;
    }
    await this.ctx.storage.put(day, sent + 1);
    if (sent === 0) {
      const days = await this.ctx.storage.list<number>();
      const stale = [...days.keys()].toSorted().slice(0, Math.max(0, days.size - keptDays));
      await this.ctx.storage.delete(stale);
    }
    return true;
  }

  /** The emails counted on `day`. */
  async sent(day: string): Promise<number> {
    return (await this.ctx.storage.get<number>(day)) ?? 0;
  }
}
