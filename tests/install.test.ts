// apps/cli/install.sh, run against a stand-in for the GitHub CLI that serves a fake release.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

const script = join(import.meta.dirname, "../apps/cli/install.sh");

function hostTarget(): string {
  const os = execFileSync("uname", ["-s"], { encoding: "utf8" }).trim();
  const arch = execFileSync("uname", ["-m"], { encoding: "utf8" }).trim();
  const cpu = arch === "arm64" || arch === "aarch64" ? "aarch64" : "x86_64";
  return os === "Darwin" ? `${cpu}-apple-darwin` : `${cpu}-unknown-linux-gnu`;
}

let work: string;
let release: string;
let bin: string;

/** Builds the archive and checksum dist would attach to the release of `version`. */
function publish(version: string, { corrupt = false } = {}): void {
  const target = hostTarget();
  const root = join(work, "build", `batzar-${target}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "batzar"), `#!/bin/sh\necho "batzar ${version}"\n`);
  chmodSync(join(root, "batzar"), 0o755);
  const archive = `batzar-${target}.tar.xz`;
  execFileSync("tar", [
    "-cJf",
    join(release, archive),
    "-C",
    join(work, "build"),
    `batzar-${target}`,
  ]);
  const digest = createHash("sha256")
    .update(readFileSync(join(release, archive)))
    .digest("hex");
  writeFileSync(
    join(release, `${archive}.sha256`),
    `${corrupt ? "0".repeat(64) : digest} *${archive}\n`,
  );
}

interface FakeRelease {
  tag: string;
  /** Whether dist has attached the archives yet. */
  built?: boolean;
}

/**
 * A `gh` that answers the release query of install.sh, newest first, and downloads from the fake
 * release. Every call is logged so that the test can see which tag was downloaded.
 */
function fakeGh(releases: Array<FakeRelease>): void {
  // What the jq filter of install.sh keeps: CLI releases that carry the archive.
  const listed = releases
    .flatMap(({ tag, built = true }) => (tag.startsWith("batzar-v") && built ? [tag] : []))
    .join("\n");
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
echo "$*" >> "${work}/gh.log"
case "$1" in
  api) [ -n '${listed}' ] && printf '%s\\n' '${listed}' ;;
  release)
    shift 2
    while [ $# -gt 0 ]; do
      case "$1" in
        --dir) dir="$2"; shift 2 ;;
        --pattern) cp "${release}/$2" "$dir/"; shift 2 ;;
        *) shift ;;
      esac
    done ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
}

function install(env: Record<string, string> = {}) {
  return spawnSync("sh", [script], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: join(work, "home"),
      BATZAR_INSTALL_DIR: join(work, "home/bin"),
      ...env,
    },
  });
}

describe.skipIf(process.platform === "win32")("install.sh", () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "batzar-install-"));
    release = join(work, "release");
    bin = join(work, "fake-bin");
    mkdirSync(release);
    mkdirSync(bin);
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  test("installs the latest built CLI release, skipping the releases of other packages", () => {
    publish("0.3.0");
    fakeGh([
      { tag: "@batzar/api@0.5.0" },
      { tag: "batzar-v0.4.0", built: false },
      { tag: "batzar-v0.3.0" },
      { tag: "batzar-v0.2.0" },
    ]);

    const result = install();

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Installed batzar 0.3.0");
    expect(readFileSync(join(work, "gh.log"), "utf8")).toContain("release download batzar-v0.3.0");
    const installed = execFileSync(join(work, "home/bin/batzar"), ["--version"], {
      encoding: "utf8",
    });
    expect(installed.trim()).toBe("batzar 0.3.0");
  });

  test("installs the version asked for", () => {
    publish("0.2.0");
    fakeGh([{ tag: "batzar-v0.3.0" }, { tag: "batzar-v0.2.0" }]);

    const result = install({ BATZAR_VERSION: "v0.2.0" });

    expect(result.status).toBe(0);
    expect(readFileSync(join(work, "gh.log"), "utf8")).toContain("release download batzar-v0.2.0");
  });

  test("refuses an archive whose checksum does not match", () => {
    publish("0.3.0", { corrupt: true });
    fakeGh([{ tag: "batzar-v0.3.0" }]);

    const result = install();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("checksum");
    expect(() => readFileSync(join(work, "home/bin/batzar"))).toThrow();
  });

  test("sends an Intel Mac to a build from source, since no binary is built for it", () => {
    writeFileSync(
      join(bin, "uname"),
      `#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n`,
    );
    chmodSync(join(bin, "uname"), 0o755);
    fakeGh([{ tag: "batzar-v0.3.0" }]);

    const result = install();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no prebuilt binary for Intel Macs");
    expect(result.stderr).toContain(
      "cargo install --locked --git https://github.com/mattallty/batzar batzar",
    );
    expect(() => readFileSync(join(work, "gh.log"))).toThrow();
  });

  test("installs the Apple silicon binary from a shell that runs under Rosetta", () => {
    writeFileSync(
      join(bin, "uname"),
      `#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n`,
    );
    writeFileSync(join(bin, "sysctl"), `#!/bin/sh\necho 1\n`);
    chmodSync(join(bin, "uname"), 0o755);
    chmodSync(join(bin, "sysctl"), 0o755);
    fakeGh([{ tag: "batzar-v0.3.0" }]);

    const result = install();

    expect(result.stderr).not.toContain("Intel Macs");
    expect(readFileSync(join(work, "gh.log"), "utf8")).toContain(
      "--pattern batzar-aarch64-apple-darwin.tar.xz",
    );
  });

  test("says what is missing when there is no CLI release yet", () => {
    fakeGh([{ tag: "@batzar/api@0.5.0" }]);

    const result = install();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("found no release of the CLI");
  });
});
