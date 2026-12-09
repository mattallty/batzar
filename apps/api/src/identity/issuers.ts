import { isRegion } from "../regions.ts";
import type { Region } from "../regions.ts";

/**
 * The addresses of the identity service, all derived from the origin the API answers on, so
 * that staging and production each have their own issuers and nothing is configured.
 *
 * The API is the protected resource. Each Region is an authorization server of its own, with
 * the issuer `<origin>/<region>`, its own signing key and its own metadata document; the
 * endpoints themselves are shared.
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
 * The authorization endpoint of a Region, on the website's origin, where the Owner's session
 * cookie is: the website forwards `/auth/*` to the API (ADR-0012).
 */
export function authorizationEndpoint(site: string, region: Region): string {
  return `${site}/auth/${region}/oauth2/authorize`;
}

/** Where clients that cannot publish a Client ID Metadata Document register (RFC 7591). */
export function registrationEndpoint(origin: string): string {
  return `${origin}/oauth2/register`;
}

/** The issuer of a Region: what its tokens carry in `iss`, and its assertions in `aud`. */
export function issuer(origin: string, region: Region): string {
  return `${origin}/${region}`;
}

/** The key set of a Region, where its public signing key is published. */
export function jwksUri(origin: string, region: Region): string {
  return `${issuer(origin, region)}/.well-known/jwks.json`;
}

/** The Region whose issuer this is, if it is one of this origin's. */
export function regionOfIssuer(origin: string, iss: string): Region | undefined {
  const prefix = `${origin}/`;
  if (!iss.startsWith(prefix)) {
    return undefined;
  }
  const region = iss.slice(prefix.length);
  return isRegion(region) ? region : undefined;
}

/** The open Regions, the given one first. */
export function regionsFrom(first: Region, open: ReadonlyArray<Region>): Array<Region> {
  return [first, ...open.filter((region) => region !== first)];
}

/** The origin a request reached, such as `https://api.batzar.io`. */
export function originOf(url: string): string {
  return new URL(url).origin;
}
