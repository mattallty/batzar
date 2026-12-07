import { describe, expect, test } from "vite-plus/test";
import { pullRequestLine, pullRequestOf, releaseLine } from "../scripts/changelog.ts";
import { lintChangeset, maxLength } from "../scripts/lint-changesets.ts";

function minor(summary: string, packages = ["@batzar/api"]) {
  return { summary, releases: packages.map((name) => ({ name, type: "minor" as const })) };
}

describe("changeset lint", () => {
  test("accepts one sentence that starts with a verb", () => {
    expect(lintChangeset(minor("Add `GET /v1/whoami`, which tells the caller who it is."))).toEqual(
      [],
    );
  });

  test("accepts an empty changeset", () => {
    expect(lintChangeset({ summary: "", releases: [] })).toEqual([]);
  });

  test("refuses a changeset that releases several packages", () => {
    expect(lintChangeset(minor("Add passkeys.", ["@batzar/api", "@batzar/web"]))).toEqual([
      expect.stringContaining("one package per changeset"),
    ]);
  });

  test("refuses a summary that does not start with a known verb", () => {
    expect(lintChangeset(minor("Owners sign in with a passkey."))).toEqual([
      expect.stringContaining('not "Owners"'),
    ]);
    expect(lintChangeset(minor("`batzar whoami` prints who the CLI is."))).toEqual([
      expect.stringContaining("Start with a verb"),
    ]);
  });

  test("refuses a summary longer than the limit, backticks not counted", () => {
    const fits = `Add \`${"x".repeat(maxLength - 5)}\`.`;
    expect(lintChangeset(minor(fits))).toEqual([]);
    expect(lintChangeset(minor(`Add ${"x".repeat(maxLength)}.`))).toEqual([
      expect.stringContaining("Shorten"),
    ]);
  });

  test("refuses several sentences, but not a period inside code", () => {
    expect(lintChangeset(minor("Add passkeys. Owners love them."))).toEqual([
      expect.stringContaining("single sentence"),
    ]);
    expect(lintChangeset(minor("Add `auth.md v0.6. ok` support."))).toEqual([]);
  });

  test("refuses a summary without a final period", () => {
    expect(lintChangeset(minor("Add passkeys"))).toEqual([expect.stringContaining("period")]);
  });

  test("refuses a summary on several lines", () => {
    expect(lintChangeset(minor("Add passkeys\nfor Owners."))).toEqual([
      expect.stringContaining("one line"),
    ]);
  });

  test("refuses the author's words", () => {
    expect(lintChangeset(minor("Fix the routes we had."))).toEqual([
      expect.stringContaining('without "we"'),
    ]);
  });

  test("accepts a first line that names the pull request", () => {
    expect(
      lintChangeset(minor("pr: #50\nAdd `GET /v1/whoami`, which tells the caller who it is.")),
    ).toEqual([]);
  });

  test("lets only a major release add a migration paragraph", () => {
    const summary =
      "Rename `batzar auth` to `batzar agent`.\n\nScripts that call `batzar auth` break.";
    expect(lintChangeset(minor(summary))).toEqual([expect.stringContaining("major")]);
    expect(lintChangeset({ summary, releases: [{ name: "@batzar/cli", type: "major" }] })).toEqual(
      [],
    );
  });
});

describe("changelog lines", () => {
  test("read the pull request from a squash commit's title", () => {
    expect(pullRequestOf("feat(api): register Agents (#50)\n")).toBe(50);
    expect(pullRequestOf("feat(api): register Agents")).toBeUndefined();
  });

  test("read the pull request a changeset names on its first line", () => {
    expect(pullRequestLine("pr: #53\nAdd passkeys.\n")).toEqual({
      summary: "Add passkeys.\n",
      pullRequest: 53,
    });
    expect(pullRequestLine("PR: 53\nAdd passkeys.").pullRequest).toBe(53);
    expect(pullRequestLine("Add passkeys.")).toEqual({ summary: "Add passkeys." });
  });

  test("follow the sentence with a link to its pull request", () => {
    expect(releaseLine("Add `GET /v1/whoami`.\n", "owner/repo", 50)).toBe(
      "- Add `GET /v1/whoami`. ([#50](https://github.com/owner/repo/pull/50))",
    );
    expect(releaseLine("Add `GET /v1/whoami`.", "owner/repo", undefined)).toBe(
      "- Add `GET /v1/whoami`.",
    );
  });

  test("indent a migration paragraph under its item", () => {
    expect(releaseLine("Rename `a` to `b`.\n\nScripts break.", "owner/repo", 7)).toBe(
      "- Rename `a` to `b`. ([#7](https://github.com/owner/repo/pull/7))\n\n  Scripts break.",
    );
  });
});
