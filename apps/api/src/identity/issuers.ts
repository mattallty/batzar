import { isRegion, regions } from "../regions.ts";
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

/** The Regions, the given one first. */
export function regionsFrom(first: Region): Array<Region> {
  return [first, ...regions.filter((region) => region !== first)];
}

/** The origin a request reached, such as `https://api.batzar.io`. */
export function originOf(url: string): string {
  return new URL(url).origin;
}
