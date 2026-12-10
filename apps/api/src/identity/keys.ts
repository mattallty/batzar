import { exportJWK, importJWK } from "jose";
import type { CryptoKey, JWK } from "jose";
import { z } from "zod";
import type { Env } from "../env.ts";

/**
 * The key that signs identity assertions and access tokens: the API is one authorization server,
 * with one issuer and one key (ADR-0005, ADR-0029, docs/spec.md "Identity service"). It is a
 * private JSON Web Key on the P-256 curve, held in the secret `TOKEN_SIGNING_KEY`.
 */
export const signingAlgorithm = "ES256";

export type SigningKeyBindings = Pick<Env, "TOKEN_SIGNING_KEY">;

/** The name of the secret that holds the key. */
export const signingKeySecret = "TOKEN_SIGNING_KEY";

const PrivateJwk = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(1),
  y: z.string().min(1),
  d: z.string().min(1),
  kid: z.string().min(1),
});

export interface SigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  /** The public half, as published in the key set. */
  readonly publicJwk: JWK;
}

// Parsed keys, per isolate, keyed by the secret's value so that a rotated secret is read afresh.
const parsed = new Map<string, Promise<SigningKey>>();

async function parse(secret: string): Promise<SigningKey> {
  let jwk: z.infer<typeof PrivateJwk>;
  try {
    jwk = PrivateJwk.parse(JSON.parse(secret));
  } catch {
    throw new Error(
      `The secret ${signingKeySecret} is not a private P-256 JSON Web Key with a kid.`,
    );
  }
  const { d: _private, ...publicJwk } = jwk;
  const [privateKey, publicKey] = await Promise.all([
    importJWK({ ...jwk, alg: signingAlgorithm }, signingAlgorithm),
    importJWK({ ...publicJwk, alg: signingAlgorithm }, signingAlgorithm),
  ]);
  // A JSON Web Key of type EC imports as a CryptoKey; only a symmetric one gives bytes.
  if (ArrayBuffer.isView(privateKey) || ArrayBuffer.isView(publicKey)) {
    throw new Error(`The secret ${signingKeySecret} did not import as a key pair.`);
  }
  return {
    kid: jwk.kid,
    privateKey,
    publicKey,
    publicJwk: { ...(await exportJWK(publicKey)), kid: jwk.kid, alg: signingAlgorithm, use: "sig" },
  };
}

/** The signing key. Fails when its secret is missing or malformed. */
export function signingKey(env: SigningKeyBindings): Promise<SigningKey> {
  const secret = env[signingKeySecret];
  if (typeof secret !== "string" || secret === "") {
    return Promise.reject(new Error(`The secret ${signingKeySecret} is not set.`));
  }
  let key = parsed.get(secret);
  if (key === undefined) {
    key = parse(secret);
    // A failed parse is not kept, so that fixing the secret takes effect at once.
    key.catch(() => parsed.delete(secret));
    parsed.set(secret, key);
  }
  return key;
}

/** The key that a token names in its `kid`: the signing key, if its `kid` is that one. */
export async function keyById(
  env: SigningKeyBindings,
  kid: string,
): Promise<SigningKey | undefined> {
  const key = await signingKey(env);
  return key.kid === kid ? key : undefined;
}
