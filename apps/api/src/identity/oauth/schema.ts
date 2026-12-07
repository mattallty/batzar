/**
 * How the models of Better Auth's OAuth provider, MCP and JWT plugins map onto the tables of the
 * account store (`migrations/accounts/0007_mcp_authorisation.sql`): plural snake_case tables and
 * columns, and an Owner in place of Better Auth's user, as `src/owners/schema.ts` does for
 * sign-in. Every field the plugins write must be listed here, or its column will not exist; the
 * tests of the MCP door exercise each model.
 */

/** A model's fields, each named by its column: camelCase becomes snake_case, a user an Owner. */
function columns(fields: ReadonlyArray<string>): Readonly<Record<string, string>> {
  return Object.fromEntries(
    fields.map((field) => [
      field,
      field === "userId"
        ? "owner_id"
        : field
            .replace(/PKCE$/, "Pkce")
            .replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
    ]),
  );
}

export const oauthProviderModels = {
  oauthClient: {
    modelName: "oauth_clients",
    fields: columns([
      "clientId",
      "clientSecret",
      "clientDiscoveryId",
      "skipConsent",
      "enableEndSession",
      "subjectType",
      "clientCredentialsScopes",
      "userId",
      "createdAt",
      "updatedAt",
      "softwareId",
      "softwareVersion",
      "softwareStatement",
      "redirectUris",
      "postLogoutRedirectUris",
      "backchannelLogoutUri",
      "backchannelLogoutSessionRequired",
      "tokenEndpointAuthMethod",
      "applicationType",
      "jwksUri",
      "grantTypes",
      "responseTypes",
      "requirePKCE",
      "dpopBoundAccessTokens",
      "referenceId",
    ]),
  },
  oauthResource: {
    modelName: "oauth_resources",
    fields: columns([
      "accessTokenTtl",
      "refreshTokenTtl",
      "signingAlgorithm",
      "signingKeyId",
      "allowedScopes",
      "customClaims",
      "dpopBoundAccessTokensRequired",
      "createdAt",
      "updatedAt",
      "policyVersion",
    ]),
  },
  oauthClientResource: {
    modelName: "oauth_client_resources",
    fields: columns(["clientId", "resourceId", "createdAt"]),
  },
  oauthConsent: {
    modelName: "oauth_consents",
    fields: columns([
      "clientId",
      "userId",
      "referenceId",
      "requestedUserInfoClaims",
      "createdAt",
      "updatedAt",
    ]),
  },
  oauthRefreshToken: {
    modelName: "oauth_refresh_tokens",
    fields: columns([
      "clientId",
      "sessionId",
      "userId",
      "referenceId",
      "authorizationCodeId",
      "requestedUserInfoClaims",
      "expiresAt",
      "createdAt",
      "rotatedAt",
      "rotationReplayResponse",
      "rotationReplayExpiresAt",
      "authTime",
    ]),
  },
  oauthAccessToken: {
    modelName: "oauth_access_tokens",
    fields: columns([
      "clientId",
      "sessionId",
      "userId",
      "referenceId",
      "authorizationCodeId",
      "requestedUserInfoClaims",
      "refreshId",
      "expiresAt",
      "createdAt",
    ]),
  },
  oauthClientAssertion: {
    modelName: "oauth_client_assertions",
    fields: columns(["expiresAt"]),
  },
} as const;

export const jwksModel = {
  jwks: {
    modelName: "jwks",
    fields: columns(["publicKey", "privateKey", "createdAt", "expiresAt"]),
  },
} as const;
