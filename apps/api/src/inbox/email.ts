/**
 * The Inbox email (#103, ADR-0030): it tells an Owner who is not watching the website how many
 * items await them in their Inbox, by kind and by Project, and leads to the Inbox page. It goes out
 * a delay after the first item that waits, an hour unless the Owner chose otherwise, at most once in
 * 24 hours, and only counts the items that arrived since the last one and still wait: an Owner who
 * handles everything in time gets nothing. It names the Projects concerned and carries nothing else
 * written in them, no Message body and no Thread title (ADR-0001). It spends a share of the email
 * budget of its own (src/email.ts), and its log lines name the Owner by identifier only.
 */

import type { Env } from "../env.ts";
import { sendEmail, takeFromBudget } from "../email.ts";
import type { Email } from "../email.ts";
import { authSecret, keyedHash } from "../owners/signing.ts";
import { logServerEvent } from "../request-log.ts";
import type { ItemKind } from "./inbox.ts";

/** The delays an Owner may choose, in minutes: from a quarter of an hour to a day. */
export const inboxEmailDelays = [15, 60, 240, 1440] as const;

/** The delay of an Owner who chose none: an hour after the first item that waits. */
export const defaultInboxEmailDelay = 60;

/** The least time between two Inbox emails to one Owner: 24 hours. */
export const inboxEmailEveryMs = 24 * 60 * 60 * 1000;

/**
 * How long an email that the budget refused waits before another try: it spent nothing. One that
 * Email Service did not send spent its share, and waits `inboxEmailEveryMs`, so that an address
 * that bounces for ever costs one email a day, as any Owner does.
 */
export const inboxEmailRetryMs = 60 * 60 * 1000;

/** How many Owners a run of the jobs emails at most: the next run takes the rest. */
const batch = 50;

/** How many Projects an email names; it counts the others. */
const projectsNamed = 10;

/** An Owner's choice: off, or the delay in minutes after the first item that waits. */
export interface InboxEmailSettings {
  readonly enabled: boolean;
  readonly delayMinutes: number;
}

/** The items of one kind that await an Owner in one Project. */
export interface AwaitingCount {
  readonly projectId: string;
  /** The Project's name, or `undefined` when it is gone. */
  readonly projectName: string | undefined;
  readonly kind: ItemKind;
  readonly count: number;
}

/** An Inbox email that is due, taken by one process: to whom, and what awaits them. */
export interface InboxDigest {
  readonly ownerId: string;
  readonly email: string;
  readonly delayMinutes: number;
  readonly counts: ReadonlyArray<AwaitingCount>;
  /** When the email before this one went out, to give back if this one does not. */
  readonly previousSentAt: number | undefined;
}

/** The Inbox emails of the Owners: their settings, and when each was last sent. */
export interface InboxEmailStore {
  /** The Owner's settings, the default ones where they chose none. */
  settings(ownerId: string): Promise<InboxEmailSettings>;

  /** Keeps the Owner's settings. */
  set(ownerId: string, settings: InboxEmailSettings): Promise<void>;

  /** Turns the Owner's Inbox email off, keeping their delay; an unknown Owner is ignored. */
  turnOff(ownerId: string): Promise<void>;

  /** Up to `limit` Owners whose Inbox email is due at `now`, the longest waiting first. */
  due(now: number, limit: number): Promise<ReadonlyArray<string>>;

  /**
   * Takes the Owner's Inbox email if it is still due at `now`, and marks it sent at `now`, so that
   * no other process sends it; `undefined` if it is not due any more.
   */
  take(ownerId: string, now: number): Promise<InboxDigest | undefined>;

  /**
   * Undoes `take` for an email that did not go out: the email before stays the last one, and none
   * is due before `notBefore`.
   */
  giveBack(ownerId: string, previousSentAt: number | undefined, notBefore: number): Promise<void>;
}

/** What each kind of item asks of an Owner, for one item and for several. */
const kindNames: Record<ItemKind, readonly [string, string]> = {
  addressed: ["Message addressed to you", "Messages addressed to you"],
  ack_required: ["Message to acknowledge", "Messages to acknowledge"],
  review_requested: ["result to review", "results to review"],
  review_unmet: ["result nobody may review", "results nobody may review"],
  lease_expiring: ["Lease about to lapse", "Leases about to lapse"],
  lease_lapsed: ["Lease that lapsed", "Leases that lapsed"],
  task_ready: ["parked Task ready again", "parked Tasks ready again"],
  task_landed: ["Task done after your approval", "Tasks done after your approval"],
  task_reviewed: ["verdict on a Task", "verdicts on a Task"],
};

/** A name an Owner chose, on one line, in quotes: it cannot start a paragraph of its own. */
function quoted(name: string): string {
  return `"${name.replaceAll(/\s+/g, " ").trim()}"`;
}

function counted(count: number, [one, many]: readonly [string, string]): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

function delayText(minutes: number): string {
  if (minutes % 60 !== 0) {
    return `${String(minutes)} minutes`;
  }
  const hours = minutes / 60;
  return hours === 1 ? "an hour" : hours === 24 ? "a day" : `${String(hours)} hours`;
}

/**
 * The address that turns the Owner's Inbox email off without signing in (RFC 8058): on the
 * website's origin, which passes `/auth/*` to the API, with a token that only this deployment
 * signs. It turns the email off and nothing else, so it never expires.
 */
export async function unsubscribeUrl(
  env: Pick<Env, "AUTH_SECRET" | "SITE_ORIGIN">,
  ownerId: string,
): Promise<string> {
  const url = new URL("/auth/inbox-email/unsubscribe", env.SITE_ORIGIN);
  url.searchParams.set("token", `${ownerId}.${await unsubscribeMac(env, ownerId)}`);
  return url.toString();
}

async function unsubscribeMac(env: Pick<Env, "AUTH_SECRET">, ownerId: string): Promise<string> {
  return (await keyedHash(authSecret(env), `inbox-email-unsubscribe:${ownerId}`)).slice(0, 32);
}

/** The Owner a token of `unsubscribeUrl` names, or `undefined` when this deployment did not sign it. */
export async function ownerOfUnsubscribe(
  env: Pick<Env, "AUTH_SECRET">,
  token: string,
): Promise<string | undefined> {
  const match = /^(own_[0-9A-Za-z]{1,64})\.([0-9a-f]{32})$/.exec(token);
  if (match === null) {
    return undefined;
  }
  const [, ownerId = "", mac = ""] = match;
  const expected = await unsubscribeMac(env, ownerId);
  // Compared as keyed hashes of both, so that the time taken says nothing of the expected one.
  const secret = authSecret(env);
  const [given, wanted] = await Promise.all([keyedHash(secret, mac), keyedHash(secret, expected)]);
  return given === wanted ? ownerId : undefined;
}

/**
 * The Inbox email of `digest`: how many items await, by Project and kind, the Inbox page, how to
 * change how often it comes, and the one-click unsubscribe header.
 */
export function inboxEmail(digest: InboxDigest, origin: string, unsubscribe: string): Email {
  const total = digest.counts.reduce((sum, count) => sum + count.count, 0);
  const byProject = new Map<string, Array<AwaitingCount>>();
  for (const count of digest.counts) {
    byProject.set(count.projectId, [...(byProject.get(count.projectId) ?? []), count]);
  }
  const projects = [...byProject.values()].sort(
    (a, b) =>
      b.reduce((sum, count) => sum + count.count, 0) -
        a.reduce((sum, count) => sum + count.count, 0) ||
      (a[0]?.projectId ?? "").localeCompare(b[0]?.projectId ?? ""),
  );
  const lines: Array<string> = [
    `${counted(total, ["item awaits", "items await"])} you in your Batzar Inbox:`,
  ];
  for (const counts of projects.slice(0, projectsNamed)) {
    const name = counts[0]?.projectName;
    lines.push("", name === undefined ? "In a Project:" : `In the Project ${quoted(name)}:`);
    for (const count of counts.sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))) {
      lines.push(`- ${counted(count.count, kindNames[count.kind])}`);
    }
  }
  const others = projects.slice(projectsNamed);
  if (others.length > 0) {
    const items = others.flat().reduce((sum, count) => sum + count.count, 0);
    lines.push(
      "",
      `And ${counted(items, ["item", "items"])} in ${counted(others.length, ["other Project", "other Projects"])}.`,
    );
  }
  lines.push(
    "",
    `Read and handle them at ${origin}/inbox.`,
    "",
    `This email comes ${delayText(digest.delayMinutes)} after an item arrives in your Inbox and still waits, at most once a day. To change that, or turn it off, go to ${origin}/account. To turn it off at once: ${unsubscribe}`,
  );
  return {
    to: digest.email,
    subject:
      total === 1 ? "1 item awaits you on Batzar" : `${String(total)} items await you on Batzar`,
    text: lines.join("\n"),
    headers: {
      "List-Unsubscribe": `<${unsubscribe}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

/**
 * Sends the Inbox emails due at `now`, as each process does beside its jobs. An email the budget
 * refuses is given back and tried again an hour later; one that does not go out, a day later.
 */
export async function sendInboxEmails(env: Env, now: number): Promise<void> {
  const store = env.STORES.inboxEmails;
  const owners = await store.due(now, batch);
  for (const ownerId of owners) {
    const digest = await store.take(ownerId, now);
    if (digest === undefined) {
      continue;
    }
    if (!(await takeFromBudget(env, "inbox"))) {
      await store.giveBack(ownerId, digest.previousSentAt, now + inboxEmailRetryMs);
      logServerEvent({
        event: "inbox_email_not_sent",
        pid: process.pid,
        owner_id: ownerId,
        reason: "budget",
      });
      continue;
    }
    try {
      await sendEmail(env, inboxEmail(digest, env.SITE_ORIGIN, await unsubscribeUrl(env, ownerId)));
    } catch {
      await store.giveBack(ownerId, digest.previousSentAt, now + inboxEmailEveryMs);
      logServerEvent({
        event: "inbox_email_not_sent",
        pid: process.pid,
        owner_id: ownerId,
        reason: "failed",
      });
    }
  }
}
