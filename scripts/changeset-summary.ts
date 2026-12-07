// The form of a changeset's summary, shared by the changelog (`scripts/changelog.ts`) and the
// lint (`scripts/lint-changesets.ts`).
//
// A summary is one sentence. A changeset that a later pull request wrote on behalf of an earlier
// one, when it split or moved that changeset, names the earlier pull request on a first line of
// its own, `pr: #50`, since the changelog would otherwise link to the commit that added the file.

/** Any line that starts like a pull request line, written well or not. */
export const pullRequestLike = /^\s*pr\b/im;

/** The summary's sentence, and the pull request named on its first line, if it names one. */
export function splitPullRequestLine(summary: string): { sentence: string; pullRequest?: number } {
  const text = summary.trimStart();
  const match = /^pr: #([1-9]\d*)[ \t]*(?:\r?\n|$)/.exec(text);
  return match === null
    ? { sentence: text }
    : { sentence: text.slice(match[0].length), pullRequest: Number(match[1]) };
}
