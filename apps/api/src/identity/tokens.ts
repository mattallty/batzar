import { SignJWT, decodeProtectedHeader, jwtVerify } from "jose";
import { newId } from "../ids.ts";
import type { Region } from "../regions.ts";
import { addresses, issuer, regionOfIssuer } from "./issuers.ts";
import { keyById, regionKey, signingAlgorithm } from "./keys.ts";
import type { SigningKeyBindings } from "./keys.ts";

/**
 * The two tokens of auth.md, both JWTs signed by the key of the registration's Region:
 *
 * - the **identity assertion** (`typ: oauth-id-jag+jwt`), the Agent's long-lived secret, whose
 *   `sub` is the registration and whose `iss` and `aud` are the Region's issuer;
 * - the **access token** (`typ: at+jwt`, RFC 9068), valid one hour, whose `aud` is the API.
 */
export const identityAssertionType = "oauth-id-jag+jwt";
export const accessTokenType = "at+jwt";

export interface IdentityAssertion {
  readonly region: Region;
  readonly registrationId: string;
}

export interface AccessToken {
  readonly region: Region;
  readonly registrationId: string;
  readonly scope: ReadonlyArray<string>;
  readonly jti: string;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

export async function mintIdentityAssertion(
  env: SigningKeyBindings,
  origin: string,
  claims: { region: Region; registrationId: string; issuedAt: number; expiresAt: number },
): Promise<string> {
  const key = await regionKey(env, claims.region);
  const iss = issuer(origin, claims.region);
  return new SignJWT({})
    .setProtectedHeader({ alg: signingAlgorithm, kid: key.kid, typ: identityAssertionType })
    .setIssuer(iss)
    .setAudience(iss)
    .setSubject(claims.registrationId)
    .setJti(newId("tok"))
    .setIssuedAt(seconds(claims.issuedAt))
    .setExpirationTime(seconds(claims.expiresAt))
    .sign(key.privateKey);
}

export async function mintAccessToken(
  env: SigningKeyBindings,
  origin: string,
  claims: {
    region: Region;
    registrationId: string;
    scope: ReadonlyArray<string>;
    issuedAt: number;
    expiresAt: number;
  },
): Promise<{ token: string; jti: string }> {
  const key = await regionKey(env, claims.region);
  const jti = newId("tok");
  const token = await new SignJWT({
    scope: claims.scope.join(" "),
    client_id: claims.registrationId,
  })
    .setProtectedHeader({ alg: signingAlgorithm, kid: key.kid, typ: accessTokenType })
    .setIssuer(issuer(origin, claims.region))
    .setAudience(addresses(origin).resource)
    .setSubject(claims.registrationId)
    .setJti(jti)
    .setIssuedAt(seconds(claims.issuedAt))
    .setExpirationTime(seconds(claims.expiresAt))
    .sign(key.privateKey);
  return { token, jti };
}

/**
 * Verifies a token signed by one of the Regions: its key is found by `kid`, and its `iss`
 * must be the issuer of that key's Region. Answers `undefined` for anything that does not
 * verify, whatever the reason, so that callers cannot leak which check failed.
 */
async function verify(
  env: SigningKeyBindings,
  origin: string,
  token: string,
  expected: { typ: string; audience: (region: Region) => string },
) {
  let kid: string | undefined;
  try {
    kid = decodeProtectedHeader(token).kid;
  } catch {
    return undefined;
  }
  if (kid === undefined) {
    return undefined;
  }
  const key = await keyById(env, kid);
  if (key === undefined) {
    return undefined;
  }
  try {
    const { payload } = await jwtVerify<{ scope?: unknown }>(token, key.publicKey, {
      algorithms: [signingAlgorithm],
      typ: expected.typ,
      issuer: issuer(origin, key.region),
      audience: expected.audience(key.region),
      requiredClaims: ["sub", "jti", "iat", "exp"],
    });
    if (regionOfIssuer(origin, payload.iss ?? "") !== key.region || payload.sub === undefined) {
      return undefined;
    }
    return { region: key.region, payload: { ...payload, sub: payload.sub } };
  } catch {
    return undefined;
  }
}

export async function verifyIdentityAssertion(
  env: SigningKeyBindings,
  origin: string,
  token: string,
): Promise<IdentityAssertion | undefined> {
  const verified = await verify(env, origin, token, {
    typ: identityAssertionType,
    audience: (region) => issuer(origin, region),
  });
  return verified && { region: verified.region, registrationId: verified.payload.sub };
}

export async function verifyAccessToken(
  env: SigningKeyBindings,
  origin: string,
  token: string,
): Promise<AccessToken | undefined> {
  const verified = await verify(env, origin, token, {
    typ: accessTokenType,
    audience: () => addresses(origin).resource,
  });
  if (verified === undefined) {
    return undefined;
  }
  const { payload } = verified;
  const scope = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
  return {
    region: verified.region,
    registrationId: payload.sub,
    scope: scope.filter((item) => item !== ""),
    jti: String(payload.jti),
    expiresAt: Number(payload.exp) * 1000,
  };
}
