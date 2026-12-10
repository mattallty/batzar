import { exportJWK, importJWK } from "jose";
import type { CryptoKey, JWK } from "jose";
import { z } from "zod";
import { regions } from "../regions.ts";
import type { Region } from "../regions.ts";
import type { Env } from "../env.ts";

/**
 * The keys that sign identity assertions and access tokens: one per Region, so one issuer per
 * Region (ADR-0005, docs/spec.md "Identity service"). Each is a private JSON Web Key on the
 * P-256 curve, held as a Worker secret. The API holds both, so it verifies the tokens of both
 * Regions whichever Region it serves.
 */
export const signingAlgorithm = "ES256";

export type SigningKeyBindings = Pick<Env, "TOKEN_SIGNING_KEY_EU" | "TOKEN_SIGNING_KEY_US">;

/** The name of the Worker secret that holds the key of a Region. */
export function signingKeySecret(region: Region): keyof SigningKeyBindings {
  return region === "eu" ? "TOKEN_SIGNING_KEY_EU" : "TOKEN_SIGNING_KEY_US";
}

const PrivateJwk = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(1),
  y: z.string().min(1),
  d: z.string().min(1),
  kid: z.string().min(1),
});

export interface RegionKey {
  readonly region: Region;
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  /** The public half, as published in the Region's key set. */
  readonly publicJwk: JWK;
}

// Parsed keys, per isolate, keyed by the secret's value so that a rotated secret is read afresh.
const parsed = new Map<string, Promise<RegionKey>>();

async function parse(region: Region, secret: string): Promise<RegionKey> {
  let jwk: z.infer<typeof PrivateJwk>;
  try {
    jwk = PrivateJwk.parse(JSON.parse(secret));
  } catch {
    throw new Error(
      `The secret ${signingKeySecret(region)} is not a private P-256 JSON Web Key with a kid.`,
    );
  }
  const { d: _private, ...publicJwk } = jwk;
  const [privateKey, publicKey] = await Promise.all([
    importJWK({ ...jwk, alg: signingAlgorithm }, signingAlgorithm),
    importJWK({ ...publicJwk, alg: signingAlgorithm }, signingAlgorithm),
  ]);
  // A JSON Web Key of type EC imports as a CryptoKey; only a symmetric one gives bytes.
  if (ArrayBuffer.isView(privateKey) || ArrayBuffer.isView(publicKey)) {
    throw new Error(`The secret ${signingKeySecret(region)} did not import as a key pair.`);
  }
  return {
    region,
    kid: jwk.kid,
    privateKey,
    publicKey,
    publicJwk: { ...(await exportJWK(publicKey)), kid: jwk.kid, alg: signingAlgorithm, use: "sig" },
  };
}

/** The signing key of one Region. Fails when its secret is missing or malformed. */
export function regionKey(env: SigningKeyBindings, region: Region): Promise<RegionKey> {
  const secret = env[signingKeySecret(region)];
  if (typeof secret !== "string" || secret === "") {
    return Promise.reject(new Error(`The secret ${signingKeySecret(region)} is not set.`));
  }
  let key = parsed.get(secret);
  if (key === undefined) {
    key = parse(region, secret);
    // A failed parse is not kept, so that fixing the secret takes effect at once.
    key.catch(() => parsed.delete(secret));
    parsed.set(secret, key);
  }
  return key;
}

/**
 * The key that a token names in its `kid`, among the keys of every Region. A Region whose key
 * is missing or malformed does not stop the other from verifying its own tokens: only a token
 * whose key could not be found while some key failed to load is an error, since that token may
 * belong to the broken Region.
 */
export async function keyById(
  env: SigningKeyBindings,
  kid: string,
): Promise<RegionKey | undefined> {
  const loaded = await Promise.allSettled(regions.map((region) => regionKey(env, region)));
  const failures: Array<unknown> = [];
  for (const result of loaded) {
    if (result.status === "rejected") {
      failures.push(result.reason);
    } else if (result.value.kid === kid) {
      return result.value;
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "A token signing key could not be loaded.");
  }
  return undefined;
}
