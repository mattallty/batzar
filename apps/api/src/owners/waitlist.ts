/**
 * The Waitlist and its Operators (#280, ADR-0033). Creating an Owner account needs an Admission or
 * a pending Invitation to a Workspace; any other address that signs up joins the Waitlist, as does
 * a visitor who leaves their address and a note on the Waitlist's form. An Operator, an Owner whose
 * identifier `OPERATOR_OWNER_IDS` lists, reads the Waitlist and admits or removes entries.
 *
 * An Admission sends one email that asks the address to create its account, counted in the
 * Invitations' share of the email budget (src/email.ts). Past that share, the Admission stands and
 * its email waits, tried again each hour, as the Inbox email does (ADR-0030). An entry is erased
 * when its account is created, when an Operator removes it, or 90 days after an Admission that led
 * to no account. Log lines name an entry by its identifier only.
 */

import type { Env } from "../env.ts";
import { sendEmail, takeFromBudget } from "../email.ts";
import type { Email } from "../email.ts";
import { logServerEvent } from "../request-log.ts";
import { waitlistRetentionDays } from "./policy.ts";

/**
 * How an entry joined: by the Waitlist's form, or by a sign-up with an emailed code, GitHub or
 * Google (ADR-0032).
 */
export type JoinedBy = "form" | "code" | "github" | "google";

/** How an entry joins by signing up, which proves its address. */
export type SignUpMethod = Exclude<JoinedBy, "form">;

/** An entry of the Waitlist, as an Operator reads it. */
export interface WaitlistEntry {
  readonly id: string;
  /** In lowercase. */
  readonly email: string;
  /** What the address would use Batzar for; `null` for an entry that joined by signing up. */
  readonly note: string | null;
  readonly joinedBy: JoinedBy;
  /** Whether the address was proven, by a sign-up's code or a provider that verified it. */
  readonly verified: boolean;
  readonly joinedAt: number;
  readonly admittedAt: number | undefined;
  /** When the Admission's email went out, if it did. */
  readonly emailSentAt: number | undefined;
}

/** The Waitlist, in the account store's database. */
export interface WaitlistStore {
  /**
   * Adds the address with its note, or updates the note of its entry. Nothing happens when an
   * account has the address already.
   */
  join(email: string, note: string, now: number): Promise<void>;

  /**
   * Adds the address as proven, having joined by signing up with `method`, or marks its entry
   * proven: the sign-up of an address neither admitted nor invited.
   */
  holdSignUp(email: string, now: number, method: SignUpMethod): Promise<void>;

  /** Whether an Operator admitted the address. */
  isAdmitted(email: string): Promise<boolean>;

  /** Erases the entry of the address, if any: its account is created. */
  forget(email: string): Promise<void>;

  /** Up to `limit` entries, newest first, older than the entry `before` names when given. */
  list(limit: number, before: string | undefined): Promise<ReadonlyArray<WaitlistEntry>>;

  /** Records the Admission of the entry at `now`, unless it was admitted before. */
  admit(id: string, now: number): Promise<WaitlistEntry | undefined>;

  /** Erases the entry; whether there was one. */
  remove(id: string): Promise<boolean>;

  /** Up to `limit` admitted entries whose email is due at `now`, the oldest Admission first. */
  emailsDue(now: number, limit: number): Promise<ReadonlyArray<string>>;

  /**
   * Takes the Admission's email of the entry, if it is due at `now`, so that no other process
   * sends it before `holdUntil`: the address to send it to, or `undefined`.
   */
  takeEmail(id: string, now: number, holdUntil: number): Promise<string | undefined>;

  /** Marks the Admission's email of the entry sent at `now`. */
  emailSent(id: string, now: number): Promise<void>;

  /** Holds the Admission's email of the entry back until `notBefore`. */
  emailWaits(id: string, notBefore: number): Promise<void>;

  /** Erases the entries admitted before `admittedBefore`. */
  purge(admittedBefore: number): Promise<void>;
}

/**
 * The Operators: the Owner identifiers that `OPERATOR_OWNER_IDS` lists, separated by commas or
 * spaces. Empty or unset, there is none.
 */
export function operatorIds(env: Pick<Env, "OPERATOR_OWNER_IDS">): ReadonlySet<string> {
  return new Set((env.OPERATOR_OWNER_IDS ?? "").split(/[\s,]+/).filter((id) => id !== ""));
}

/** Whether the Owner is an Operator. */
export function isOperator(env: Pick<Env, "OPERATOR_OWNER_IDS">, ownerId: string): boolean {
  return operatorIds(env).has(ownerId);
}

/**
 * Whether the address, in lowercase, may create an Owner account: an Operator admitted it, or it
 * holds a pending Invitation to a Workspace (#94).
 */
export async function mayCreateAccount(env: Env, email: string, now: number): Promise<boolean> {
  if (await env.STORES.waitlist.isAdmitted(email)) {
    return true;
  }
  return (await env.STORES.accounts.invitations.pendingFor(email, now)).length > 0;
}

/** Erases the entries whose Admission is older than `waitlistRetentionDays`. */
export async function purgeWaitlist(env: Pick<Env, "STORES">, now: number): Promise<void> {
  await env.STORES.waitlist.purge(now - waitlistRetentionDays * 24 * 60 * 60 * 1000);
}

/**
 * The email of an Admission: it asks the address to create its account, and says nothing else.
 * It carries no secret: the account is created by proving the address, as any sign-up does.
 */
export function admissionEmail(to: string, origin: string): Email {
  return {
    to,
    subject: "You can now create your Batzar account",
    text: [
      "You asked to join Batzar, and you can now create your account.",
      "",
      `Sign up at ${origin}/sign-in with this address: an emailed code will prove it is yours.`,
      "",
      `If you did not ask to join ${new URL(origin).host}, ignore this email: no account is made without the code.`,
    ].join("\n"),
  };
}

/**
 * How long a process holds an Admission's email it took while it sends it: should the process
 * stop halfway, another sends it after this.
 */
const sendingHoldMs = 10 * 60 * 1000;

/** How long an email that the budget refused waits before another try: it spent nothing. */
export const admissionEmailRetryMs = 60 * 60 * 1000;

/**
 * How long an email that Email Service did not send waits: it spent its share, so an address that
 * bounces for ever costs one email a day, as for the Inbox email (ADR-0030).
 */
const admissionEmailFailedRetryMs = 24 * 60 * 60 * 1000;

/** How many Admissions' emails a run of the jobs sends at most: the next run takes the rest. */
const batch = 50;

/**
 * Sends the email of the entry's Admission if it is due at `now` and the Invitations' share of the
 * budget has room: whether it went out. Otherwise it waits an hour, or a day if Email Service did
 * not send it.
 */
export async function sendAdmissionEmail(env: Env, id: string, now: number): Promise<boolean> {
  const store = env.STORES.waitlist;
  const email = await store.takeEmail(id, now, now + sendingHoldMs);
  if (email === undefined) {
    return false;
  }
  if (!(await takeFromBudget(env, "invitation"))) {
    await store.emailWaits(id, now + admissionEmailRetryMs);
    logServerEvent({
      event: "admission_email_not_sent",
      pid: process.pid,
      entry_id: id,
      reason: "budget",
    });
    return false;
  }
  try {
    await sendEmail(env, admissionEmail(email, new URL(env.SITE_ORIGIN).origin));
  } catch {
    await store.emailWaits(id, now + admissionEmailFailedRetryMs);
    logServerEvent({
      event: "admission_email_not_sent",
      pid: process.pid,
      entry_id: id,
      reason: "failed",
    });
    return false;
  }
  await store.emailSent(id, now);
  return true;
}

/** Sends the Admissions' emails due at `now`, as each process does beside its jobs. */
export async function sendAdmissionEmails(env: Env, now: number): Promise<void> {
  for (const id of await env.STORES.waitlist.emailsDue(now, batch)) {
    await sendAdmissionEmail(env, id, now);
  }
}
