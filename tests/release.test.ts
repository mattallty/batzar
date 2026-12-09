import { describe, expect, test } from "vite-plus/test";
import { parseEvents, toReleaseTags } from "../scripts/release.ts";
import type { GitTagEvent } from "../scripts/release.ts";

function tagged(packageName: string, version: string): GitTagEvent {
  return { type: "git-tag", tag: `${packageName}@${version}`, packageName };
}

describe("release tags", () => {
  test("packages other than the CLI keep the tag Changesets gave them", () => {
    const events = [tagged("@batzar/api", "0.2.0"), tagged("@batzar/web", "0.1.1")];
    expect(toReleaseTags(events, () => false)).toEqual(events);
  });

  test("the CLI is tagged in the form its Release workflow reads", () => {
    expect(toReleaseTags([tagged("@batzar/cli", "0.3.0")], () => false)).toEqual([
      { type: "git-tag", tag: "batzar-v0.3.0", packageName: "@batzar/cli" },
    ]);
  });

  test("a CLI version that already has its release is not released again", () => {
    const withRelease = new Set(["batzar-v0.3.0"]);
    const events = [tagged("@batzar/cli", "0.3.0"), tagged("@batzar/api", "0.2.0")];
    expect(toReleaseTags(events, (tag) => withRelease.has(tag))).toEqual([
      tagged("@batzar/api", "0.2.0"),
    ]);
  });

  test("prerelease versions keep their suffix", () => {
    expect(toReleaseTags([tagged("@batzar/cli", "1.0.0-beta.1")], () => false)[0]?.tag).toBe(
      "batzar-v1.0.0-beta.1",
    );
  });

  test("only git-tag events are read from the Changesets output", () => {
    const ndjson = [
      JSON.stringify(tagged("@batzar/api", "0.2.0")),
      "",
      JSON.stringify({ type: "something-else", packageName: "@batzar/web" }),
      "",
    ].join("\n");
    expect(parseEvents(ndjson)).toEqual([tagged("@batzar/api", "0.2.0")]);
  });
});
