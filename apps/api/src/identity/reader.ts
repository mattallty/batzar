import { every } from "hono/combine";
import { createMiddleware } from "hono/factory";
import type { ApiEnv } from "../app.ts";
import { forbiddenOrigin } from "../errors.ts";
import { siteOrigin } from "../owners/auth.ts";
import { currentOwner } from "../owners/routes.ts";
import type { Region } from "../regions.ts";
import type { SessionRecord } from "../sessions/store.ts";
import { withSession } from "../sessions/sessions.ts";
import type { SessionVariables } from "../sessions/sessions.ts";
import { authenticate } from "./authenticate.ts";
import type { Caller } from "./authenticate.ts";
import type { Env } from "../env.ts";

/**
 * Who reads or writes in a Project: an Agent, in one of its Sessions, or an Owner signed in on the
 * website. An Owner calls the same operations as the CLI with their own session cookie: those
 * that read take `asReader`, and those an Owner may write through take `asWriter`.
 */
export type Reader =
  | { readonly kind: "agent"; readonly caller: Caller; readonly session: SessionRecord }
  | { readonly kind: "owner"; readonly ownerId: string; readonly region: Region };

export type ReaderVariables = ApiEnv["Variables"] & { reader: Reader };

// An Agent's read: `authenticate` sets the caller, `withSession` its Session, then the reader.
const agentReader = every(
  authenticate,
  withSession,
  createMiddleware<{ Bindings: Env; Variables: ReaderVariables & SessionVariables }>(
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
export const asReader = byOwnerOrAgent(false);

/**
 * Lets a write through as `asReader` lets a read, with one more check for an Owner: a write with
 * a session cookie must come from the website's own pages, whose `Origin` the website forwards
 * through the service binding. Any other origin is refused with `forbidden_origin`, so that a
 * page of another site cannot write in the Owner's name with the cookies of their browser. The
 * Owner writes as themself, in no Session.
 */
export const asWriter = byOwnerOrAgent(true);

function byOwnerOrAgent(write: boolean) {
  return createMiddleware<{
    Bindings: Env;
    Variables: ReaderVariables;
  }>(async (c, next) => {
    if (c.req.header("authorization") !== undefined) {
      return agentReader(c, next);
    }
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return agentReader(c, next);
    }
    if (write && c.req.header("origin") !== siteOrigin(c.env)) {
      return c.json(forbiddenOrigin(), 403);
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    c.set("reader", { kind: "owner", ownerId: owner.ownerId, region: owner.region });
    await next();
    return undefined;
  });
}
