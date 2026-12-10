// Makes the secrets the API needs: the private keys that sign the identity service's tokens,
// one per Region (ADR-0005), and AUTH_SECRET, which signs the cookies of Owner sign-in (ADR-0012).
//
// `node scripts/signing-key.ts` writes the settings of the local server to `.env.local`, which
// `pnpm dev` reads through ENVIRONMENT_FILE (src/server/main.ts): those it lacks only, so that its
// keys and the settings changed by hand stay. The tests make their own secrets, and production's
// are the secrets of the GitHub environment `server` (docs/deployment.md).

import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { environmentFile } from "./environment-file.ts";

export type KeyRegion = "eu" | "us";

/** A private P-256 JSON Web Key, as a secret of the server holds it, with a `kid` naming its Region. */
export function newSigningKey(region: KeyRegion): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const kid = `${region}-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, kid });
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

/**
 * The settings of the local server that are no secret: PostgreSQL in the container that
 * apps/api/README.md starts, the website of `astro dev`, email printed rather than sent, and
 * Cloudflare's test keys of Turnstile, which every token passes.
 */
const localSettings = {
  DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:55432/postgres",
  PROCESSES: "1",
  SITE_ORIGIN: "http://localhost:4321",
  API_ORIGIN: "http://localhost:8787",
  EMAIL_DELIVERY: "log",
  EMAIL_DAILY_CAP: "1000",
  TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
  TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
};

if (process.argv[1] === import.meta.filename) {
  const file = join(import.meta.dirname, "..", ".env.local");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const present = parseEnv(current);
  const missing: Record<string, string> = {};
  for (const [name, value] of Object.entries(localSettings)) {
    if (present[name] === undefined) {
      missing[name] = value;
    }
  }
  for (const name of generatedSecrets) {
    if (present[name] === undefined) {
      missing[name] = newSecret(name);
    }
  }
  const added = environmentFile(missing);
  if (added !== "") {
    writeFileSync(
      file,
      `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}${added}`,
      {
        mode: 0o600,
      },
    );
  }
  const names = Object.keys(missing);
  console.log(
    names.length === 0
      ? "The settings are already in .env.local."
      : `Wrote ${names.join(", ")} to .env.local.`,
  );
}
