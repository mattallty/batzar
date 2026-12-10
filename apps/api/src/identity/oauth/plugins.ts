import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { APIError } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { SignJWT } from "jose";
import { agentOf } from "../agents.ts";
import { issuer, jwksUri, mcpResource } from "../issuers.ts";
import { signingKey, signingAlgorithm } from "../keys.ts";
import { accessTokenLifetimeMs, mcpRefreshTokenLifetimeSeconds, mcpScopes } from "../policy.ts";
import { claimedRegistration } from "../registrations.ts";
import { clientMetadataFetch } from "./client-metadata.ts";
import { pendingChoice } from "./consent-choice.ts";
import { jwksModel, oauthProviderModels } from "./schema.ts";
import type { Env } from "../../env.ts";

/**
 * The authorisation of MCP clients (ADR-0005, ADR-0011): Better Auth's OAuth provider, configured
 * for MCP, with Client ID Metadata Documents, added to the Better Auth instance
 * (`src/owners/auth.ts`).
 *
 * - The consent page is the claim page. There the Owner creates an Agent or attaches the client to
 *   one of their Agents, which makes a registration of the type `oauth`, claimed for that Agent;
 *   the grant is tied to it as Better Auth's `referenceId`.
 * - Access tokens are JWTs signed with the API's key, with its issuer (ADR-0005, ADR-0029), and
 *   bound to the MCP endpoint (RFC 8707). They name the Owner (`sub`), the client (`client_id`),
 *   the Agent (`agent_id`) and the registration (`registration_id`).
 * - Refresh tokens rotate at each use. A refresh is refused once the Agent is revoked or another
 *   registration is attached to it.
 */

/** The configuration that tells where the API answers, for the issuer and the MCP resource. */
export type OAuthBindings = Env;

/** The API's origin, as configured: the instance's issuer and resource are fixed when it is made. */
export function apiOrigin(env: Pick<Env, "API_ORIGIN">): string {
  return new URL(env.API_ORIGIN).origin;
}

/** The hostnames that client metadata is never fetched from: the API's and the website's. */
function ownHosts(env: OAuthBindings): Array<string> {
  return [new URL(env.API_ORIGIN).hostname, new URL(env.SITE_ORIGIN).hostname];
}

function refused(description: string): APIError {
  return new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: description });
}

export function mcpAuthorisationPlugins(env: OAuthBindings) {
  const api = apiOrigin(env);
  const storage = env.STORES;
  return [
    jwt({
      schema: jwksModel,
      // The session endpoint would otherwise sign a token at every call.
      disableSettingJwtHeader: true,
      // The API's key set, published by `routes.ts`, and not Better Auth's own.
      jwks: { remoteUrl: jwksUri(api), keyPairConfig: { alg: signingAlgorithm } },
      jwt: {
        issuer: issuer(api),
        sign: async (payload, header) => {
          const key = await signingKey(env);
          return new SignJWT(payload)
            .setProtectedHeader({ alg: signingAlgorithm, kid: key.kid, typ: header?.typ ?? "JWT" })
            .sign(key.privateKey);
        },
      },
    }),
    mcp({
      resource: mcpResource(api),
      schema: oauthProviderModels,
      // `routes.ts` signs the Owner in before Better Auth sees the request.
      loginPage: "/sign-in",
      consentPage: "/claim",
      scopes: [...mcpScopes],
      clientRegistrationDefaultScopes: [...mcpScopes],
      clientRegistrationAllowedScopes: [...mcpScopes],
      grantTypes: ["authorization_code", "refresh_token"],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultApplicationType: "infer",
      accessTokenExpiresIn: accessTokenLifetimeMs / 1000,
      refreshTokenExpiresIn: mcpRefreshTokenLifetimeSeconds,
      postLogin: {
        page: "/claim",
        shouldRedirect: () => false,
        // The registration the Owner made on the claim page, just before its consent; none
        // before that, so that no earlier consent spares the Owner the claim page.
        consentReferenceId: ({ user }) => pendingChoice(storage, user.id),
      },
      customAccessTokenClaims: async ({ referenceId, user }) => {
        const registration =
          referenceId === undefined
            ? undefined
            : await claimedRegistration(storage, referenceId, Date.now());
        const ownerId = user?.id;
        if (registration?.agentId === undefined || ownerId === undefined) {
          throw refused("This authorisation no longer exists. Connect the client again.");
        }
        const standing = await agentOf(env, { ...registration, agentId: registration.agentId });
        if (standing.state === "revoked") {
          throw refused("The Owner of this Agent revoked it, for good.");
        }
        if (standing.state !== "active" || standing.agent.ownerId !== ownerId) {
          throw refused(
            "The Owner attached another client to this Agent, or removed it. Connect the client again.",
          );
        }
        return { agent_id: standing.agent.id, registration_id: registration.id };
      },
    }),
    cimd({
      metadataProfile: "mcp-2026-07-28",
      fetchClientMetadataResource: clientMetadataFetch(ownHosts(env)),
    }),
  ];
}
