/**
 * The one module that sends email (docs/spec.md, "Further Notes"): through the `send_email`
 * binding of Cloudflare Email Service, from the sending domain `mail.batzar.io`. Email is the
 * stated exception to the residency promise (ADR-0001): its delivery log keeps recipients.
 *
 * `EMAIL_DELIVERY` decides what happens to a message:
 * - `send`, in staging and production: it goes out;
 * - `capture`, in the tests: it is kept in `captured`, for the test to read;
 * - anything else, in local development: nothing is sent, and the message is printed.
 */
/**
 * A sign-in code, a claim link and code sent to the address an Agent named (`service_auth`), or
 * a notice about the account.
 */
export type EmailKind = "code" | "claim" | "notice";

/**
 * The share of the cap kept for each kind; notices have the rest. No kind spends another's: an
 * Agent that names addresses by the thousand never pauses sign-in.
 */
const shares = { code: 0.8, claim: 0.1 } as const;

/**
 * `EMAIL_DAILY_CAP`, the emails a deployment may send in 24 hours, or `undefined` when it is
 * not a positive whole number: then no email goes out, and `/auth/code/options` says so.
 */
export function emailCap(env: Pick<Cloudflare.Env, "EMAIL_DAILY_CAP">): number | undefined {
  const cap = Number(env.EMAIL_DAILY_CAP);
  return Number.isSafeInteger(cap) && cap > 0 ? cap : undefined;
}

/**
 * Takes one email of a kind from the budget of the last 24 hours, or says no when that kind's
 * share is spent: 80% of `EMAIL_DAILY_CAP` for codes, 10% for claim emails, 10% for notices.
 * Notices about passkeys and sign-ins then still go out when someone asks for codes by the
 * thousand, notices, which a signed-in Owner can cause, never stop codes, and claim emails, which
 * an Agent causes with no Turnstile in front, never stop either.
 */
export async function takeFromBudget(
  env: Pick<Cloudflare.Env, "EMAIL_BUDGET" | "EMAIL_DAILY_CAP">,
  kind: EmailKind,
): Promise<boolean> {
  const cap = emailCap(env);
  if (cap === undefined) {
    return false;
  }
  const codes = Math.floor(cap * shares.code);
  const claims = Math.floor(cap * shares.claim);
  const limits = { code: codes, claim: claims, notice: cap - codes - claims };
  const limit = limits[kind];
  const budget = env.EMAIL_BUDGET.get(env.EMAIL_BUDGET.idFromName("budget"));
  return budget.take(kind, limit);
}

export interface Email {
  to: string;
  subject: string;
  text: string;
}

export const sender = { email: "noreply@mail.batzar.io", name: "Batzar" } as const;

/** The messages kept in `capture` mode, oldest first. */
export const captured: Array<Email> = [];

export async function sendEmail(
  env: Pick<Cloudflare.Env, "EMAIL" | "EMAIL_DELIVERY">,
  email: Email,
): Promise<void> {
  if (env.EMAIL_DELIVERY === "send") {
    await env.EMAIL.send({ from: sender, to: email.to, subject: email.subject, text: email.text });
    return;
  }
  if (env.EMAIL_DELIVERY === "capture") {
    captured.push(email);
    return;
  }
  // Local development only: the developer reads the code here. Deployed Workers never log email.
  // oxlint-disable-next-line eslint/no-console
  console.log(`Email not sent (local development) to ${email.to}: ${email.subject}\n${email.text}`);
}
