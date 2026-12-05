// The publish step of the release workflow (`.github/workflows/changesets.yml`), run as
// `pnpm release` once a version pull request has been merged.
//
// Every package is private, so releasing one means tagging it. `changeset git-tag` tags each
// package whose version has no tag yet, as `<name>@<version>`, and reports each new tag to the
// Changesets action, which pushes it and opens a GitHub Release with the package's changelog entry.
//
// The CLI is the exception. dist, which builds its binaries, only understands tags such as
// `batzar-v1.2.0`, so the CLI's tag is renamed to that form before the action sees it. Its old
// form is never pushed, so `changeset git-tag` proposes it again on every later run: a version
// whose `batzar-v` tag already exists has been released and is dropped.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** One line of the newline-delimited JSON that Changesets writes to `CHANGESETS_OUTPUT`. */
const GitTagEvent = z.object({
  type: z.literal("git-tag"),
  tag: z.string(),
  packageName: z.string(),
});
export type GitTagEvent = z.infer<typeof GitTagEvent>;

/** The private package that versions the Rust CLI (ADR-0010). */
export const cliPackage = "@batzar/cli";

/** The tag dist reads for a version of the `batzar` crate (`tag-namespace` in dist-workspace.toml). */
export function cliTag(version: string): string {
  return `batzar-v${version}`;
}

/**
 * Renames the CLI's tag to the form dist reads, and drops it when that version is already
 * released. Other packages keep the tag Changesets gave them.
 */
export function toReleaseTags(
  events: ReadonlyArray<GitTagEvent>,
  tagExists: (tag: string) => boolean,
): Array<GitTagEvent> {
  const released: Array<GitTagEvent> = [];
  for (const event of events) {
    if (event.packageName !== cliPackage) {
      released.push(event);
      continue;
    }
    const version = event.tag.slice(`${cliPackage}@`.length);
    const tag = cliTag(version);
    if (!tagExists(tag)) {
      released.push({ ...event, tag });
    }
  }
  return released;
}

/** Reads the tags Changesets created, ignoring its other events. */
export function parseEvents(ndjson: string): Array<GitTagEvent> {
  return ndjson
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      const event = GitTagEvent.safeParse(JSON.parse(line));
      return event.success ? [event.data] : [];
    });
}

function git(...args: Array<string>): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function tagExists(tag: string): boolean {
  if (git("tag", "--list", tag) !== "") {
    return true;
  }
  return git("ls-remote", "--tags", "origin", `refs/tags/${tag}`) !== "";
}

function main(): void {
  const output = process.env["CHANGESETS_OUTPUT"];
  const scratch = mkdtempSync(join(tmpdir(), "batzar-release-"));
  const changesetsOutput = join(scratch, "events.ndjson");
  try {
    execFileSync("pnpm", ["exec", "changeset", "git-tag"], {
      stdio: "inherit",
      env: { ...process.env, CHANGESETS_OUTPUT: changesetsOutput },
    });
    // Changesets writes no file when it has nothing to tag.
    const events = existsSync(changesetsOutput)
      ? parseEvents(readFileSync(changesetsOutput, "utf8"))
      : [];
    const released = toReleaseTags(events, tagExists);
    // Swap the CLI's local tag for the renamed one, which the action pushes.
    for (const event of events) {
      if (event.packageName === cliPackage) {
        git("tag", "--delete", event.tag);
      }
    }
    for (const event of released) {
      if (event.packageName === cliPackage) {
        git("tag", event.tag);
      }
      console.log(`New tag: ${event.tag}`);
    }
    // Written even when empty, so that the action knows there was nothing to release.
    if (output) {
      appendFileSync(output, released.map((event) => `${JSON.stringify(event)}\n`).join(""));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main();
}
