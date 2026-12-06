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
/** A sign-in code, or a notice about the account. */
export type EmailKind = "code" | "notice";

/** The share of the daily cap that codes may use; the rest is kept for notices. */
const codeShare = 0.9;

/**
 * Takes one email from the day's budget (`EMAIL_DAILY_CAP`), or says no when the day's emails
 * of that kind are spent. Codes stop at 90% of the cap, so that notices about passkeys and
 * sign-ins still go out when someone asks for codes by the thousand.
 */
export async function takeFromBudget(
  env: Pick<Cloudflare.Env, "EMAIL_BUDGET" | "EMAIL_DAILY_CAP">,
  kind: EmailKind,
): Promise<boolean> {
  const cap = Number.parseInt(env.EMAIL_DAILY_CAP, 10);
  if (!(cap > 0)) {
    return false;
  }
  const limit = kind === "code" ? Math.floor(cap * codeShare) : cap;
  const budget = env.EMAIL_BUDGET.get(env.EMAIL_BUDGET.idFromName("budget"));
  return budget.take(new Date().toISOString().slice(0, 10), limit);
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
