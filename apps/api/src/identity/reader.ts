import { every } from "hono/combine";
import { createMiddleware } from "hono/factory";
import type { ApiEnv } from "../app.ts";
import { currentOwner } from "../owners/routes.ts";
import type { Region } from "../regions.ts";
import type { SessionRecord } from "../sessions/object.ts";
import { withSession } from "../sessions/sessions.ts";
import type { SessionVariables } from "../sessions/sessions.ts";
import { authenticate } from "./authenticate.ts";
import type { Caller } from "./authenticate.ts";

/**
 * Who reads a Project: an Agent, in one of its Sessions, or an Owner signed in on the website.
 * An Owner reads the same operations as the CLI with their own session, and writes nothing
 * through them before M2: only the operations that read take this middleware.
 */
export type Reader =
  | { readonly kind: "agent"; readonly caller: Caller; readonly session: SessionRecord }
  | { readonly kind: "owner"; readonly ownerId: string; readonly region: Region };

export type ReaderVariables = ApiEnv["Variables"] & { reader: Reader };

// An Agent's read: `authenticate` sets the caller, `withSession` its Session, then the reader.
const agentReader = every(
  authenticate,
  withSession,
  createMiddleware<{ Bindings: Cloudflare.Env; Variables: ReaderVariables & SessionVariables }>(
    async (c, next) => {
      c.set("reader", { kind: "agent", caller: c.get("caller"), session: c.get("session") });
      await next();
    },
  ),
);

/**
 * Lets a read through for an Agent with an access token and a Session, as `authenticate` and
 * `withSession` do, or, when the request carries no `Authorization` header, for the Owner whose
 * session cookie it carries: the website renders the Owner's pages through the API with the
 * cookies of the browser. Without either, the Agent's refusal is answered, which starts auth.md's
 * discovery. An Owner's read is no activity of any Session, and the cookies that extend the
 * Owner's session go back with the answer.
 */
export const asReader = createMiddleware<{
  Bindings: Cloudflare.Env;
  Variables: ReaderVariables;
}>(async (c, next) => {
  if (c.req.header("authorization") === undefined) {
    const owner = await currentOwner(c);
    if (owner !== undefined) {
      for (const header of owner.setCookies) {
        c.header("Set-Cookie", header, { append: true });
      }
      c.set("reader", { kind: "owner", ownerId: owner.ownerId, region: owner.region });
      await next();
      return;
    }
  }
  return agentReader(c, next);
});
