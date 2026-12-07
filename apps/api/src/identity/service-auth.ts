import { sendEmail, takeFromBudget } from "../email.ts";
import type { Email } from "../email.ts";
import { siteOrigin } from "../owners/auth.ts";
import { emailKey } from "../owners/signing.ts";
import { regional, regions } from "../regions.ts";
import type { Region, RegionalBindings, RegionalStorage } from "../regions.ts";
import { startClaim } from "./claims.ts";
import type { StartedClaim } from "./claims.ts";

/**
 * Registration on behalf of an Owner (auth.md `service_auth`, ADR-0005): the Agent names its
 * human's email address, and this service emails that address the claim link and code. The
 * registration and the address are stored in the Home Region of the Owner the address belongs
 * to, or in the Region named at registration when it belongs to none, and never in the Directory
 * (ADR-0001). The Agent learns neither which, nor whether the address has an account.
 */

/** The Home Region of the Owner whose address this is, if any. Both Regions are always asked. */
export async function homeRegionOf(
  env: RegionalBindings,
  email: string,
): Promise<Region | undefined> {
  const found = await Promise.all(
    regions.map(async (region) => ({
      region,
      row: await regional(env, region)
        .accounts.prepare("SELECT 1 FROM owners WHERE email = ?1")
        .bind(email)
        .first(),
    })),
  );
  return found.find(({ row }) => row !== null)?.region;
}

/**
 * The email that asks an address to claim an Agent. Its link opens the claim page, which sends
 * whoever is not signed in through sign-in, or sign-up for an address with no account yet, and
 * then back to the page.
 */
export function claimEmail(
  to: string,
  code: string,
  link: string,
  hasAccount: boolean,
  minutes: number,
): Email {
  const host = new URL(link).host;
  return {
    to,
    subject: `${code} is the code to claim an Agent on Batzar`,
    text: [
      `An AI agent registered on Batzar on your behalf and asks you to claim it: you would become accountable for what it writes, and you would choose what it may reach.`,
      "",
      `To claim it, open ${link}`,
      hasAccount
        ? "sign in to your account, and type the code"
        : `create your account with this address (you choose the Region that stores it), and type the code`,
      "",
      `    ${code}`,
      "",
      `The code is valid for ${minutes} minutes. If it expires, ask the agent for a new one.`,
      "",
      `If you do not know this agent, ignore this email: nothing happens on ${host} unless the code is typed by someone signed in with this address.`,
    ].join("\n"),
  };
}

/** Why a claim email did not go out, said to the Agent. */
export type NotSent = "rate_limited" | "paused" | "failed";

/**
 * Starts a claim ceremony for a `service_auth` registration and emails its link and code to the
 * address the registration names, before the ceremony is stored: when sending fails, the ceremony
 * in progress, whose code may already be in the mailbox, keeps working. Sending is limited per
 * address, with Cloudflare's rate limiter keyed by an HMAC of the address, whose count does not
 * depend on the Region and so says nothing about an account; and by the claim emails' own share of
 * the daily budget, so that they never pause sign-in codes. Returns the ceremony, which the Agent
 * is told too, or why no email went out.
 */
export async function emailClaim(
  env: Cloudflare.Env,
  storage: RegionalStorage,
  registration: { id: string; claimTokenExpiresAt: number },
  owner: { email: string; hasAccount: boolean },
  now: number,
): Promise<{ sent: true; attempt: StartedClaim; link: string } | { sent: false; why: NotSent }> {
  const limited = await env.CODE_EMAIL_RATE_LIMIT.limit({
    key: `claim-${await emailKey(env, owner.email)}`,
  });
  if (!limited.success) {
    return { sent: false, why: "rate_limited" };
  }
  if (!(await takeFromBudget(env, "claim"))) {
    return { sent: false, why: "paused" };
  }
  try {
    const attempt = await startClaim(env, storage, registration, now, async (started) => {
      const minutes = Math.round((started.expiresAt - now) / 60_000);
      const link = claimLink(env, started.linkToken);
      await sendEmail(
        env,
        claimEmail(owner.email, started.userCode, link, owner.hasAccount, minutes),
      );
    });
    return { sent: true, attempt, link: claimLink(env, attempt.linkToken) };
  } catch {
    return { sent: false, why: "failed" };
  }
}

/** The claim page's address for a ceremony, on the website. */
export function claimLink(env: Pick<Cloudflare.Env, "SITE_ORIGIN">, linkToken: string): string {
  const link = new URL("/claim", siteOrigin(env));
  link.searchParams.set("attempt", linkToken);
  return link.toString();
}
