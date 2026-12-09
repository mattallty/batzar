import { DurableObject } from "cloudflare:workers";
import { migrate } from "../project/migrations.ts";
import { Inbox, inboxMigration, inboxSessionsMigration, openKindsMigration } from "./inbox.ts";
import type { Delivery, InboxItem, InboxPage, InboxQuery } from "./inbox.ts";

const ownerMigrations = [inboxMigration(1), openKindsMigration(2), inboxSessionsMigration(3)];

/**
 * The Owner object: one per Owner, in the jurisdiction of its Home Region, which holds the
 * Owner's Inbox (docs/spec.md, "Modules"). Reach it through the `owners` of `regional()`, never
 * through the binding.
 */
export class OwnerObject extends DurableObject<Cloudflare.Env> {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, ownerMigrations);
    });
  }

  deliver(delivery: Delivery): void {
    new Inbox(this.ctx.storage.sql).deliver(delivery);
  }

  settle(key: string, now: number): void {
    new Inbox(this.ctx.storage.sql).settle(key, now);
  }

  settleProject(projectId: string, now: number): void {
    new Inbox(this.ctx.storage.sql).settleProject(projectId, now);
  }

  inbox(page: InboxQuery): InboxPage {
    return new Inbox(this.ctx.storage.sql).list(page);
  }

  /** How many items still await the Owner, in the Project `projectId` or across their Projects. */
  awaiting(projectId?: string): number {
    return new Inbox(this.ctx.storage.sql).awaiting(projectId, undefined);
  }

  handle(id: string, now: number): InboxItem | undefined {
    return new Inbox(this.ctx.storage.sql).handle(id, now, undefined);
  }
}
