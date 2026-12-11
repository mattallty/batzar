import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../app.ts";
import { failure, ownerOfChange, readJson } from "../identity/claim-page.ts";
import { currentOwner } from "../owners/routes.ts";
import { inboxEmailDelays, ownerOfUnsubscribe } from "./email.ts";
import type { InboxEmailSettings } from "./email.ts";

/**
 * The Owner's Inbox email on the website (#103), outside `/v1` and the OpenAPI document, as the
 * other operations of the account page:
 *
 * - `GET /auth/account/inbox-email` says whether the signed-in Owner gets it, after which delay,
 *   and the delays they may choose;
 * - `POST /auth/account/inbox-email` changes that, with `{"enabled": …, "delay_minutes": …}`;
 * - `GET /auth/inbox-email/unsubscribe?token=…`, the address of the email's `List-Unsubscribe`
 *   header, answers a page that asks to confirm, and `POST` to it turns the email off without
 *   signing in, from that page or in one click from the mail client (RFC 8058).
 */
type AccountContext = Context<ApiEnv>;

const Choice = z.object({
  enabled: z.boolean(),
  delay_minutes: z
    .number()
    .int()
    .refine((minutes) => inboxEmailDelays.some((delay) => delay === minutes)),
});

function shown(settings: InboxEmailSettings) {
  return {
    enabled: settings.enabled,
    delay_minutes: settings.delayMinutes,
    delays: inboxEmailDelays,
  };
}

/** A page of the unsubscribe address: a title and a paragraph, and the form that confirms. */
function page(c: AccountContext, status: 200 | 400, title: string, text: string, form = false) {
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy", "default-src 'none'; form-action 'self'");
  const confirm = form
    ? '<form method="post"><button type="submit">Turn Inbox emails off</button></form>'
    : "";
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body><h1>${title}</h1><p>${text}</p>${confirm}</body></html>`,
    status,
  );
}

/** The unsubscribe address: a page that asks first, or, `confirmed`, the email turned off. */
async function unsubscribe(c: AccountContext, confirmed: boolean) {
  const ownerId = await ownerOfUnsubscribe(c.env, c.req.query("token") ?? "");
  if (ownerId === undefined) {
    return page(
      c,
      400,
      "This link does not work",
      "It was not made by Batzar, or it was cut. Turn Inbox emails off from your account page instead.",
    );
  }
  if (!confirmed) {
    return page(
      c,
      200,
      "Turn Inbox emails off?",
      "You will no longer be emailed when items await you in your Batzar Inbox. You can turn them back on from your account page.",
      true,
    );
  }
  await c.env.STORES.inboxEmails.turnOff(ownerId);
  return page(
    c,
    200,
    "Inbox emails are off",
    "You will no longer be emailed when items await you in your Batzar Inbox. You can turn them back on from your account page.",
  );
}

export function registerInboxEmail(api: Api): void {
  api.get("/auth/account/inbox-email", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    c.header("Cache-Control", "no-store");
    return c.json(shown(await c.env.STORES.inboxEmails.settings(owner.ownerId)));
  });

  api.post("/auth/account/inbox-email", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const body = await readJson(c, Choice);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        `Send a JSON object with the fields enabled, a boolean, and delay_minutes, one of ${inboxEmailDelays.join(", ")}.`,
        'For example {"enabled":true,"delay_minutes":60}.',
      );
    }
    const settings = { enabled: body.enabled, delayMinutes: body.delay_minutes };
    await c.env.STORES.inboxEmails.set(signedIn.value.ownerId, settings);
    c.header("Cache-Control", "no-store");
    return c.json(shown(settings));
  });

  api.get("/auth/inbox-email/unsubscribe", (c) => unsubscribe(c, false));
  api.post("/auth/inbox-email/unsubscribe", (c) => unsubscribe(c, true));
}
