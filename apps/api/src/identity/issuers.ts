
/**
 * The addresses of the identity service, all derived from the origin the API answers on, so
 * that each deployment has its own issuers and nothing is configured.
 *
 * The API is the protected resource, and the authorization server whose issuer is its origin
 * (ADR-0029).
 */
export interface Addresses {
  /** The protected resource: the API, as tokens name it in `aud`. */
  readonly resource: string;
  readonly protectedResourceMetadata: string;
  readonly skill: string;
  readonly identityEndpoint: string;
  readonly claimEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string;
}

export function addresses(origin: string): Addresses {
  return {
    resource: origin,
    protectedResourceMetadata: `${origin}/.well-known/oauth-protected-resource`,
    skill: `${origin}/auth.md`,
    identityEndpoint: `${origin}/agent/identity`,
    claimEndpoint: `${origin}/agent/identity/claim`,
    tokenEndpoint: `${origin}/oauth2/token`,
    revocationEndpoint: `${origin}/oauth2/revoke`,
  };
}

/** The MCP endpoint: the protected resource that MCP clients' tokens are bound to (RFC 8707). */
export function mcpResource(origin: string): string {
  return `${origin}/mcp`;
}

/** The protected resource metadata of the MCP endpoint, at its path-inserted address (RFC 9728). */
export function mcpResourceMetadata(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource/mcp`;
}

/**
 * The authorization endpoint, on the website's origin, where the Owner's session cookie is: the
 * website forwards `/auth/*` to the API (ADR-0012).
 */
export function authorizationEndpoint(site: string): string {
  return `${site}/auth/oauth2/authorize`;
}

/** Where clients that cannot publish a Client ID Metadata Document register (RFC 7591). */
export function registrationEndpoint(origin: string): string {
  return `${origin}/oauth2/register`;
}

/** The issuer: what the API's tokens carry in `iss`, and its assertions in `aud`. */
export function issuer(origin: string): string {
  return origin;
}

/** The key set, where the public signing key is published. */
export function jwksUri(origin: string): string {
  return `${origin}/.well-known/jwks.json`;
}

/** The origin a request reached, such as `https://api.batzar.io`. */
export function originOf(url: string): string {
  return new URL(url).origin;
}
