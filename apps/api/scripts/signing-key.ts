// Makes the private keys that sign the identity service's tokens, one per Region (ADR-0005).
//
// `node scripts/signing-key.ts` writes the keys of the local Worker to `.dev.vars`, unless they
// are there already. The tests make their own, and the Deploy workflow creates the secrets of an
// environment that lacks them (`scripts/ensure-signing-keys.ts` at the root).

import { generateKeyPairSync, randomUUID } from "node:crypto";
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

if (process.argv[1] === import.meta.filename) {
  const file = join(import.meta.dirname, "..", ".dev.vars");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const missing = (["eu", "us"] as const).filter(
    (region) => !new RegExp(`^${secretName(region)}=`, "m").test(current),
  );
  let added = "";
  for (const region of missing) {
    added += `${secretName(region)}='${newSigningKey(region)}'\n`;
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
      ? "The signing keys are already in .dev.vars."
      : `Wrote ${missing.map(secretName).join(" and ")} to .dev.vars.`,
  );
}
