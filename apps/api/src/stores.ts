import type { AccountStore } from "./accounts/store.ts";
import type { DirectoryStore } from "./directory.ts";
import type { InboxEmailStore } from "./inbox/email.ts";
import type { InboxStore } from "./inbox/store.ts";
import type { EmailKind } from "./email.ts";
import type { ProjectStore } from "./project/store.ts";
import type { WaitlistStore } from "./owners/waitlist.ts";
import type { SessionStore } from "./sessions/store.ts";

/**
 * Where the API keeps its state, store by store (ADR-0022): one interface each, implemented on
 * PostgreSQL by the server (src/server/stores.ts).
 */
export interface Stores {
  readonly health: HealthStore;
  /** The global Directory (ADR-0001). */
  readonly directory: DirectoryStore;
  /** The account store: Owners, Workspaces, Agents and their registrations. */
  readonly accounts: AccountStore;
  /** The Projects. */
  readonly projects: ProjectStore;
  /** The Sessions of the Agents. */
  readonly sessions: SessionStore;
  /** The Inboxes of the Agents and the Owners, and the waits on them. */
  readonly inboxes: InboxStore;
  /** The Inbox emails of the Owners: their settings, and when each went out (src/inbox/email.ts). */
  readonly inboxEmails: InboxEmailStore;
  /** The emails sent over the last 24 hours, for the whole deployment (src/email.ts). */
  readonly emailBudget: EmailBudgetStore;
  /** The addresses that wait for an Operator's Admission (src/owners/waitlist.ts). */
  readonly waitlist: WaitlistStore;
}

/** The count of the emails sent over the last 24 hours, per kind, in hourly buckets. */
export interface EmailBudgetStore {
  /** Counts one email of `kind` and says yes, unless `limit` went out in the last 24 hours. */
  take(kind: EmailKind, limit: number): Promise<boolean>;
  /** The emails of `kind` counted over the last 24 hours. */
  spent(kind: EmailKind): Promise<number>;
}

/** Whether a part of the storage answers. */
export type PartStatus = "ok" | "unavailable";

/** The parts of the storage that the health operation probes. */
export interface StorageProbe {
  account_store: PartStatus;
  project_store: PartStatus;
}

/** Probes the storage, for `GET /v1/health`. */
export interface HealthStore {
  probe(): Promise<StorageProbe>;
}
