import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../app.ts";
import { budgetLeft } from "../email.ts";
import { failure, ownerOfChange, readJson } from "../identity/claim-page.ts";
import type { Checked, Owner } from "../identity/claim-page.ts";
import { waitlistNoteLength } from "./policy.ts";
import { checkHumanWithinLimits, currentOwner } from "./routes.ts";
import { isOperator, sendAdmissionEmail } from "./waitlist.ts";
import type { WaitlistEntry } from "./waitlist.ts";

/**
 * The Waitlist (#280, ADR-0033), on the website's origin, outside `/v1` and the OpenAPI document:
 * a visitor joins it from the website, and an Operator reads it there. No Agent reaches it.
 *
 * - `POST /auth/waitlist` joins it, with an address, a note and a Turnstile token;
 * - `GET /auth/operator/waitlist` lists it, newest first, for an Operator;
 * - `POST /auth/operator/waitlist/:id/admit` admits an entry;
 * - `DELETE /auth/operator/waitlist/:id` removes one.
 */
type WaitlistContext = Context<ApiEnv>;

const Joining = z.object({
  email: z.email().max(254),
  note: z.string().trim().min(1).max(waitlistNoteLength),
  turnstile_token: z.string().min(1).max(4096),
});

/** How many entries a page of the Waitlist holds at most, and by default. */
const pageMax = 200;
const pageDefault = 50;

const Page = z.object({
  limit: z.coerce.number().int().min(1).max(pageMax).default(pageDefault),
  cursor: z
    .string()
    .regex(/^wle_[0-9A-Z]{26}$/)
    .optional(),
});

function operatorRequired(c: WaitlistContext) {
  return failure(
    c,
    403,
    "operator_required",
    "Only an Operator reads the Waitlist and admits or removes its entries.",
    "Ask one of the people who run this Batzar.",
  );
}

function entryNotFound(c: WaitlistContext) {
  return failure(
    c,
    404,
    "waitlist_entry_not_found",
    "No Waitlist entry has this identifier: it may have been removed, or its account created.",
    "List the Waitlist again.",
  );
}

/** The Operator signed in on this browser, for a read: refused for anyone else. */
async function operatorReading(c: WaitlistContext): Promise<Checked<Owner>> {
  const owner = await currentOwner(c);
  if (owner === undefined) {
    return {
      ok: false,
      refusal: failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in."),
    };
  }
  for (const header of owner.setCookies) {
    c.header("Set-Cookie", header, { append: true });
  }
  return isOperator(c.env, owner.ownerId)
    ? { ok: true, value: owner }
    : { ok: false, refusal: operatorRequired(c) };
}

/** The Operator signed in on this browser, for a change from the website: refused otherwise. */
async function operatorChanging(c: WaitlistContext): Promise<Checked<Owner>> {
  const signedIn = await ownerOfChange(c);
  if (!signedIn.ok) {
    return signedIn;
  }
  return isOperator(c.env, signedIn.value.ownerId)
    ? signedIn
    : { ok: false, refusal: operatorRequired(c) };
}

function iso(time: number | undefined): string | null {
  return time === undefined ? null : new Date(time).toISOString();
}

/** An entry as the Operator page shows it. */
function shownEntry(entry: WaitlistEntry) {
  return {
    id: entry.id,
    email: entry.email,
    note: entry.note,
    joined_by: entry.joinedBy,
    verified: entry.verified,
    joined_at: new Date(entry.joinedAt).toISOString(),
    admitted: entry.admittedAt !== undefined,
    admitted_at: iso(entry.admittedAt),
    email_sent: entry.emailSentAt !== undefined,
    email_sent_at: iso(entry.emailSentAt),
  };
}

export function registerWaitlist(api: Api): void {
  api.post("/auth/waitlist", async (c) => {
    const body = await readJson(c, Joining);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        `Send a JSON object with the fields email, note (what you would use Batzar for, at most ${String(waitlistNoteLength)} characters) and turnstile_token.`,
        'For example {"email":"ada@example.com","note":"Coordinating my coding agents","turnstile_token":"…"}.',
      );
    }
    const email = body.email.toLowerCase();
    const checked = await checkHumanWithinLimits(c, body.turnstile_token, email, "waitlist");
    switch (checked) {
      case "not_set_up":
        return failure(
          c,
          503,
          "waitlist_unavailable",
          "The Waitlist is not set up on this server.",
          "Try again later.",
        );
      case "unavailable":
        c.header("Retry-After", "60");
        return failure(
          c,
          503,
          "waitlist_unavailable",
          "The check that a person is asking could not be made right now.",
          "Try again in a minute.",
        );
      case "failed":
        return failure(
          c,
          403,
          "challenge_failed",
          "The check that a person is asking failed or expired.",
          "Reload the page and try again.",
        );
      case "rate_limited":
        c.header("Retry-After", "60");
        return failure(
          c,
          429,
          "rate_limited",
          "Too many requests were made for this address or from this network.",
          "Wait a minute, then try again.",
        );
      case "passed":
        break;
    }
    // The same answer whether the address was on the Waitlist, admitted, or has an account: it
    // tells nothing of the addresses known. No email goes out.
    await c.env.STORES.waitlist.join(email, body.note, Date.now());
    c.header("Cache-Control", "no-store");
    return c.json({ received: true }, 202);
  });

  api.get("/auth/operator/waitlist", async (c) => {
    const operator = await operatorReading(c);
    if (!operator.ok) {
      return operator.refusal;
    }
    const page = Page.safeParse({
      limit: c.req.query("limit"),
      cursor: c.req.query("cursor"),
    });
    if (!page.success) {
      return failure(
        c,
        400,
        "invalid_request",
        `limit is a whole number from 1 to ${String(pageMax)}, and cursor the next_cursor of a page.`,
        "Leave both out for the newest entries.",
      );
    }
    const { limit, cursor } = page.data;
    // One more than asked, to know whether a next page exists.
    const entries = await c.env.STORES.waitlist.list(limit + 1, cursor);
    const shown = entries.slice(0, limit);
    c.header("Cache-Control", "no-store");
    return c.json({
      entries: shown.map(shownEntry),
      next_cursor: entries.length > limit ? (shown.at(-1)?.id ?? null) : null,
      // How many Admissions' emails can still go out today, in the Invitations' share.
      invitation_emails_left: await budgetLeft(c.env, "invitation"),
    });
  });

  api.post("/auth/operator/waitlist/:id/admit", async (c) => {
    const operator = await operatorChanging(c);
    if (!operator.ok) {
      return operator.refusal;
    }
    const id = c.req.param("id");
    const now = Date.now();
    const admitted = await c.env.STORES.waitlist.admit(id, now);
    if (admitted === undefined) {
      return entryNotFound(c);
    }
    // The Admission stands whether its email goes out now or later (ADR-0030's retries).
    const sent = await sendAdmissionEmail(c.env, id, now);
    c.header("Cache-Control", "no-store");
    return c.json(
      shownEntry(sent ? { ...admitted, emailSentAt: admitted.emailSentAt ?? now } : admitted),
    );
  });

  api.delete("/auth/operator/waitlist/:id", async (c) => {
    const operator = await operatorChanging(c);
    if (!operator.ok) {
      return operator.refusal;
    }
    if (!(await c.env.STORES.waitlist.remove(c.req.param("id")))) {
      return entryNotFound(c);
    }
    c.header("Cache-Control", "no-store");
    return c.body(null, 204);
  });
}
