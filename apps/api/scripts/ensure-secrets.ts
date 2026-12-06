// Gives a deployed environment the secrets it lacks: the token signing keys (ADR-0005) and
// AUTH_SECRET (ADR-0012). See docs/deployment.md.
//
// The Deploy workflow runs it after every deployment of the API, with `CLOUDFLARE_ENV` set. It
// lists the secrets of that environment's Worker, generates each one that is missing, and
// uploads them with `wrangler secret bulk`. A secret that exists is never replaced: a new
// signing key would invalidate every token of its Region, a new AUTH_SECRET would sign every
// Owner out. The values exist only in the memory of this process on their way to Cloudflare;
// nothing is printed or written to disk.

import { execFileSync } from "node:child_process";
import { generatedSecrets, newSecret } from "./signing-key.ts";
import type { GeneratedSecret } from "./signing-key.ts";

/** The names in the output of `wrangler secret list --format json`. Fails rather than guess. */
export function secretNamesIn(output: string): Set<string> {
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

/** The secrets the Worker lacks: only those are made, so none is ever replaced. */
export function missingSecrets(existing: ReadonlySet<string>): Array<GeneratedSecret> {
  return generatedSecrets.filter((name) => !existing.has(name));
}

function wrangler(args: Array<string>, input?: string): string {
  return execFileSync("pnpm", ["exec", "wrangler", ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

function main(): void {
  const environment = process.env.CLOUDFLARE_ENV ?? "";
  if (environment !== "staging" && environment !== "production") {
    throw new Error("Set CLOUDFLARE_ENV to staging or production.");
  }
  const missing = missingSecrets(secretNamesIn(wrangler(["secret", "list", "--format", "json"])));
  if (missing.length === 0) {
    console.log(`The ${environment} Worker has its secrets.`);
    return;
  }
  const secrets = Object.fromEntries(missing.map((name) => [name, newSecret(name)]));
  wrangler(["secret", "bulk"], JSON.stringify(secrets));
  console.log(`Created ${missing.join(", ")} on the ${environment} Worker.`);
}

if (process.argv[1] === import.meta.filename) {
  main();
}
