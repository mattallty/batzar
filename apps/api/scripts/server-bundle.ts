// Assembles the release that the Deploy workflow ships to the server (ADR-0022, docs/deployment.md):
//
//   pnpm --filter @batzar/api run build:server
//   node scripts/server-bundle.ts <bundle.tar.gz>
//
// A gzipped tar of `api.env`, the server's settings, read from the variables of this process's
// environment that src/server/config.ts names, and of `release/`: the commit (`REVISION`), the
// build (`dist/server`) and the migrations (`migrations/postgres`). The server's deploy script
// unpacks it, migrates, and reloads the API. A setting that is missing or wrong stops it here, by
// name, before anything reaches the server; a value is never printed.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConfigurationError, deployedSettings, readConfig } from "../src/server/config.ts";
import { environmentFile, isUnwritable } from "./environment-file.ts";
import type { ServerSettings } from "./environment-file.ts";

const api = join(import.meta.dirname, "..");

/**
 * The settings of `environment` that the server reads, checked as the server checks them, with a
 * stand-in for the database the server names itself. Throws a ConfigurationError naming what is
 * missing or wrong.
 */
export function settingsOf(environment: NodeJS.ProcessEnv): ServerSettings {
  const settings: Record<string, string> = {};
  for (const name of deployedSettings) {
    const value = environment[name];
    if (value !== undefined && value !== "") {
      settings[name] = value;
    }
  }
  readConfig({ ...settings, DATABASE_URL: "postgresql:///checked-on-the-server" });
  return settings;
}

/** The commit being deployed: the workflow's, or the checkout's. */
function revision(): string {
  const sha =
    process.env.GITHUB_SHA ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  return sha.trim();
}

function assemble(output: string): void {
  const settings = settingsOf(process.env);
  const build = join(api, "dist/server");
  if (
    !["server.mjs", "primary.mjs", "migrate.mjs", "delete-owner.mjs"].every((name) =>
      existsSync(join(build, name)),
    )
  ) {
    throw new Error(
      "dist/server holds no build: run `pnpm --filter @batzar/api run build:server`.",
    );
  }
  const work = mkdtempSync(join(tmpdir(), "batzar-bundle-"));
  try {
    writeFileSync(join(work, "api.env"), environmentFile(settings), { mode: 0o600 });
    const release = join(work, "release");
    mkdirSync(join(release, "migrations/postgres"), { recursive: true });
    writeFileSync(join(release, "REVISION"), `${revision()}\n`);
    cpSync(build, join(release, "dist/server"), { recursive: true });
    const migrations = join(api, "migrations/postgres");
    for (const name of readdirSync(migrations).filter((each) => each.endsWith(".sql"))) {
      cpSync(join(migrations, name), join(release, "migrations/postgres", name));
    }
    // COPYFILE_DISABLE keeps macOS's tar from adding its `._` files, as a bench run would.
    execFileSync("tar", ["-czf", resolve(output), "-C", work, "api.env", "release"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`Bundle written to ${output}, with ${Object.keys(settings).join(", ")}.`);
}

if (process.argv[1] === import.meta.filename) {
  const output = process.argv[2];
  if (output === undefined) {
    console.error("Usage: node scripts/server-bundle.ts <bundle.tar.gz>");
    process.exit(2);
  }
  try {
    assemble(output);
  } catch (error) {
    // Either names a setting, never its value: the message is safe to print.
    if (error instanceof ConfigurationError || isUnwritable(error)) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}
