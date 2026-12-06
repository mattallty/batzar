// Gives a deployed environment the secrets it lacks: the token signing keys (ADR-0005),
// AUTH_SECRET (ADR-0012), and the keys of its Turnstile widget, which it creates if needed.
// See docs/deployment.md.
//
// The Deploy workflow runs it after every deployment of the API, with `CLOUDFLARE_ENV` set. It
// lists the secrets of that environment's Worker, generates each one that is missing, and
// uploads them with `wrangler secret bulk`. A secret that exists is never replaced: a new
// signing key would invalidate every token of its Region, a new AUTH_SECRET would sign every
// Owner out. The values exist only in the memory of this process on their way to Cloudflare;
// nothing is printed or written to disk.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { experimental_readRawConfig } from "wrangler";
import { z } from "zod";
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

/** The secrets that hold an environment's Turnstile widget (docs/deployment.md). */
export const turnstileSecrets = ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"] as const;

/** The name of an environment's Turnstile widget, by which a later run finds it again. */
export function widgetName(environment: string): string {
  return `batzar-${environment}`;
}

const Widget = z.looseObject({ sitekey: z.string().min(1), name: z.string() });
const WidgetWithSecret = z.looseObject({ sitekey: z.string().min(1), secret: z.string().min(1) });

type Widget = z.infer<typeof Widget>;

/** The JSON of a given shape that a `wrangler … --json` command printed, after any notice. */
export function jsonIn<T>(output: string, schema: z.ZodType<T>): T {
  for (let start = output.search(/[[{]/); start >= 0;) {
    try {
      return schema.parse(JSON.parse(output.slice(start)));
    } catch {
      const next = output.slice(start + 1).search(/[[{]/);
      start = next < 0 ? -1 : start + 1 + next;
    }
  }
  throw new Error("wrangler printed no JSON of the expected shape.");
}

/**
 * What to do about Turnstile: nothing when the Worker has both keys, else reuse the widget of
 * that name (a run that stopped halfway), else create one.
 */
export function turnstilePlan(
  existing: ReadonlySet<string>,
  widgets: ReadonlyArray<Widget>,
  name: string,
): { action: "none" } | { action: "reuse"; sitekey: string } | { action: "create" } {
  if (turnstileSecrets.every((secret) => existing.has(secret))) {
    return { action: "none" };
  }
  const found = widgets.find((widget) => widget.name === name);
  return found === undefined ? { action: "create" } : { action: "reuse", sitekey: found.sitekey };
}

/** The website's hostname in an environment, from `SITE_ORIGIN` in wrangler.jsonc. */
function siteHostname(environment: string): string {
  const { rawConfig } = experimental_readRawConfig({
    config: join(import.meta.dirname, "..", "wrangler.jsonc"),
  });
  const config = z
    .object({ env: z.record(z.string(), z.object({ vars: z.object({ SITE_ORIGIN: z.url() }) })) })
    .parse(rawConfig);
  const origin = config.env[environment]?.vars.SITE_ORIGIN;
  if (origin === undefined) {
    throw new Error(`wrangler.jsonc has no SITE_ORIGIN for ${environment}.`);
  }
  return new URL(origin).hostname;
}

interface TurnstileKeys {
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET_KEY: string;
}

/**
 * The keys of the environment's widget, made if it does not exist, or `undefined` when the
 * Worker has them. Nothing secret is printed.
 */
function turnstileKeys(
  environment: string,
  existing: ReadonlySet<string>,
): TurnstileKeys | undefined {
  const name = widgetName(environment);
  let plan;
  try {
    const widgets = jsonIn(wrangler(["turnstile", "widget", "list", "--json"]), z.array(Widget));
    plan = turnstilePlan(existing, widgets, name);
  } catch (error) {
    throw new Error(
      "Could not list the Turnstile widgets. The API token needs the permission Account → Turnstile → Edit (docs/deployment.md).",
      { cause: error },
    );
  }
  if (plan.action === "none") {
    return undefined;
  }
  const output =
    plan.action === "reuse"
      ? wrangler(["turnstile", "widget", "get", plan.sitekey, "--json"])
      : wrangler([
          "turnstile",
          "widget",
          "create",
          name,
          "--domain",
          siteHostname(environment),
          "--mode",
          "managed",
          "--json",
        ]);
  const widget = jsonIn(output, WidgetWithSecret);
  console.log(
    plan.action === "reuse"
      ? `Using the Turnstile widget ${name}.`
      : `Created the Turnstile widget ${name} for ${siteHostname(environment)}.`,
  );
  return { TURNSTILE_SITE_KEY: widget.sitekey, TURNSTILE_SECRET_KEY: widget.secret };
}

function wrangler(args: Array<string>, input?: string): string {
  return execFileSync("pnpm", ["exec", "wrangler", ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

function upload(secrets: Record<string, string>, environment: string): void {
  wrangler(["secret", "bulk"], JSON.stringify(secrets));
  console.log(`Created ${Object.keys(secrets).join(", ")} on the ${environment} Worker.`);
}

function main(): void {
  const environment = process.env.CLOUDFLARE_ENV ?? "";
  if (environment !== "staging" && environment !== "production") {
    throw new Error("Set CLOUDFLARE_ENV to staging or production.");
  }
  const existing = secretNamesIn(wrangler(["secret", "list", "--format", "json"]));
  // The generated secrets first, so that a token without the Turnstile permission still gets
  // them in place before the Turnstile step fails.
  const missing = missingSecrets(existing);
  if (missing.length > 0) {
    upload(Object.fromEntries(missing.map((name) => [name, newSecret(name)])), environment);
  }
  const turnstile = turnstileKeys(environment, existing);
  if (turnstile !== undefined) {
    upload({ ...turnstile }, environment);
  }
  if (missing.length === 0 && turnstile === undefined) {
    console.log(`The ${environment} Worker has its secrets.`);
  }
}

if (process.argv[1] === import.meta.filename) {
  main();
}
