import { passkey } from "@better-auth/passkey";
import type { AccountStore } from "../accounts/store.ts";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { emailOTP } from "better-auth/plugins/email-otp";
import { organization } from "better-auth/plugins/organization";
import { sendEmail, takeFromBudget } from "../email.ts";
import { mcpAuthorisationPlugins } from "../identity/oauth/plugins.ts";
import type { Email } from "../email.ts";
import { newId } from "../ids.ts";
import type { IdKind } from "../ids.ts";
import { noticeEmail } from "./messages.ts";
import { addToCount } from "./counters.ts";
import { keyedHash } from "./signing.ts";
import { ensurePersonalWorkspace } from "./workspaces.ts";
import { mayCreateAccount } from "./waitlist.ts";
import type { SignUpMethod } from "./waitlist.ts";
import { isProviderId, socialProviders } from "./providers.ts";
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
import type { Env } from "../env.ts";

/**
 * Owner sign-in (ADR-0006, ADR-0012): one Better Auth instance, bound to the account store, with
 * the email OTP and passkey plugins, GitHub and Google as social providers where they are set up
 * (ADR-0032, `providers.ts`), and Workspaces through the organization plugin. Its endpoints
 * live under `/auth`; the website forwards `/auth/*` to the API, so that, for the browser, they
 * are on the website's origin.
 *
 * The instance is also the OAuth authorization server for MCP clients, through the plugins of
 * `src/identity/oauth` (ADR-0005, ADR-0011).
 *
 * Nothing outside `src/owners` and `src/identity/oauth` calls Better Auth. The routes in
 * `routes.ts` and `src/identity/oauth/routes.ts` expose only part of the instance.
 */
export type OwnerAuth = ReturnType<typeof createOwnerAuth>;

/** The bindings Owner sign-in reads. */
export type OwnerAuthBindings = Env;

/** The cookie of a pending passkey ceremony (see `routes.ts`). */
export const passkeyChallengeCookie = "passkey-challenge";

/**
 * The code of Better Auth's error when an address neither admitted nor invited signs up, and
 * joins the Waitlist instead (ADR-0033): `POST /auth/code/verify` answers `waitlisted`.
 */
export const waitlistedCode = "WAITLISTED";

/** The prefix of the instance's cookies. */
export const cookiePrefix = "batzar";

/** The path under which the instance answers. */
export const basePath = "/auth";

/**
 * Where a sign-in with GitHub or Google that failed sends the browser back, with an `error`: the
 * website's sign-in page. `provider-routes.ts` replaces Better Auth's codes with the API's.
 */
export function providerErrorURL(env: Pick<Env, "SITE_ORIGIN">): string {
  return `${siteOrigin(env)}/sign-in`;
}

/**
 * How an address that creates its account proved it: the provider whose callback creates it, or
 * an emailed code.
 */
function signUpMethod(context: { path?: string; params?: unknown } | null): SignUpMethod {
  const params = context?.params;
  const provider =
    typeof params === "object" && params !== null && "id" in params ? params.id : undefined;
  return context?.path?.startsWith("/callback/") === true &&
    typeof provider === "string" &&
    isProviderId(provider)
    ? provider
    : "code";
}

/** The website's origin: the relying party of passkeys and the only trusted origin. */
export function siteOrigin(env: Pick<Env, "SITE_ORIGIN">): string {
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
  accounts: AccountStore,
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

function createOwnerAuth(env: OwnerAuthBindings) {
  const origin = siteOrigin(env);
  const secret = env.AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("The secret AUTH_SECRET is not set, or shorter than 32 characters.");
  }
  const accounts = env.STORES.accounts;

  return betterAuth({
    appName: "Batzar",
    baseURL: origin,
    basePath,
    secret,
    trustedOrigins: [origin],
    database: accounts.authDatabase,
    user: ownerModel,
    session: {
      ...sessionModel,
      expiresIn: sessionLifetimeSeconds,
      // Adding a passkey, and removing one (below), needs a sign-in this recent.
      freshAge: recentSignInSeconds,
    },
    account: {
      ...accountModel,
      // A provider's verified address that matches an account signs in to it and links the
      // provider (ADR-0032). No provider is trusted: an address it does not mark verified is
      // dropped first (`providers.ts`), so it links nothing. An Owner may unlink every provider,
      // since the emailed code always remains.
      accountLinking: {
        enabled: true,
        trustedProviders: [],
        allowDifferentEmails: false,
        allowUnlinkingAll: true,
        updateUserInfoOnLink: false,
      },
      // A link keeps the provider's account identifier and nothing it does not need: no token
      // (`databaseHooks.account` below), refreshed by no sign-in.
      updateAccountOnSignIn: false,
    },
    verification: verificationModel,
    socialProviders: socialProviders(env),
    // A sign-in with a provider that fails returns to the sign-in page, never to a page of Better
    // Auth's own.
    onAPIError: { errorURL: providerErrorURL(env) },
    // Codes are rate-limited before they reach Better Auth, with Cloudflare's rate limiter,
    // whose counts hold across isolates (`routes.ts`); Better Auth's own counts would not.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    // Its messages can quote what a request sent, and only the request log writes to the
    // console (ADR-0001).
    logger: { disabled: true },
    advanced: {
      cookiePrefix,
      useSecureCookies: origin.startsWith("https:"),
      ipAddress: { disableIpTracking: true },
      database: {
        generateId: ({ model }) => newId(kindOf(model)),
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Creating an account needs an Admission or a pending Invitation (ADR-0033). Run once the
          // code is verified, never when it is asked for, so that asking for a code answers the
          // same for every address. Any other address joins the Waitlist, proven by its code.
          before: async (owner, context) => {
            const email = owner.email.toLowerCase();
            const now = Date.now();
            if (await mayCreateAccount(env, email, now)) {
              return undefined;
            }
            await env.STORES.waitlist.holdSignUp(email, now, signUpMethod(context));
            throw new APIError("FORBIDDEN", {
              message: "This address has no account, and joined the Waitlist.",
              code: waitlistedCode,
            });
          },
          // The address has its account: its Waitlist entry is erased (ADR-0033).
          after: async (owner) => {
            await env.STORES.waitlist.forget(owner.email.toLowerCase());
          },
        },
      },
      account: {
        create: {
          // A provider's tokens are of no use to Batzar, which asks it for nothing after the
          // sign-in: the link keeps the provider's account identifier only (ADR-0032).
          before: async (account) => ({
            data: {
              ...account,
              accessToken: undefined,
              refreshToken: undefined,
              idToken: undefined,
              accessTokenExpiresAt: undefined,
              refreshTokenExpiresAt: undefined,
            },
          }),
        },
      },
      session: {
        create: {
          // At every sign-in, the Owner is in the Directory and has a personal
          // Workspace whose slug the Directory keeps unique (ADR-0001). Done here rather than
          // when the account is made, so that a failure is repaired at the next sign-in.
          after: async (session) => {
            await ensurePersonalWorkspace(env, session.userId);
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
              await accounts.passkeys.markUsed(clientData.id, Date.now());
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
      ...mcpAuthorisationPlugins(env),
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
            if ((await accounts.passkeys.count(session.user.id)) >= passkeyCeiling) {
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
            if ((await accounts.passkeys.count(signedIn.id)) > 0) {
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

// One instance per set of bindings, kept for the life of the process.
const instances = new WeakMap<object, OwnerAuth>();

/** The Better Auth instance. */
export function ownerAuth(env: OwnerAuthBindings): OwnerAuth {
  let auth = instances.get(env);
  if (auth === undefined) {
    auth = createOwnerAuth(env);
    instances.set(env, auth);
  }
  return auth;
}
