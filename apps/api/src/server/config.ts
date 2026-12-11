import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { z } from "zod";
import type { Env } from "../env.ts";
import { logServerEvent } from "../request-log.ts";

/**
 * The configuration of the server, read from its environment as each process starts, and by the
 * primary as it reloads. The settings of
 * the API (SITE_ORIGIN, the signing keys, AUTH_SECRET…) reach it as `c.env` (src/env.ts), under
 * the same names; the others say how the server runs.
 */

/** A whole number from the environment, within bounds. */
function count(min: number, max: number) {
  return z.coerce.number().int().min(min).max(max);
}

const Environment = z
  .object({
    /** Where PostgreSQL is: `postgres://user:password@host:port/database`. */
    DATABASE_URL: z.string().min(1),
    /** The connections that each process keeps to PostgreSQL. */
    DATABASE_POOL_SIZE: count(1, 100).default(10),
    /**
     * How many processes serve the API (ADR-0022): four on six cores to start, leaving the others
     * to PostgreSQL, until the load test sets it.
     */
    PROCESSES: count(1, 256).default(4),
    /** The port the processes listen on, which Cloudflare Tunnel reaches. */
    PORT: count(0, 65_535).default(8787),
    /** The address the processes listen on: the loopback, where only the tunnel reaches. */
    HOST: z.string().min(1).default("127.0.0.1"),

    // The settings of the API, as src/env.ts names them.
    SITE_ORIGIN: z.url(),
    API_ORIGIN: z.url(),
    // No default: `log` would print codes and addresses, and a cap is the deployment's to choose.
    EMAIL_DELIVERY: z.enum(["send", "log", "capture"]),
    EMAIL_DAILY_CAP: z.string().regex(/^\d+$/),
    TURNSTILE_SITE_KEY: z.string().min(1),
    TURNSTILE_SECRET_KEY: z.string().min(1),
    TOKEN_SIGNING_KEY: z.string().min(1),
    AUTH_SECRET: z.string().min(32),
    // The server sends email through the REST API of Email Service (ADR-0022), which these name:
    // the Cloudflare account of the sending domain, and an API token of it allowed to send.
    EMAIL_ACCOUNT_ID: z.string().min(1).optional(),
    EMAIL_API_TOKEN: z.string().min(1).optional(),
    // The secret the website sends with the visitor's address (src/caller-address.ts).
    SITE_SECRET: z.string().min(32).optional(),
    // The Operators (ADR-0033), by Owner identifier, separated by commas or spaces: empty, none.
    OPERATOR_OWNER_IDS: z
      .string()
      .regex(/^[\s,]*(?:own_[0-9A-Z]{26}(?:[\s,]+own_[0-9A-Z]{26})*)?[\s,]*$/)
      .optional(),
    // The OAuth applications of GitHub and Google sign-in (ADR-0032). A provider whose two
    // settings are not both set is not offered, and the server starts without it.
    OAUTH_GITHUB_CLIENT_ID: z.string().min(1).optional(),
    OAUTH_GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
    OAUTH_GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    OAUTH_GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  })
  .superRefine((environment, context) => {
    // Where email goes out, the server has nothing else to send it through.
    if (environment.EMAIL_DELIVERY === "send") {
      for (const name of ["EMAIL_ACCOUNT_ID", "EMAIL_API_TOKEN"] as const) {
        if (environment[name] === undefined) {
          context.addIssue({ code: "custom", path: [name], message: "Needed to send email." });
        }
      }
    }
  });

/**
 * The variables the server reads but DATABASE_URL, which names its database on the machine: those
 * that a deploy writes to the file of ENVIRONMENT_FILE (scripts/server-bundle.ts).
 */
export const deployedSettings: ReadonlyArray<string> = Object.keys(Environment.shape).filter(
  (name) => name !== "DATABASE_URL",
);

/** The settings of the API that the server passes on to it, as `c.env` (src/server/bindings.ts). */
export type ApiSettings = Pick<
  Env,
  | "SITE_ORIGIN"
  | "API_ORIGIN"
  | "EMAIL_DELIVERY"
  | "EMAIL_DAILY_CAP"
  | "TURNSTILE_SITE_KEY"
  | "TURNSTILE_SECRET_KEY"
  | "TOKEN_SIGNING_KEY"
  | "AUTH_SECRET"
  | "EMAIL_ACCOUNT_ID"
  | "EMAIL_API_TOKEN"
  | "SITE_SECRET"
  | "OPERATOR_OWNER_IDS"
  | "OAUTH_GITHUB_CLIENT_ID"
  | "OAUTH_GITHUB_CLIENT_SECRET"
  | "OAUTH_GOOGLE_CLIENT_ID"
  | "OAUTH_GOOGLE_CLIENT_SECRET"
>;

export interface ServerConfig {
  readonly databaseUrl: string;
  readonly poolSize: number;
  readonly processes: number;
  readonly port: number;
  readonly host: string;
  readonly settings: ApiSettings;
}

/** A variable of the environment that is missing or wrong, by name only: never its value. */
export class ConfigurationError extends Error {
  readonly variables: ReadonlyArray<string>;

  constructor(variables: ReadonlyArray<string>) {
    super(`These variables of the environment are missing or wrong: ${variables.join(", ")}.`);
    this.name = "ConfigurationError";
    this.variables = variables;
  }
}

/** Reads the configuration from `environment`, or throws a ConfigurationError that names what is wrong. */
export function readConfig(
  environment: Readonly<Record<string, string | undefined>>,
): ServerConfig {
  const parsed = Environment.safeParse(environment);
  if (!parsed.success) {
    const names = new Set(parsed.error.issues.map((issue) => String(issue.path[0])));
    throw new ConfigurationError([...names].toSorted());
  }
  const { data } = parsed;
  return {
    databaseUrl: data.DATABASE_URL,
    poolSize: data.DATABASE_POOL_SIZE,
    processes: data.PROCESSES,
    port: data.PORT,
    host: data.HOST,
    settings: {
      SITE_ORIGIN: data.SITE_ORIGIN,
      API_ORIGIN: data.API_ORIGIN,
      EMAIL_DELIVERY: data.EMAIL_DELIVERY,
      EMAIL_DAILY_CAP: data.EMAIL_DAILY_CAP,
      TURNSTILE_SITE_KEY: data.TURNSTILE_SITE_KEY,
      TURNSTILE_SECRET_KEY: data.TURNSTILE_SECRET_KEY,
      TOKEN_SIGNING_KEY: data.TOKEN_SIGNING_KEY,
      AUTH_SECRET: data.AUTH_SECRET,
      EMAIL_ACCOUNT_ID: data.EMAIL_ACCOUNT_ID,
      EMAIL_API_TOKEN: data.EMAIL_API_TOKEN,
      SITE_SECRET: data.SITE_SECRET,
      OPERATOR_OWNER_IDS: data.OPERATOR_OWNER_IDS,
      OAUTH_GITHUB_CLIENT_ID: data.OAUTH_GITHUB_CLIENT_ID,
      OAUTH_GITHUB_CLIENT_SECRET: data.OAUTH_GITHUB_CLIENT_SECRET,
      OAUTH_GOOGLE_CLIENT_ID: data.OAUTH_GOOGLE_CLIENT_ID,
      OAUTH_GOOGLE_CLIENT_SECRET: data.OAUTH_GOOGLE_CLIENT_SECRET,
    },
  };
}

/**
 * The environment the configuration is read from: the process's own, and over it the file that
 * `ENVIRONMENT_FILE` names, where there is one. Every process reads that file as it starts, and a
 * primary as it reloads, so that a reload applies the settings a deploy wrote there, which
 * systemd's own environment would not.
 */
function environment(): NodeJS.ProcessEnv {
  const file = process.env.ENVIRONMENT_FILE;
  if (file === undefined || file === "") {
    return process.env;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new ConfigurationError(["ENVIRONMENT_FILE"]);
  }
  return { ...process.env, ...parseEnv(text) };
}

/** The configuration of this process, or null once its error is logged: what is wrong, by name only. */
export function loadConfig(): ServerConfig | null {
  try {
    return readConfig(environment());
  } catch (error) {
    if (error instanceof ConfigurationError) {
      logServerEvent({
        event: "configuration_invalid",
        pid: process.pid,
        variables: error.variables,
      });
      return null;
    }
    throw error;
  }
}
