import { z } from "zod";

/**
 * The configuration of the server, read from its environment once, as it starts. The settings of
 * the API (SITE_ORIGIN, the signing keys, AUTH_SECRET…) are the variables and secrets that
 * `wrangler.jsonc` gives the Worker, under the same names; the others say how the server runs.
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

    // The settings of the API, as wrangler.jsonc names them.
    SITE_ORIGIN: z.url(),
    API_ORIGIN: z.url(),
    // No default: `log` would print codes and addresses, and a cap is the deployment's to choose.
    EMAIL_DELIVERY: z.enum(["send", "log", "capture"]),
    EMAIL_DAILY_CAP: z.string().regex(/^\d+$/),
    TURNSTILE_SITE_KEY: z.string().min(1),
    TURNSTILE_SECRET_KEY: z.string().min(1),
    TOKEN_SIGNING_KEY_EU: z.string().min(1),
    TOKEN_SIGNING_KEY_US: z.string().min(1),
    AUTH_SECRET: z.string().min(32),
    // The server sends email through the REST API of Email Service (ADR-0022), which these name:
    // the Cloudflare account of the sending domain, and an API token of it allowed to send.
    EMAIL_ACCOUNT_ID: z.string().min(1).optional(),
    EMAIL_API_TOKEN: z.string().min(1).optional(),
    // The secret the website sends with the visitor's address (src/caller-address.ts).
    SITE_SECRET: z.string().min(32).optional(),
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

/** The settings of the API that the server passes on to it, as the Worker's bindings. */
export type ApiSettings = Pick<
  Cloudflare.Env,
  | "SITE_ORIGIN"
  | "API_ORIGIN"
  | "EMAIL_DELIVERY"
  | "EMAIL_DAILY_CAP"
  | "TURNSTILE_SITE_KEY"
  | "TURNSTILE_SECRET_KEY"
  | "TOKEN_SIGNING_KEY_EU"
  | "TOKEN_SIGNING_KEY_US"
  | "AUTH_SECRET"
  | "EMAIL_ACCOUNT_ID"
  | "EMAIL_API_TOKEN"
  | "SITE_SECRET"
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
      TOKEN_SIGNING_KEY_EU: data.TOKEN_SIGNING_KEY_EU,
      TOKEN_SIGNING_KEY_US: data.TOKEN_SIGNING_KEY_US,
      AUTH_SECRET: data.AUTH_SECRET,
      EMAIL_ACCOUNT_ID: data.EMAIL_ACCOUNT_ID,
      EMAIL_API_TOKEN: data.EMAIL_API_TOKEN,
      SITE_SECRET: data.SITE_SECRET,
    },
  };
}
