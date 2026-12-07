// The changelog generator of Changesets (`changelog` in `.changeset/config.json`): it writes each
// changeset as a line of the package's CHANGELOG.md, which is also the notes of its GitHub Release.
//
// A line is the changeset's sentence, then a link to the pull request that brought it. Pull
// requests are squash-merged with their number at the end of the title, as in `feat(api): … (#52)`,
// so the number is read from the commit that added the changeset, with no call to GitHub, unless
// the changeset names its pull request on a first line, `pr: #50` (`scripts/changeset-summary.ts`).
import { execFileSync } from "node:child_process";
import type { ChangelogFunctions } from "@changesets/types";
import { z } from "zod";
import { splitPullRequestLine } from "./changeset-summary.ts";

const Options = z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/) });

/** The number of the pull request that a squash commit's title ends with, if any. */
export function pullRequestOf(subject: string): number | undefined {
  const number = /\(#(\d+)\)$/.exec(subject.trim())?.[1];
  return number === undefined ? undefined : Number(number);
}

/** Writes a changeset's summary as a list item, followed by a link to its pull request. */
export function releaseLine(summary: string, repo: string, pullRequest: number | undefined) {
  const [line = "", ...rest] = summary.trim().split("\n");
  const link =
    pullRequest === undefined
      ? ""
      : ` ([#${pullRequest}](https://github.com/${repo}/pull/${pullRequest}))`;
  const body = rest.map((text) => (text.trim() === "" ? "" : `  ${text.trimEnd()}`));
  return [`- ${line.trimEnd()}${link}`, ...body].join("\n");
}

function subjectOf(commit: string): string {
  return execFileSync("git", ["log", "-1", "--format=%s", commit], { encoding: "utf8" });
}

const changelog: ChangelogFunctions = {
  getReleaseLine: async (changeset, _type, options) => {
    const { repo } = Options.parse(options);
    const { sentence, pullRequest: named } = splitPullRequestLine(changeset.summary);
    const pullRequest =
      named ?? (changeset.commit ? pullRequestOf(subjectOf(changeset.commit)) : undefined);
    return releaseLine(sentence, repo, pullRequest);
  },
  getDependencyReleaseLine: async (_changesets, dependencies) =>
    dependencies
      .map((dependency) => `- Update \`${dependency.name}\` to ${dependency.newVersion}.`)
      .join("\n"),
};

export default changelog;
