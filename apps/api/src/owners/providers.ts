import { github, google } from "better-auth/social-providers";
import type { Env } from "../env.ts";

/**
 * Sign-in with GitHub and Google (ADR-0032), through Better Auth's social providers. Each provider
 * is offered only where both of its settings are set: a deployment without them signs Owners in
 * with passkeys and codes, and starts all the same.
 *
 * A provider is asked for the Owner's address and name only: `read:user` and `user:email` on
 * GitHub, `openid email profile` on Google, Better Auth's default scopes for each. Only an address
 * the provider marks verified counts: any other is dropped before Better Auth looks for an account,
 * so that the sign-in is refused and links nothing. No provider is trusted for linking otherwise.
 */

/** The providers an Owner may sign in with, in the order the sign-in page shows them. */
export const providerIds = ["github", "google"] as const;

export type ProviderId = (typeof providerIds)[number];

/** The name a person reads for each provider. */
export const providerNames: Readonly<Record<ProviderId, string>> = {
  github: "GitHub",
  google: "Google",
};

/** The settings that hold a provider's OAuth application. */
type ProviderSettings = Pick<
  Env,
  | "OAUTH_GITHUB_CLIENT_ID"
  | "OAUTH_GITHUB_CLIENT_SECRET"
  | "OAUTH_GOOGLE_CLIENT_ID"
  | "OAUTH_GOOGLE_CLIENT_SECRET"
>;

export function isProviderId(value: string): value is ProviderId {
  return (providerIds as ReadonlyArray<string>).includes(value);
}

/** A setting's value, or `undefined` where it is unset or blank. */
function nonBlank(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** The names of each provider's two settings. */
const settingNames = {
  github: ["OAUTH_GITHUB_CLIENT_ID", "OAUTH_GITHUB_CLIENT_SECRET"],
  google: ["OAUTH_GOOGLE_CLIENT_ID", "OAUTH_GOOGLE_CLIENT_SECRET"],
} as const satisfies Record<ProviderId, readonly [keyof ProviderSettings, keyof ProviderSettings]>;

/** A provider's OAuth application. */
interface Credentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** The client identifier and secret of each provider whose settings are both set. */
function credentials(env: ProviderSettings): Partial<Record<ProviderId, Credentials>> {
  const found: Partial<Record<ProviderId, Credentials>> = {};
  for (const id of providerIds) {
    const [idName, secretName] = settingNames[id];
    const clientId = nonBlank(env[idName]);
    const clientSecret = nonBlank(env[secretName]);
    if (clientId !== undefined && clientSecret !== undefined) {
      found[id] = { clientId, clientSecret };
    }
  }
  return found;
}

/** The providers this deployment offers, in the order of `providerIds`. */
export function offeredProviders(env: ProviderSettings): ReadonlyArray<ProviderId> {
  const found = credentials(env);
  return providerIds.filter((id) => found[id] !== undefined);
}

/**
 * The person's details, without their address unless the provider marks it verified: Better Auth
 * then refuses the sign-in (`email_not_found`) before it looks for an account or creates one.
 */
function verifiedOnly<T extends { user: { email?: string | null; emailVerified: boolean } }>(
  info: T | null,
): T | null {
  if (info === null || info.user.emailVerified === true) {
    return info;
  }
  return { ...info, user: { ...info.user, email: undefined, emailVerified: false } };
}

/** Better Auth's `socialProviders`, as `socialProviders` gives them. */
interface SocialProviderOptions {
  github?: Parameters<typeof github>[0];
  google?: Parameters<typeof google>[0];
}

/** Better Auth's `socialProviders`, for the providers this deployment offers. */
export function socialProviders(env: ProviderSettings): SocialProviderOptions {
  const found = credentials(env);
  const configured: SocialProviderOptions = {};
  if (found.github !== undefined) {
    const own = github(found.github);
    configured.github = {
      ...found.github,
      getUserInfo: async (token) => verifiedOnly(await own.getUserInfo(token)),
    };
  }
  if (found.google !== undefined) {
    const own = google(found.google);
    configured.google = {
      ...found.google,
      getUserInfo: async (token) => verifiedOnly(await own.getUserInfo(token)),
    };
  }
  return configured;
}
