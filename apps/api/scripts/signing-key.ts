// Makes the secrets the API needs: the private keys that sign the identity service's tokens,
// one per Region (ADR-0005), and AUTH_SECRET, which signs the cookies of Owner sign-in (ADR-0012).
//
// `node scripts/signing-key.ts` writes the secrets of the local Worker to `.dev.vars`, unless
// they are there already. The tests make their own, and the Deploy workflow creates the secrets of an
// environment that lacks them (`scripts/ensure-secrets.ts`).

import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type KeyRegion = "eu" | "us";

/** A private P-256 JSON Web Key, as a Worker secret holds it, with a `kid` naming its Region. */
export function newSigningKey(region: KeyRegion): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const kid = `${region}-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, kid });
}

/** The name of the secret that holds the key of a Region. */
export function secretName(region: KeyRegion): string {
  return `TOKEN_SIGNING_KEY_${region.toUpperCase()}`;
}

/** The secret that signs the cookies of Owner sign-in in both Regions (ADR-0012). */
export function newAuthSecret(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Every secret the API makes for itself, by name, with how to make a new one. None is ever
 * replaced once it exists: a new signing key invalidates its Region's tokens, a new
 * AUTH_SECRET signs every Owner out.
 */
export const generatedSecrets = [
  "TOKEN_SIGNING_KEY_EU",
  "TOKEN_SIGNING_KEY_US",
  "AUTH_SECRET",
] as const;

export type GeneratedSecret = (typeof generatedSecrets)[number];

/** A new value for one of the secrets the API makes. */
export function newSecret(name: GeneratedSecret): string {
  switch (name) {
    case "TOKEN_SIGNING_KEY_EU":
      return newSigningKey("eu");
    case "TOKEN_SIGNING_KEY_US":
      return newSigningKey("us");
    case "AUTH_SECRET":
      return newAuthSecret();
  }
}

if (process.argv[1] === import.meta.filename) {
  const file = join(import.meta.dirname, "..", ".dev.vars");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const missing = generatedSecrets.filter((name) => !new RegExp(`^${name}=`, "m").test(current));
  let added = "";
  for (const name of missing) {
    added += `${name}='${newSecret(name)}'\n`;
  }
  if (added !== "") {
    writeFileSync(
      file,
      `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}${added}`,
      {
        mode: 0o600,
      },
    );
  }
  console.log(
    missing.length === 0
      ? "The secrets are already in .dev.vars."
      : `Wrote ${missing.join(", ")} to .dev.vars.`,
  );
}
