/**
 * The one module that sends email (docs/spec.md, "Further Notes"): through Cloudflare Email
 * Service, from the sending domain `mail.batzar.io`, through its REST API (ADR-0022), which
 * `EMAIL_ACCOUNT_ID` and `EMAIL_API_TOKEN` name. Email is the stated exception to the residency promise (ADR-0001): its delivery log keeps recipients.
 *
 * `EMAIL_DELIVERY` decides what happens to a message:
 * - `send`, in production: it goes out;
 * - `capture`, in the tests: it is kept in `captured`, for the test to read;
 * - anything else, in local development: nothing is sent, and the message is printed.
 */
import { z } from "zod";
import type { Env } from "./env.ts";

/**
 * A sign-in code, a claim link and code sent to the address an Agent named (`service_auth`), an
 * invitation to a Workspace sent to the address a Member named or the email of an Admission from
 * the Waitlist (#280), both counted as `invitation`, the Inbox email that tells an
 * Owner what awaits them (#103), or a notice about the account.
 */
export type EmailKind = "code" | "claim" | "invitation" | "inbox" | "notice";

/**
 * The share of the cap kept for each kind; notices have the rest. No kind spends another's: an
 * Agent that names addresses by the thousand never pauses sign-in, nor does a Member who invites
 * them by the thousand.
 */
const shares = { code: 0.65, claim: 0.1, invitation: 0.05, inbox: 0.1 } as const;

/**
 * `EMAIL_DAILY_CAP`, the emails a deployment may send in 24 hours, or `undefined` when it is
 * not a positive whole number: then no email goes out, and `/auth/code/options` says so.
 */
export function emailCap(env: Pick<Env, "EMAIL_DAILY_CAP">): number | undefined {
  const cap = Number(env.EMAIL_DAILY_CAP);
  return Number.isSafeInteger(cap) && cap > 0 ? cap : undefined;
}

/**
 * Takes one email of a kind from the budget of the last 24 hours, or says no when that kind's
 * share is spent: 65% of `EMAIL_DAILY_CAP` for codes, 10% for claim emails, 5% for invitations,
 * 10% for Inbox emails, 10% for notices. Notices about passkeys and sign-ins then still go out when someone asks for
 * codes by the thousand, notices, which a signed-in Owner can cause, never stop codes, and claim
 * emails, which an Agent causes with no Turnstile in front, never stop either. Invitations go to
 * addresses a Member chose, as claim emails go to addresses an Agent chose, so they have a share
 * of their own rather than the notices', which warn an Owner about their account. Inbox emails,
 * which the Projects' activity causes, have one of their own too, so that a busy Project never
 * pauses sign-in.
 */
export async function takeFromBudget(env: Env, kind: EmailKind): Promise<boolean> {
  const cap = emailCap(env);
  if (cap === undefined) {
    return false;
  }
  return env.STORES.emailBudget.take(kind, shareOf(cap, kind));
}

/** The emails of a kind that its share of the budget still allows over the last 24 hours. */
export async function budgetLeft(env: Env, kind: EmailKind): Promise<number> {
  const cap = emailCap(env);
  if (cap === undefined) {
    return 0;
  }
  return Math.max(0, shareOf(cap, kind) - (await env.STORES.emailBudget.spent(kind)));
}

/** The emails of a kind that `cap` allows in 24 hours. */
function shareOf(cap: number, kind: EmailKind): number {
  const codes = Math.floor(cap * shares.code);
  const claims = Math.floor(cap * shares.claim);
  const invitations = Math.floor(cap * shares.invitation);
  const inboxes = Math.floor(cap * shares.inbox);
  const limits = {
    code: codes,
    claim: claims,
    invitation: invitations,
    inbox: inboxes,
    notice: cap - codes - claims - invitations - inboxes,
  };
  return limits[kind];
}

export interface Email {
  to: string;
  subject: string;
  text: string;
  /**
   * Headers beyond those Email Service sets, such as `List-Unsubscribe`: only those its allowlist
   * accepts, or it refuses the email.
   */
  headers?: Record<string, string>;
}

export const sender = { email: "noreply@mail.batzar.io", name: "Batzar" } as const;

/** The messages kept in `capture` mode, oldest first. */
export const captured: Array<Email> = [];

export async function sendEmail(env: Env, email: Email): Promise<void> {
  if (env.EMAIL_DELIVERY === "send") {
    const { EMAIL_ACCOUNT_ID: account, EMAIL_API_TOKEN: token } = env;
    if (account === undefined || account === "" || token === undefined || token === "") {
      throw new Error("Email Service's REST API needs both EMAIL_ACCOUNT_ID and EMAIL_API_TOKEN.");
    }
    await sendThroughRestApi(account, token, email);
    return;
  }
  if (env.EMAIL_DELIVERY === "capture") {
    captured.push(email);
    return;
  }
  // Local development only: the developer reads the code here. A deployment never logs email.
  // oxlint-disable-next-line eslint/no-console
  console.log(`Email not sent (local development) to ${email.to}: ${email.subject}\n${email.text}`);
}

/** The send operation of Email Service's REST API, for a Cloudflare account. */
export function emailServiceUrl(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`;
}

/** How long Email Service has to answer before the email counts as not sent. */
const emailServiceTimeoutMs = 10_000;

/**
 * Email Service's answer, of which only whether it sent, its error codes, and the recipients it
 * dropped are read.
 */
const Sent = z.object({
  success: z.boolean(),
  errors: z.array(z.object({ code: z.number().nullable().optional() })).optional(),
  result: z
    .object({
      permanent_bounces: z.array(z.string()).optional(),
      suppressed_recipients: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
});

/** Sends an email through the REST API of Email Service, or throws. */
async function sendThroughRestApi(accountId: string, token: string, email: Email): Promise<void> {
  const response = await fetch(emailServiceUrl(accountId), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: { address: sender.email, name: sender.name },
      to: [email.to],
      subject: email.subject,
      text: email.text,
      // Left out of the JSON when the email has none.
      headers: email.headers,
    }),
    // A slow service answers `code_not_sent` in time, rather than holding the request.
    signal: AbortSignal.timeout(emailServiceTimeoutMs),
  });
  const answer = Sent.safeParse(await response.json().catch(() => undefined));
  if (!response.ok || !answer.success || !answer.data.success) {
    // The status and the codes only: the message of an error may name the recipient.
    const codes = answer.success ? (answer.data.errors ?? []).map((error) => error.code) : [];
    throw new Error(
      `Email Service did not send the email: HTTP ${String(response.status)}, codes ${JSON.stringify(codes)}.`,
    );
  }
  // Accepted, but dropped for its one recipient: the email will not arrive.
  const { permanent_bounces: bounced = [], suppressed_recipients: suppressed = [] } =
    answer.data.result ?? {};
  if (bounced.length > 0 || suppressed.length > 0) {
    throw new Error(
      "Email Service did not send the email: the recipient bounced or is suppressed.",
    );
  }
}
