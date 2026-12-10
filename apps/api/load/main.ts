import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import pg from "pg";
import { fullProfile, scaledProfile } from "./profile.ts";
import { report } from "./report.ts";
import { runLoad, shardProcess } from "./run.ts";
import { sample } from "./sampler.ts";
import { manifestSchema, seed } from "./seed.ts";
import type { Manifest } from "./seed.ts";

/**
 * The load test of issue #174, as one command with a verb (load/README.md):
 *
 *   settings  writes the settings of the API of the run, with keys made for it alone
 *   seed      writes the generated Owners, Workspaces and Agents to the database of the run
 *   run       runs the generator against the API of the run
 *   sample    samples the server and PostgreSQL while the run lasts
 *   report    writes the report of a run, in Markdown
 *
 * It prints identifiers and numbers only, never a key.
 */

const [verb, ...rest] = process.argv.slice(2);

/**
 * A private P-256 JSON Web Key for the API of the run, as scripts/signing-key.ts makes one. That
 * script is not imported: bundled here, its own command would run and write a `.dev.vars`.
 */
function newSigningKey(region: "eu" | "us"): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const kid = `${region}-load-${randomUUID().slice(0, 8)}`;
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, kid });
}

function options<T extends Record<string, { type: "string" | "boolean"; multiple?: boolean }>>(
  spec: T,
) {
  return parseArgs({ args: rest, options: spec, allowPositionals: false }).values;
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === "") {
    throw new Error(`--${name} is required.`);
  }
  return value;
}

/** A list of cores such as `2-5,8`. */
function cores(text: string): Array<number> {
  return text.split(",").flatMap((part) => {
    const [from, to] = part.split("-").map(Number);
    if (from === undefined || Number.isNaN(from)) {
      return [];
    }
    const last = to ?? from;
    return Array.from({ length: last - from + 1 }, (_, index) => from + index);
  });
}

function readManifest(path: string): Manifest {
  const text: unknown = JSON.parse(readFileSync(path, "utf8"));
  return manifestSchema.parse(text);
}

switch (verb) {
  case "settings": {
    const values = options({
      out: { type: "string" },
      "database-url": { type: "string" },
      port: { type: "string" },
      processes: { type: "string" },
      "pool-size": { type: "string" },
      origin: { type: "string" },
    });
    const origin = values.origin ?? "https://api.load.invalid";
    const settings = {
      DATABASE_URL: required(values["database-url"], "database-url"),
      PORT: values.port ?? "8788",
      PROCESSES: values.processes ?? "4",
      DATABASE_POOL_SIZE: values["pool-size"] ?? "10",
      SITE_ORIGIN: "https://load.invalid",
      API_ORIGIN: origin,
      EMAIL_DELIVERY: "log",
      EMAIL_DAILY_CAP: "1000",
      // Cloudflare's test keys of Turnstile, as wrangler.jsonc gives them: no email goes out.
      TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
      TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
      TOKEN_SIGNING_KEY_EU: newSigningKey("eu"),
      TOKEN_SIGNING_KEY_US: newSigningKey("us"),
      AUTH_SECRET: randomBytes(32).toString("base64url"),
    };
    const text = Object.entries(settings)
      .map(([name, value]) => `${name}='${value}'`)
      .join("\n");
    writeFileSync(required(values.out, "out"), `${text}\n`, { mode: 0o600 });
    console.log(JSON.stringify({ event: "settings_written" }));
    break;
  }
  case "seed": {
    const values = options({
      "database-url": { type: "string" },
      agents: { type: "string" },
      manifest: { type: "string" },
    });
    const agents = values.agents === undefined ? fullProfile.agents : Number(values.agents);
    const pool = new pg.Pool({
      connectionString: required(values["database-url"], "database-url"),
    });
    try {
      const started = Date.now();
      const manifest = await seed(pool, scaledProfile(agents));
      writeFileSync(required(values.manifest, "manifest"), JSON.stringify(manifest));
      console.log(
        JSON.stringify({
          event: "seeded",
          agents,
          projects: manifest.projects.length,
          seconds: (Date.now() - started) / 1000,
        }),
      );
    } finally {
      await pool.end();
    }
    break;
  }
  case "run": {
    const values = options({
      manifest: { type: "string" },
      env: { type: "string" },
      target: { type: "string" },
      out: { type: "string" },
      shards: { type: "string" },
      rate: { type: "string" },
      "waits-per-second": { type: "string" },
      "local-addresses": { type: "string" },
      sockets: { type: "string" },
      warmup: { type: "string" },
      steady: { type: "string" },
      reload: { type: "string" },
      interval: { type: "string" },
    });
    const env = parseEnv(readFileSync(required(values.env, "env"), "utf8"));
    const manifest = readManifest(required(values.manifest, "manifest"));
    await runLoad({
      manifest,
      target: values.target ?? `http://127.0.0.1:${env.PORT ?? "8788"}`,
      origin: required(env.API_ORIGIN, "env's API_ORIGIN"),
      keys: {
        TOKEN_SIGNING_KEY_EU: required(env.TOKEN_SIGNING_KEY_EU, "env's TOKEN_SIGNING_KEY_EU"),
        TOKEN_SIGNING_KEY_US: required(env.TOKEN_SIGNING_KEY_US, "env's TOKEN_SIGNING_KEY_US"),
      },
      out: required(values.out, "out"),
      shards: Number(values.shards ?? "4"),
      rate: values.rate === undefined ? undefined : Number(values.rate),
      waitsPerSecond: Number(values["waits-per-second"] ?? "500"),
      localAddresses: (values["local-addresses"] ?? "127.0.0.1").split(","),
      socketsPerAddress: Number(values.sockets ?? "64"),
      phases: {
        warmup: Number(values.warmup ?? "300"),
        steady: Number(values.steady ?? "1800"),
        reload: Number(values.reload ?? "600"),
      },
      intervalMs: Number(values.interval ?? "10") * 1000,
      onInterval: () => undefined,
    });
    console.log(JSON.stringify({ event: "run_done" }));
    break;
  }
  case "shard": {
    const values = options({ interval: { type: "string" } });
    shardProcess(Number(values.interval ?? "10") * 1000);
    break;
  }
  case "sample": {
    const values = options({
      "database-url": { type: "string" },
      database: { type: "string" },
      "api-pid": { type: "string" },
      port: { type: "string" },
      cgroup: { type: "string", multiple: true },
      "serving-cpus": { type: "string" },
      out: { type: "string" },
      every: { type: "string" },
      "until-file": { type: "string" },
    });
    const until = required(values["until-file"], "until-file");
    await sample(
      {
        databaseUrl: required(values["database-url"], "database-url"),
        database: required(values.database, "database"),
        apiPid: Number(required(values["api-pid"], "api-pid")),
        port: Number(values.port ?? "8788"),
        cgroups: Object.fromEntries(
          (values.cgroup ?? []).map((entry) => {
            const at = entry.indexOf("=");
            return [entry.slice(0, at), entry.slice(at + 1)];
          }),
        ),
        servingCpus: cores(required(values["serving-cpus"], "serving-cpus")),
        out: required(values.out, "out"),
        everyMs: Number(values.every ?? "5") * 1000,
      },
      () => existsSync(until) && readFileSync(until, "utf8").trim() === "done",
    );
    break;
  }
  case "report": {
    const values = options({ dir: { type: "string" }, manifest: { type: "string" } });
    const manifest = readManifest(required(values.manifest, "manifest"));
    process.stdout.write(report(required(values.dir, "dir"), manifest.profile));
    break;
  }
  default:
    console.error("Usage: load.mjs settings|seed|run|sample|report [options] (load/README.md)");
    process.exit(2);
}
