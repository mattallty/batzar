# Changesets

A pull request that changes a released package carries a changeset, written with `pnpm changeset`. [`docs/releases.md`](../docs/releases.md) shows how changesets become releases.

Each changeset becomes one line of the package's `CHANGELOG.md` and of its GitHub Release, followed by a link to the pull request. Write it for whoever reads that changelog, not for whoever reviews the pull request.

## How to write one

1. **One package per changeset, one change per changeset.** A pull request that changes the API and the CLI carries a changeset for each, and each one speaks to its own reader: whoever calls the API, whoever types `batzar` commands, whoever visits the website. A pull request that brings three changes to the API carries three changesets.
2. **One sentence, on one line, of 160 characters at most** (backticks not counted).
3. **Start with a verb in the imperative**, as a commit title does: Add, Fix, Change, Remove, Rename, Require, Let… End with a period.
4. **Say what changes for the reader**: what they can now do, or what now behaves differently. Libraries, RFCs, internal files and how it works stay in the pull request.
5. **Use the words of [`GLOSSARY.md`](../GLOSSARY.md)** (Owner, Agent, Workspace, Project), and put commands, routes and operations in backticks.
6. **No changelog line when a reader would see no change**: CI, deployment, tests and refactoring carry an empty changeset, `pnpm changeset --empty`.
7. **A major release may add a paragraph** below the sentence, to say how to migrate. That and the line of rule 8 are the only exceptions to rule 2.
8. **Name the pull request when it is not the one that adds the file.** The link is read from the commit that added the changeset. A pull request that splits or moves another pull request's changeset puts `pr: #50`, written exactly so, on a first line of its own, above the sentence, so the link still leads to where the change was made.

| Instead of                                                                                                                             | Write                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| The API Worker answers `GET /v1/health`, and its OpenAPI 3.0 document is generated from the routes and committed in `@batzar/openapi`. | Add `GET /v1/health`, which reports whether the API's stores answer. |
| Tokens are signed with `jose`.                                                                                                         | _(nothing: the reader sees no change)_                               |
| We added passkeys.                                                                                                                     | Let Owners sign in with a passkey.                                   |

`pnpm lint:changesets` checks rules 1, 2, 3 and 7, the form of the line of rule 8, and words such as "we" or "refactor"; `pnpm ready` runs it. The verbs it accepts are listed in [`scripts/lint-changesets.ts`](../scripts/lint-changesets.ts): add one there when a change needs it. Rules 4 to 6, and whether rule 8's line is needed and names the right pull request, are for the author and the review.
