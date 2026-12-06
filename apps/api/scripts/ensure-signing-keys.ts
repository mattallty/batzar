// Gives a deployed environment the signing keys it lacks (ADR-0005, docs/deployment.md).
//
// The Deploy workflow runs it after every deployment of the API, with `CLOUDFLARE_ENV` set. It
// lists the secrets of that environment's Worker and, for each Region whose key is missing,
// generates one and uploads it with `wrangler secret bulk`. A key that exists is never replaced:
// replacing it would invalidate every token of its Region. The keys exist only in the memory of
// this process on their way to Cloudflare; nothing is printed or written to disk.

import { execFileSync } from "node:child_process";
import { newSigningKey, secretName } from "./signing-key.ts";
import type { KeyRegion } from "./signing-key.ts";

const environment = process.env.CLOUDFLARE_ENV ?? "";
if (environment !== "staging" && environment !== "production") {
  throw new Error("Set CLOUDFLARE_ENV to staging or production.");
}

function wrangler(args: Array<string>, input?: string): string {
  return execFileSync("pnpm", ["exec", "wrangler", ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

/** The names of the Worker's secrets. Fails rather than guess, so that a key is never replaced by mistake. */
function secretNames(): Set<string> {
  const output = wrangler(["secret", "list", "--format", "json"]);
  const listed: unknown = JSON.parse(output.slice(output.indexOf("[")));
  if (!Array.isArray(listed)) {
    throw new Error("wrangler secret list did not answer a list.");
  }
  return new Set(
    listed.map((secret: unknown) => {
      if (typeof secret !== "object" || secret === null || !("name" in secret)) {
        throw new Error("wrangler secret list answered an entry without a name.");
      }
      return String(secret.name);
    }),
  );
}

const existing = secretNames();
const missing = (["eu", "us"] as const satisfies ReadonlyArray<KeyRegion>).filter(
  (region) => !existing.has(secretName(region)),
);

if (missing.length === 0) {
  console.log(`The ${environment} Worker has its signing keys.`);
} else {
  const secrets: Record<string, string> = {};
  for (const region of missing) {
    secrets[secretName(region)] = newSigningKey(region);
  }
  wrangler(["secret", "bulk"], JSON.stringify(secrets));
  console.log(`Created ${missing.map(secretName).join(" and ")} on the ${environment} Worker.`);
}
