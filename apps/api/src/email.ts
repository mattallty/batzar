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
