import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { emailOTP } from "better-auth/plugins/email-otp";
import { organization } from "better-auth/plugins/organization";
import { sendEmail, takeFromBudget } from "../email.ts";
import { mcpAuthorisationPlugins } from "../identity/oauth/plugins.ts";
import type { Email } from "../email.ts";
import { newId } from "../ids.ts";
import type { IdKind } from "../ids.ts";
import { regional, regions } from "../regions.ts";
import type { Region } from "../regions.ts";
import { noticeEmail } from "./messages.ts";
import { addToCount } from "./counters.ts";
import { keyedHash } from "./signing.ts";
import { ensurePersonalWorkspace } from "./workspaces.ts";
import {
  accountModel,
  ownerModel,
  passkeyModel,
  sessionModel,
  sessionWorkspaceFields,
  verificationModel,
  workspaceModels,
} from "./schema.ts";
import {
  noticesPerDay,
  passkeyCeiling,
  recentSignInSeconds,
  sessionLifetimeSeconds,
  signInCode,
} from "./policy.ts";

/**
 * Owner sign-in (ADR-0006, ADR-0012): one Better Auth instance per Region, bound to that
 * Region's account store, with the email OTP and passkey plugins, and Workspaces through the
 * organization plugin. Its endpoints live under `/auth/<region>`; the website forwards
 * `/auth/*` to the API, so that, for the browser, they are on the website's origin.
 *
 * Each instance is also the OAuth authorization server of its Region for MCP clients, through the
 * plugins of `src/identity/oauth` (ADR-0005, ADR-0011).
 *
 * Nothing outside `src/owners` and `src/identity/oauth` calls Better Auth. The routes in
 * `routes.ts` and `src/identity/oauth/routes.ts` decide which Region a request belongs to and
 * expose only part of each instance.
 */
export type OwnerAuth = ReturnType<typeof createOwnerAuth>;

/** The bindings Owner sign-in reads. */
export type OwnerAuthBindings = Cloudflare.Env;

/** The cookie of a pending passkey ceremony, the same in both Regions (see `routes.ts`). */
export const passkeyChallengeCookie = "passkey-challenge";

export function cookiePrefix(region: Region): string {
  return `batzar-${region}`;
}

/** The path under which a Region's instance answers. */
export function basePath(region: Region): string {
  return `/auth/${region}`;
}

/** The website's origin: the relying party of passkeys and the only trusted origin. */
export function siteOrigin(env: Pick<Cloudflare.Env, "SITE_ORIGIN">): string {
  return new URL(env.SITE_ORIGIN).origin;
}

/** The kind of identifier for a row of one of Better Auth's models. */
function kindOf(model: string): IdKind {
  switch (model) {
    case "user":
    case "owners":
      return "own";
    case "session":
    case "owner_sessions":
      return "ses";
    case "account":
    case "owner_accounts":
      return "acc";
    case "passkey":
    case "passkeys":
      return "pk";
    case "organization":
    case "workspaces":
      return "ws";
    case "member":
    case "workspace_members":
      return "mem";
    case "invitation":
    case "workspace_invitations":
      return "inv";
    default:
      if (model.startsWith("oauth") || model === "jwks") {
        return "oau";
      }
      return "ver";
  }
}

/**
 * A notice about the account, sent while the Owner's own count and the deployment's budget allow
 * (`src/email.ts`). A notice that cannot go out does not undo what it reports.
 */
async function sendNotice(
  env: OwnerAuthBindings,
  accounts: D1Database,
  ownerId: string,
  email: Email,
): Promise<void> {
  try {
    if ((await addToCount(accounts, `notices-${ownerId}`, 24 * 60 * 60)) > noticesPerDay) {
      return;
    }
    if (await takeFromBudget(env, "notice")) {
      await sendEmail(env, email);
    }
  } catch {
    // The change it reports is made; failing the request would only hide that.
  }
}

/** How long a sign-up's claim on its address holds (`sign_up_claims`). */
const claimSeconds = 60;

/**
 * Claims an address for a new account in `region`, and says whether the account may be made.
 * The claim is written in this Region first, then the other Regions are read for an account or a
 * claim of their own. Of two sign-ups of one address that run at once in two Regions, at least
 * one sees the other's claim, so they cannot both succeed; both may fail, and the next attempt
 * finds the way clear. The address never leaves its Region's store (ADR-0001).
 */
async function claimSignUp(
  env: OwnerAuthBindings,
  region: Region,
  email: string,
): Promise<boolean> {
  const { accounts } = regional(env, region);
  const now = new Date();
  await accounts
    .prepare(
      "INSERT INTO sign_up_claims (email, expires_at) VALUES (?1, ?2) ON CONFLICT (email) DO UPDATE SET expires_at = excluded.expires_at",
    )
    .bind(email, new Date(now.getTime() + claimSeconds * 1000).toISOString())
    .run();
  for (const other of regions.filter((candidate) => candidate !== region)) {
    const taken = await regional(env, other)
      .accounts.prepare(
        "SELECT 1 FROM owners WHERE email = ?1 UNION ALL SELECT 1 FROM sign_up_claims WHERE email = ?1 AND expires_at > ?2",
      )
      .bind(email, now.toISOString())
      .first();
    if (taken !== null) {
      await accounts.prepare("DELETE FROM sign_up_claims WHERE email = ?1").bind(email).run();
      return false;
    }
  }
  return true;
}

function createOwnerAuth(env: OwnerAuthBindings, region: Region) {
  const origin = siteOrigin(env);
  const secret = env.AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("The secret AUTH_SECRET is not set, or shorter than 32 characters.");
  }
  const accounts = regional(env, region).accounts;

  return betterAuth({
    appName: "Batzar",
    baseURL: origin,
    basePath: basePath(region),
    secret,
    trustedOrigins: [origin],
    database: accounts,
    user: ownerModel,
    session: {
      ...sessionModel,
      expiresIn: sessionLifetimeSeconds,
      // Adding a passkey, and removing one (below), needs a sign-in this recent.
      freshAge: recentSignInSeconds,
    },
    account: accountModel,
    verification: verificationModel,
    // Codes are rate-limited before they reach Better Auth, with Cloudflare's rate limiter,
    // whose counts hold across isolates (`routes.ts`); Better Auth's own counts would not.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    // Its messages can quote what a request sent, and only the request log writes to the
    // console (ADR-0001).
    logger: { disabled: true },
    advanced: {
      cookiePrefix: cookiePrefix(region),
      useSecureCookies: origin.startsWith("https:"),
      ipAddress: { disableIpTracking: true },
      database: {
        generateId: ({ model }) => newId(kindOf(model)),
      },
    },
    databaseHooks: {
      user: {
        create: {
          // One address, one account: never a second one in the other Region (ADR-0012).
          before: async (owner) =>
            (await claimSignUp(env, region, owner.email)) ? undefined : false,
        },
      },
      session: {
        create: {
          // At every sign-in, the Owner is in the Directory with its Region and has a personal
          // Workspace whose slug the Directory keeps unique (ADR-0001). Done here rather than
          // when the account is made, so that a failure is repaired at the next sign-in.
          after: async (session) => {
            await ensurePersonalWorkspace(env, region, session.userId);
          },
        },
      },
    },
    plugins: [
      emailOTP({
        otpLength: signInCode.digits,
        expiresIn: signInCode.lifetimeSeconds,
        allowedAttempts: signInCode.attempts,
        // An HMAC with AUTH_SECRET: a plain hash of six digits is reversed by trying them all.
        storeOTP: { hash: (otp) => keyedHash(secret, `sign-in-code:${otp}`) },
        // `POST /auth/code` makes the code with `createVerificationOTP` and sends it itself, so
        // that a failed send is reported: Better Auth drops the errors of this callback. Its own
        // sending endpoint is out of reach (`routes.ts`).
        sendVerificationOTP() {
          throw new Error("Sign-in codes are sent by POST /auth/code.");
        },
      }),
      passkey({
        rpID: new URL(origin).hostname,
        rpName: "Batzar",
        origin,
        // Discoverable, so that a passkey signs in without an email address first; verified by a
        // PIN or biometrics, since it is the only factor.
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        advanced: { webAuthnChallengeCookie: passkeyChallengeCookie },
        schema: { passkey: passkeyModel },
        authentication: {
          afterVerification: async ({ verification, clientData }) => {
            if (verification.verified) {
              await accounts
                .prepare("UPDATE passkeys SET last_used_at = ?1 WHERE credential_id = ?2")
                .bind(Date.now(), clientData.id)
                .run();
            }
          },
        },
      }),
      organization({
        schema: { ...workspaceModels, session: { fields: sessionWorkspaceFields } },
        // Its endpoints stay out of reach: the routes of `workspace-routes.ts` write its tables,
        // since a Workspace's slug is published in the Directory first.
        allowUserToCreateOrganization: false,
      }),
      ...mcpAuthorisationPlugins(env, region),
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // The ceiling is checked when the ceremony starts and when it ends, since several can
        // start at once.
        if (
          ctx.path === "/passkey/generate-register-options" ||
          ctx.path === "/passkey/verify-registration"
        ) {
          const session = await getSessionFromCtx(ctx);
          if (session !== null) {
            const row = await accounts
              .prepare("SELECT count(*) AS n FROM passkeys WHERE owner_id = ?1")
              .bind(session.user.id)
              .first<{ n: number }>();
            if ((row?.n ?? 0) >= passkeyCeiling) {
              throw new APIError("FORBIDDEN", {
                message: `An account holds at most ${passkeyCeiling} passkeys. Remove one first.`,
                code: "PASSKEY_CEILING_REACHED",
              });
            }
          }
        }
        if (ctx.path === "/passkey/delete-passkey") {
          // Removing a passkey needs a recent sign-in, like adding one, so that a stolen
          // session cannot strip the account of its passkeys (ADR-0012).
          const session = await getSessionFromCtx(ctx);
          const signedInAt = session === null ? 0 : new Date(session.session.createdAt).getTime();
          if (Date.now() - signedInAt > recentSignInSeconds * 1000) {
            throw new APIError("FORBIDDEN", {
              message: "Sign in again to remove a passkey.",
              code: "SESSION_NOT_FRESH",
            });
          }
        }
        return undefined;
      }),
      after: createAuthMiddleware(async (ctx) => {
        // Notices follow only what succeeded.
        if (isAPIError(ctx.context.returned)) {
          return;
        }
        const owner = ctx.context.session?.user;
        if (ctx.path === "/passkey/verify-registration" && owner !== undefined) {
          await sendNotice(
            env,
            accounts,
            owner.id,
            noticeEmail(owner.email, "passkey-added", origin),
          );
        }
        if (ctx.path === "/passkey/delete-passkey" && owner !== undefined) {
          await sendNotice(
            env,
            accounts,
            owner.id,
            noticeEmail(owner.email, "passkey-removed", origin),
          );
        }
        if (ctx.path === "/sign-in/email-otp") {
          const signedIn = ctx.context.newSession?.user;
          if (signedIn !== undefined) {
            const row = await accounts
              .prepare("SELECT count(*) AS n FROM passkeys WHERE owner_id = ?1")
              .bind(signedIn.id)
              .first<{ n: number }>();
            if ((row?.n ?? 0) > 0) {
              await sendNotice(
                env,
                accounts,
                signedIn.id,
                noticeEmail(signedIn.email, "signed-in-by-code", origin),
              );
            }
          }
        }
      }),
    },
  });
}

// One instance per Region and per set of bindings, kept for the life of the isolate.
const instances = new WeakMap<object, Map<Region, OwnerAuth>>();

/** The Better Auth instance of a Region. */
export function ownerAuth(env: OwnerAuthBindings, region: Region): OwnerAuth {
  let byRegion = instances.get(env);
  if (byRegion === undefined) {
    byRegion = new Map();
    instances.set(env, byRegion);
  }
  let auth = byRegion.get(region);
  if (auth === undefined) {
    auth = createOwnerAuth(env, region);
    byRegion.set(region, auth);
  }
  return auth;
}
