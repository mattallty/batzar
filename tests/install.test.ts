// apps/cli/install.sh and install.ps1, run against stand-ins for curl, wget and PowerShell's web
// cmdlets that serve fake GitHub releases. CI runs both scripts against a real release too
// (.github/workflows/cli.yml).
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

const shScript = join(import.meta.dirname, "../apps/cli/install.sh");
const ps1Script = join(import.meta.dirname, "../apps/cli/install.ps1");
const api = "https://api.github.com/repos/WeAreNendo/batzar/releases?per_page=100";
const downloads = "https://github.com/WeAreNendo/batzar/releases/download";

function hostTarget(): string {
  const os = execFileSync("uname", ["-s"], { encoding: "utf8" }).trim();
  const arch = execFileSync("uname", ["-m"], { encoding: "utf8" }).trim();
  const cpu = arch === "arm64" || arch === "aarch64" ? "aarch64" : "x86_64";
  return os === "Darwin" ? `${cpu}-apple-darwin` : `${cpu}-unknown-linux-gnu`;
}

function hasCommand(command: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;
}

let work: string;
let bin: string;

interface FakeRelease {
  tag: string;
  /** Whether the Release workflow has attached the archives yet. */
  built?: boolean;
  prerelease?: boolean;
  /** The release notes. */
  body?: string;
}

/** The archive of a target, as the Release workflow names it. */
function archiveOf(target: string): string {
  return target.endsWith("windows-msvc") ? `batzar-${target}.zip` : `batzar-${target}.tar.xz`;
}

/**
 * Writes what GitHub's API answers for the releases, newest first, in `work`/releases.json, each
 * built release carrying the archive of `target` and its checksum.
 */
function listReleases(releases: Array<FakeRelease>, target: string): void {
  const archive = archiveOf(target);
  const listed = releases.map(({ tag, built = true, prerelease = false, body = "" }) => ({
    tag_name: tag,
    body,
    draft: false,
    prerelease,
    assets: (built ? [archive, `${archive}.sha256`] : []).map((name) => ({
      name,
      browser_download_url: `${downloads}/${encodeURIComponent(tag)}/${name}`,
    })),
  }));
  writeFileSync(join(work, "releases.json"), JSON.stringify(listed));
}

/** Writes the archive's checksum next to it, as the Release workflow does. */
function writeChecksum(dir: string, archive: string, corrupt: boolean): void {
  const digest = createHash("sha256")
    .update(readFileSync(join(dir, archive)))
    .digest("hex");
  writeFileSync(
    join(dir, `${archive}.sha256`),
    `${corrupt ? "0".repeat(64) : digest} *${archive}\n`,
  );
}

/** Makes `name` in `bin` a shell script. */
function fakeCommand(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}`);
  chmodSync(join(bin, name), 0o755);
}

/** Publishes the archive and checksum the Release workflow attaches to the release of `version`. */
function publishTarball(version: string, { corrupt = false } = {}): void {
  const target = hostTarget();
  const build = join(work, "build", `batzar-${target}`);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, "batzar"), `#!/bin/sh\necho "batzar ${version}"\n`);
  chmodSync(join(build, "batzar"), 0o755);
  const dir = join(work, "download", `batzar-v${version}`);
  mkdirSync(dir, { recursive: true });
  const archive = archiveOf(target);
  execFileSync("tar", ["-cJf", join(dir, archive), "-C", join(work, "build"), `batzar-${target}`]);
  writeChecksum(dir, archive, corrupt);
}

/**
 * Puts in `work`/tools every command install.sh runs, but curl, and a fake wget, GNU's or BusyBox's.
 */
function useWgetOnly({ busybox = false } = {}): void {
  // A wget that knows the options install.sh uses, and writes its headers as wget -S does.
  fakeCommand(
    "wget",
    `[ "$1" = --help ] && { echo "${busybox ? "BusyBox v1.37.0 multi-call binary." : "GNU Wget 1.25.0"}" >&2; exit 0; }
while [ $# -gt 0 ]; do
case "$1" in
  -O) out="$2"; shift 2 ;;
  -*) shift ;;
  *) url="$1"; shift ;;
esac
done
token="$([ -n "\${WGETRC:-}" ] && cat "$WGETRC")"
echo "wget $url [$token]" >> "${work}/calls.log"
echo "  HTTP/1.1 $("${bin}/serve" "$url" "$out") Whatever" >&2
`,
  );
  // Every command install.sh runs, but curl.
  const tools = join(work, "tools");
  mkdirSync(tools);
  for (const name of [
    "sh",
    "uname",
    "mktemp",
    "rm",
    "grep",
    "head",
    "tail",
    "sed",
    "cut",
    "cat",
    "printf",
    "sha256sum",
    "shasum",
    "tar",
    "xz",
    "mkdir",
    "cp",
    "chmod",
    "mv",
  ]) {
    const found = spawnSync("sh", ["-c", `command -v ${name}`], {
      encoding: "utf8",
    }).stdout.trim();
    if (found.startsWith("/")) {
      symlinkSync(found, join(tools, name));
    }
  }
  for (const name of ["wget", "serve"]) {
    symlinkSync(join(bin, name), join(tools, name));
  }
}

/** Runs install.sh, with the commands found on `path`. */
function installSh(env: Record<string, string> = {}, path = `${bin}:/usr/bin:/bin`) {
  return spawnSync("sh", [shScript], {
    encoding: "utf8",
    env: {
      PATH: path,
      HOME: join(work, "home"),
      BATZAR_INSTALL_DIR: join(work, "home/bin"),
      ...env,
    },
  });
}

/** Runs install.ps1 in PowerShell, with the fakes of `work`/fakes.ps1. */
function installPs1(env: Record<string, string> = {}) {
  return spawnSync(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `. '${join(work, "fakes.ps1")}'; Get-Content -Raw '${ps1Script}' | Invoke-Expression`,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: join(work, "home"),
        PROCESSOR_ARCHITECTURE: "AMD64",
        BATZAR_INSTALL_DIR: join(work, "home/bin"),
        ...env,
      },
    },
  );
}

/** What the fakes were asked for, one call a line. */
function calls(): string {
  return readFileSync(join(work, "calls.log"), "utf8");
}

describe.skipIf(process.platform === "win32")("install.sh", () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "batzar-install-"));
    bin = join(work, "fake-bin");
    mkdirSync(join(work, "download"), { recursive: true });
    mkdirSync(bin);
    // A GitHub that answers every call; a test may make the API refuse with `api-status`.
    fakeCommand(
      "serve",
      `# serve <url> <file>: copies what GitHub would answer into <file> and prints the HTTP status.
case "$1" in
  "${api}")
    if [ -f "${work}/api-status" ]; then cat "${work}/api-status"; exit 0; fi
    cp "${work}/releases.json" "$2" && echo 200 ;;
  "${downloads}/"*)
    file="${work}/download/\${1#${downloads}/}"
    if [ -f "$file" ]; then cp "$file" "$2" && echo 200; else echo 404; fi ;;
  *) echo 404 ;;
esac
`,
    );
    // A curl that knows the options install.sh uses. It logs each call with what came on standard
    // input, where install.sh writes the token.
    fakeCommand(
      "curl",
      `stdin=""
while [ $# -gt 0 ]; do
  case "$1" in
    -K) [ "$2" = - ] && stdin="$(cat)"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -w | --proto) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
echo "curl $url [$stdin]" >> "${work}/calls.log"
printf '%s' "$("${bin}/serve" "$url" "$out")"
`,
    );
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  test("installs the latest built CLI release, skipping prereleases and the releases of other packages", () => {
    publishTarball("0.3.0");
    listReleases(
      [
        {
          tag: "@batzar/api@0.5.0",
          body: `"browser_download_url": "${downloads}/batzar-v0.9.0/${archiveOf(hostTarget())}"`,
        },
        { tag: "batzar-v0.5.0-rc.1", prerelease: true },
        { tag: "batzar-v0.4.0", built: false },
        { tag: "batzar-v0.3.0" },
        { tag: "batzar-v0.2.0" },
      ],
      hostTarget(),
    );

    const result = installSh();

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Installed batzar 0.3.0");
    expect(calls()).toContain(`${downloads}/batzar-v0.3.0/${archiveOf(hostTarget())}`);
    const installed = execFileSync(join(work, "home/bin/batzar"), ["--version"], {
      encoding: "utf8",
    });
    expect(installed.trim()).toBe("batzar 0.3.0");
  });

  test("installs the version asked for, without calling the API", () => {
    publishTarball("0.2.0");

    const result = installSh({ BATZAR_VERSION: "v0.2.0" });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Installed batzar 0.2.0");
    expect(calls()).not.toContain("api.github.com");
  });

  test("refuses an archive whose checksum does not match", () => {
    publishTarball("0.3.0", { corrupt: true });
    listReleases([{ tag: "batzar-v0.3.0" }], hostTarget());

    const result = installSh();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("checksum");
    expect(existsSync(join(work, "home/bin/batzar"))).toBe(false);
  });

  test("says to set BATZAR_VERSION or GITHUB_TOKEN when GitHub's rate limit refuses", () => {
    writeFileSync(join(work, "api-status"), "403");

    const result = installSh();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("60 calls an hour");
    expect(result.stderr).toContain("BATZAR_VERSION");
    expect(result.stderr).toContain("GITHUB_TOKEN");
  });

  test("sends GITHUB_TOKEN to the API only, and not on the command line", () => {
    publishTarball("0.3.0");
    listReleases([{ tag: "batzar-v0.3.0" }], hostTarget());

    const result = installSh({ GITHUB_TOKEN: "ghp_test" });

    expect(result.status).toBe(0);
    const lines = calls().trim().split("\n");
    expect(lines[0]).toBe(`curl ${api} [header = "Authorization: Bearer ghp_test"]`);
    for (const line of lines.slice(1)) {
      expect(line).toMatch(/\[\]$/);
    }
  });

  test("installs the Intel binary on an Intel Mac", () => {
    fakeCommand("uname", `case "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n`);
    listReleases([{ tag: "batzar-v0.3.0" }], "x86_64-apple-darwin");

    installSh();

    expect(calls()).toContain(`${downloads}/batzar-v0.3.0/batzar-x86_64-apple-darwin.tar.xz`);
  });

  test("installs the Apple silicon binary from a shell that runs under Rosetta", () => {
    fakeCommand("uname", `case "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n`);
    fakeCommand("sysctl", "echo 1\n");
    listReleases([{ tag: "batzar-v0.3.0" }], "aarch64-apple-darwin");

    installSh();

    expect(calls()).toContain(`${downloads}/batzar-v0.3.0/batzar-aarch64-apple-darwin.tar.xz`);
  });

  test("says what is missing when there is no CLI release yet", () => {
    listReleases([{ tag: "@batzar/api@0.5.0" }], hostTarget());

    const result = installSh();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("found no release of the CLI");
  });

  test("installs with wget where there is no curl", () => {
    publishTarball("0.3.0");
    listReleases([{ tag: "batzar-v0.3.0" }], hostTarget());
    useWgetOnly();

    const result = installSh({ GITHUB_TOKEN: "ghp_test" }, join(work, "tools"));

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Installed batzar 0.3.0");
    const lines = calls().trim().split("\n");
    expect(lines[0]).toBe(`wget ${api} [header = Authorization: Bearer ghp_test]`);
    for (const line of lines.slice(1)) {
      expect(line).toMatch(/\[\]$/);
    }
  });

  test("calls the API without GITHUB_TOKEN through BusyBox's wget, which would show it, and says so", () => {
    publishTarball("0.3.0");
    listReleases([{ tag: "batzar-v0.3.0" }], hostTarget());
    useWgetOnly({ busybox: true });

    const result = installSh({ GITHUB_TOKEN: "ghp_test" }, join(work, "tools"));

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("cannot send GITHUB_TOKEN safely");
    expect(calls()).not.toContain("ghp_test");
  });
});

// PowerShell runs the script with its web cmdlets replaced by functions, which take precedence. The
// fake executable is a shell script, so this runs where PowerShell does outside Windows: on the
// Linux runners of CI, which have it. PowerShell takes seconds to start, twice in some tests.
describe.skipIf(process.platform === "win32" || !hasCommand("pwsh"))(
  "install.ps1",
  { timeout: 60_000 },
  () => {
    const target = "x86_64-pc-windows-msvc";
    const archive = archiveOf(target);

    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "batzar-install-"));
      mkdirSync(join(work, "download"), { recursive: true });
      writeFileSync(
        join(work, "fakes.ps1"),
        `$work = '${work}'
$downloads = '${downloads}'
function global:Invoke-RestMethod {
  param([string]$Uri, [hashtable]$Headers, [switch]$UseBasicParsing)
  Add-Content (Join-Path $work 'calls.log') "irm $Uri [$($Headers.Authorization)]"
  $status = Join-Path $work 'api-status'
  if (Test-Path $status) {
    # What PowerShell 7 throws for an answer that is not a success.
    $response = [System.Net.Http.HttpResponseMessage]::new([int](Get-Content $status))
    throw [Microsoft.PowerShell.Commands.HttpResponseException]::new('Response status code does not indicate success.', $response)
  }
  Get-Content -Raw (Join-Path $work 'releases.json') | ConvertFrom-Json
}
function global:Invoke-WebRequest {
  param([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing)
  Add-Content (Join-Path $work 'calls.log') "iwr $Uri"
  $file = Join-Path (Join-Path $work 'download') $Uri.Substring($downloads.Length + 1)
  if (-not (Test-Path $file)) { throw 'Response status code does not indicate success: 404 (Not Found).' }
  Copy-Item $file $OutFile
}
# The archive's executable is a shell script here, which must stay executable once extracted.
function global:Expand-Archive {
  param([string]$Path, [string]$DestinationPath)
  Microsoft.PowerShell.Archive\\Expand-Archive -Path $Path -DestinationPath $DestinationPath
  Get-ChildItem -Recurse -File $DestinationPath | ForEach-Object { chmod +x $_.FullName }
}
`,
      );
    });

    afterEach(() => {
      rmSync(work, { recursive: true, force: true });
    });

    function publish(version: string, { corrupt = false } = {}): void {
      const build = join(work, "build");
      mkdirSync(build, { recursive: true });
      writeFileSync(join(build, "batzar.exe"), `#!/bin/sh\necho "batzar ${version}"\n`);
      const dir = join(work, "download", `batzar-v${version}`);
      mkdirSync(dir, { recursive: true });
      execFileSync("pwsh", [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path '${join(build, "batzar.exe")}' -DestinationPath '${join(dir, archive)}'`,
      ]);
      writeChecksum(dir, archive, corrupt);
    }

    test("installs the latest built CLI release, skipping prereleases and the releases of other packages", () => {
      publish("0.3.0");
      listReleases(
        [
          { tag: "@batzar/api@0.5.0" },
          { tag: "batzar-v0.5.0-rc.1", prerelease: true },
          { tag: "batzar-v0.4.0", built: false },
          { tag: "batzar-v0.3.0" },
        ],
        target,
      );

      const result = installPs1();

      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Installed batzar 0.3.0");
      expect(calls()).toContain(`iwr ${downloads}/batzar-v0.3.0/${archive}`);
    });

    test("installs the version asked for, without calling the API", () => {
      publish("0.2.0");

      const result = installPs1({ BATZAR_VERSION: "v0.2.0" });

      expect(result.status).toBe(0);
      expect(calls()).not.toContain("irm");
    });

    test("refuses an archive whose checksum does not match", () => {
      publish("0.3.0", { corrupt: true });
      listReleases([{ tag: "batzar-v0.3.0" }], target);

      const result = installPs1();

      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain("checksum");
      expect(existsSync(join(work, "home/bin/batzar.exe"))).toBe(false);
    });

    test("says to set BATZAR_VERSION or GITHUB_TOKEN when GitHub's rate limit refuses, and uses the token", () => {
      writeFileSync(join(work, "api-status"), "403");

      const result = installPs1({ GITHUB_TOKEN: "ghp_test" });

      expect(result.status).not.toBe(0);
      const output = result.stderr + result.stdout;
      expect(output).toContain("60 calls an hour");
      expect(output).toContain("BATZAR_VERSION");
      expect(calls()).toContain(`irm ${api} [Bearer ghp_test]`);
    });

    test("refuses a machine that is not x64", () => {
      const result = installPs1({ PROCESSOR_ARCHITECTURE: "ARM64" });

      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain("no Windows build for ARM64");
    });
  },
);
