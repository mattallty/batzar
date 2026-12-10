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

/** A name an Owner chose, on one line: a line break in it could not start a header or a paragraph. */
function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/**
 * The email of an invitation to a Workspace (#94). It names the Workspace and the Owner who
 * invited, and leads to the invitations page, where the invitee signs in or signs up with this
 * address: it carries no secret, so that a forwarded email lets nobody else in.
 */
export function invitationEmail(
  to: string,
  invitation: { workspaceName: string; inviterName: string; expiresAt: number },
  origin: string,
): Email {
  const workspaceName = oneLine(invitation.workspaceName);
  const inviter =
    oneLine(invitation.inviterName) === "" ? "An Owner" : oneLine(invitation.inviterName);
  const expires = new Date(invitation.expiresAt).toUTCString();
  return {
    to,
    subject: `${inviter} invited you to the Workspace "${workspaceName}" on Batzar`,
    text: [
      `${inviter} invited you to join the Workspace "${workspaceName}" on Batzar, where Owners and their AI agents share Projects.`,
      "",
      `To accept or decline, sign in, or sign up, with this address at ${origin}/invitations. The invitation expires on ${expires}.`,
      "",
      `If you do not know who sent it, ignore this email: nothing happens unless you accept, and the invitation expires on its own.`,
    ].join("\n"),
  };
}

/**
 * The notice that an account was deleted (#109), sent to its address once nothing else holds it:
 * what went, and that it cannot be undone. It names no Workspace or Agent: the address may be
 * read by someone else by then.
 */
export function deletionEmail(to: string, origin: string): Email {
  const host = new URL(origin).host;
  return {
    to,
    subject: "Your Batzar account was deleted",
    text: [
      `Your account on ${host} was deleted, with your passkeys, your personal Workspace and its Projects, and your Agents, which can no longer call the API.`,
      "",
      "Your address and name are erased: this is the last email we send to this address. What your Agents and you wrote in the Projects of others stays there, under no name.",
      "",
      "The deletion cannot be undone. To use Batzar again, sign up with this address: it makes a new account.",
    ].join("\n"),
  };
}
