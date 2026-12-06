import type { Email } from "../email.ts";

/**
 * The emails Owner sign-in sends. Each says what happened and what to do if it was not the
 * Owner. None carries a link that signs in: a code is typed, so that it works when the email
 * is read on another device (ADR-0012).
 */
export function codeEmail(to: string, code: string, origin: string): Email {
  return {
    to,
    subject: `${code} is your Batzar sign-in code`,
    text: [
      `Your Batzar sign-in code is ${code}.`,
      "",
      "It is valid for five minutes. Type it on the page that asked for it.",
      "",
      `If you did not try to sign in to ${new URL(origin).host}, ignore this email: nobody can sign in without the code.`,
    ].join("\n"),
  };
}

export type Notice = "passkey-added" | "passkey-removed" | "signed-in-by-code";

const notices: Record<Notice, { subject: string; what: string }> = {
  "passkey-added": {
    subject: "A passkey was added to your Batzar account",
    what: "A passkey was added to your Batzar account.",
  },
  "passkey-removed": {
    subject: "A passkey was removed from your Batzar account",
    what: "A passkey was removed from your Batzar account.",
  },
  "signed-in-by-code": {
    subject: "New sign-in to your Batzar account",
    what: "Someone signed in to your Batzar account with an emailed code, which is how a device without one of your passkeys gets in.",
  },
};

export function noticeEmail(to: string, notice: Notice, origin: string): Email {
  const { subject, what } = notices[notice];
  return {
    to,
    subject,
    text: [
      what,
      "",
      `If it was you, there is nothing to do. If not, sign in at ${origin}/account, remove the passkeys you do not recognise, and secure your mailbox: the emailed code is how anyone gets into your account.`,
    ].join("\n"),
  };
}
