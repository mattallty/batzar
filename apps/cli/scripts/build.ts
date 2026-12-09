// Compiles `batzar` into a single-file executable with Bun (ADR-0024), for this machine or for the
// targets of a release, and packs each one as the install scripts read it.
//
//   node scripts/build.ts                  # dist/batzar for this machine
//   node scripts/build.ts --release        # every target, packed, with its checksum
//
// Bun only compiles: the CLI uses the standard APIs of Node.js, so its tests run under Vite+. Bun is
// the one named in .bun-version, on the PATH or given with BUN.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A release target: the name of its archive, and what Bun calls it. */
interface Target {
  readonly name: string;
  readonly bun: string;
  readonly windows?: boolean;
}

/** The targets of a release. The names are those of the archives that earlier releases attached, so
 * that the install scripts find them. The x64 builds run on processors without AVX2 too. */
export const TARGETS: ReadonlyArray<Target> = [
  { name: "aarch64-apple-darwin", bun: "bun-darwin-arm64" },
  { name: "x86_64-apple-darwin", bun: "bun-darwin-x64-baseline" },
  { name: "x86_64-unknown-linux-gnu", bun: "bun-linux-x64-baseline" },
  { name: "aarch64-unknown-linux-gnu", bun: "bun-linux-arm64" },
  { name: "x86_64-pc-windows-msvc", bun: "bun-windows-x64-baseline", windows: true },
];

const root = join(import.meta.dirname, "..");
const dist = join(root, "dist");
const bun = process.env["BUN"] ?? "bun";

function compile(outfile: string, target?: string): void {
  execFileSync(
    bun,
    [
      "build",
      "src/main.ts",
      "--compile",
      "--minify",
      // Parsed ahead of time: a command starts in a few milliseconds.
      "--bytecode",
      ...(target === undefined ? [] : [`--target=${target}`]),
      `--outfile=${outfile}`,
    ],
    { cwd: root, stdio: "inherit" },
  );
}

/** Packs `target`, as `batzar-<target>/batzar` in a tar.xz or `batzar.exe` in a zip, and writes the
 * checksum beside it as `<sha256> *<archive>`, the form the install scripts read. */
function pack(target: Target): void {
  const directory = `batzar-${target.name}`;
  const staged = join(dist, directory);
  mkdirSync(staged, { recursive: true });
  const executable = target.windows === true ? "batzar.exe" : "batzar";
  compile(join(staged, executable), target.bun);
  const archive = `${directory}.${target.windows === true ? "zip" : "tar.xz"}`;
  if (target.windows === true) {
    execFileSync("zip", ["-j", "-q", archive, join(directory, executable)], { cwd: dist });
  } else {
    execFileSync("tar", ["-cJf", archive, directory], { cwd: dist });
  }
  const digest = createHash("sha256")
    .update(readFileSync(join(dist, archive)))
    .digest("hex");
  writeFileSync(join(dist, `${archive}.sha256`), `${digest} *${archive}\n`);
  rmSync(staged, { recursive: true });
}

if (import.meta.main) {
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  if (process.argv.includes("--release")) {
    for (const target of TARGETS) {
      pack(target);
    }
  } else {
    compile(join(dist, process.platform === "win32" ? "batzar.exe" : "batzar"));
  }
}
