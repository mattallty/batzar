// Checks that every pending changeset follows `.changeset/README.md`, since each one becomes a line
// of a package's CHANGELOG.md and of its GitHub Release. Run by `pnpm ready`.
//
// It checks the form only. Whether the line speaks to the package's reader, in the words of
// GLOSSARY.md, is for the author and the review.
import { readChangesets } from "@changesets/read";
import type { NewChangeset } from "@changesets/types";
import { pullRequestLike, splitPullRequestLine } from "./changeset-summary.ts";

/** The longest summary line, not counting the backticks of code spans. */
export const maxLength = 160;

/**
 * The verbs a summary may start with, in the imperative. Add one when a change needs it, as long
 * as it is a verb in the imperative mood.
 */
export const verbs = new Set([
  "Accept",
  "Add",
  "Allow",
  "Cap",
  "Change",
  "Check",
  "Deprecate",
  "Describe",
  "Drop",
  "Expose",
  "Fix",
  "Improve",
  "Keep",
  "Let",
  "Limit",
  "List",
  "Make",
  "Move",
  "Print",
  "Protect",
  "Refuse",
  "Register",
  "Reject",
  "Remove",
  "Rename",
  "Renew",
  "Replace",
  "Report",
  "Require",
  "Restore",
  "Return",
  "Send",
  "Serve",
  "Show",
  "Sign",
  "Speed",
  "Stop",
  "Support",
  "Tell",
  "Update",
  "Validate",
  "Warn",
]);

/** Words of the author's side of a change, which a changelog reader has no use for. */
const developerWords = /\b(we|our|PR|pull request|refactor(?:s|ed|ing)?|this change)\b/i;

/** Replaces each code span with a placeholder, so that its content is never mistaken for prose. */
function withoutCode(text: string): string {
  return text.replaceAll(/`[^`]*`/g, "CODE");
}

/** The problems of one changeset, each as a sentence; none when it follows the guide. */
export function lintChangeset({ summary, releases }: Pick<NewChangeset, "summary" | "releases">) {
  const problems: Array<string> = [];
  const text = splitPullRequestLine(summary).sentence.trim();
  if (releases.length === 0) {
    if (summary.trim() !== "") {
      problems.push("An empty changeset releases nothing, so it has no summary.");
    }
    return problems;
  }
  if (releases.length > 1) {
    problems.push(
      `Release one package per changeset, not ${releases.length}: write a line for each package's reader.`,
    );
  }
  if (pullRequestLike.test(text)) {
    problems.push(
      "Name the pull request as `pr: #50`, alone on the first line, above the sentence.",
    );
  }
  if (text === "") {
    return [...problems, "Write a summary: one sentence that starts with a verb."];
  }

  const [line = "", ...rest] = text.split(/\n\s*\n/);
  if (line.includes("\n")) {
    problems.push("Keep the summary on one line.");
  }
  if (rest.length > 0 && !releases.some((release) => release.type === "major")) {
    problems.push("Only a major release may add a paragraph, to say how to migrate.");
  }

  const length = line.replaceAll("`", "").length;
  if (length > maxLength) {
    problems.push(`Shorten the summary to ${maxLength} characters at most (it has ${length}).`);
  }

  const prose = withoutCode(line);
  const first = /^[A-Za-z]+/.exec(prose)?.[0] ?? "";
  if (!verbs.has(first)) {
    problems.push(
      `Start with a verb in the imperative, such as Add or Fix${first === "" ? "" : `, not "${first}"`}. A verb missing from scripts/lint-changesets.ts can be added there.`,
    );
  }
  if (!prose.endsWith(".")) {
    problems.push("End the summary with a period.");
  }
  if (/[.!?]\s+\S/.test(prose)) {
    problems.push("Write a single sentence.");
  }
  const word = developerWords.exec(prose)?.[0];
  if (word !== undefined) {
    problems.push(`Write for the package's reader, without "${word}".`);
  }
  return problems;
}

async function main(): Promise<void> {
  const changesets = await readChangesets(process.cwd());
  let failed = false;
  for (const changeset of changesets) {
    for (const problem of lintChangeset(changeset)) {
      console.error(`.changeset/${changeset.id}.md: ${problem}`);
      failed = true;
    }
  }
  if (failed) {
    console.error("\nSee .changeset/README.md for how a changeset is written.");
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
