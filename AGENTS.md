## Conventions

- **English** for all code, comments, commit messages, documentation, issues and pull requests.
- **Conventional Commits** for every commit message and every pull request title. Pull requests are squash-merged, so the title becomes the commit on `main`: write it as `type(scope): summary`, for example `feat(api): open a Session on first call`.
- **Changesets** for releases: a change to a released package ships with a changeset, written as `.changeset/README.md` says: one package, one sentence that starts with a verb, for the changelog's reader.
- **pnpm** for every package-manager command (`pnpm add`, `pnpm view`, `pnpm dlx`), in place of npm and npx.
- **Vite+** (`vp`) for formatting, linting, type-checking, tests and tasks, in place of calling ESLint, Prettier or Vitest directly.
- **TypeScript 7** in every package. When a tool asks for an older TypeScript, see `docs/adr/0010-vite-plus-toolchain-on-typescript-7.md`.
- **Latest versions**: when adding or updating a dependency or a GitHub Action, look up its current release (`pnpm view <pkg> version`, the action's latest release tag) and use that. Version numbers recalled from model memory are stale.

## Working on an issue

The work is cut into GitHub issues, grouped by milestone. `docs/roadmap.md` gives the order and the reason for it.

- **Pick an issue that is ready**: it carries `ready-for-agent` and every issue that blocks it is closed. `docs/agents/issue-tracker.md` shows how to query that.
- **Read before writing**: the issue, the parts of `docs/spec.md` and the ADRs it references, and `GLOSSARY.md`. Use the glossary's words in code, tests and messages.
- **One issue, one branch, one pull request** that closes it. The acceptance criteria are the definition of done: the pull request says how each one is met.
- **Green before review**: `vp run ready` (or `pnpm ready`) passes before the pull request opens. It runs `vp check`, the `tsc` cross-check of ADR-0010 and every package's tests. Run it where `BATZAR_TEST_DATABASE_URL` names a PostgreSQL (`apps/api/test/harness/README.md`): without it, the API's tests on the server are skipped with a warning.
- **Review every pull request you open**: once it is open, dispatch a subagent that runs the `mattpocock-skills:code-review` skill on the diff since the pull request's base branch. Hand it only the pull request number and its spec: the issue it closes or, when it closes none, the request that led to it, with the instruction to work without asking the user and to post its findings as a GitHub review, each one on its line of the diff, as `docs/agents/pull-request-review.md` shows. Where the skill is missing or cannot run, the subagent reviews the same diff itself, against every rule in this file and that spec. Fix the findings you agree with on the same branch, push once `vp run ready` is green again, then answer every thread, fixed or set aside with the reason, and resolve those fixed, as the same document shows.
- **Test through the HTTP API**, as the "Testing Decisions" of the specification describe.
- **Keep the documents true**: when the work changes a decision or a term, update the ADR or the glossary in the same pull request.
- **Nothing private in a commit**: no secret, account identifier or resource identifier. The history of this repository is public (ADR-0004).
- **Clean up after the work**: once the pull request merges or closes, remove what the task made for itself, after checking that each thing is yours, since another session may be using it.
  - Temporary files and scratchpads.
  - Containers and their volumes made for the task: test databases, test stacks, one-off containers. The shared `batzar-postgres` of `apps/api/README.md` stays.
  - Dev servers and background processes.
  - The task's worktree and its local branch, and any other worktree made for it, for a review or a test. From the main checkout, `git worktree remove` each one, delete a folder that remains, then `git worktree prune`. A worktree that the session's harness made goes away with its session, by archiving it.

  Until the merge, keep the test database and the worktree: review fixes run `vp run ready` again. A session that stops before the merge leaves them to the next one and says so in its handoff.

## Coordinating on Batzar

**Paused until the switch to the server (#175).** Production runs the stack that the Fixed-cost server milestone replaces, and its data is erased at the switch (ADR-0021). Coordinating through it during the move also caused errors: a Lease that lapsed while its Session worked (#182), and a Task left in review after its pull request merged. So until #175, sessions do not coordinate through the `batzar` Project on production: no Session, Lease, Task or Message there, and none of the steps below. The issue carries the coordination instead. A session claims an issue before its branch, by assigning it (`gh issue edit <n> --add-assignee @me`) and commenting the name of its worktree, and takes no issue already assigned. What the next session needs goes on the issue as a comment. A dogfood run that an issue asks for on staging, as #147 does, is not affected. #175 creates the `batzar` Project again on the server and removes this paragraph.

The work on this repository is coordinated in a Batzar Project named `batzar`, on production (issue #36). Each issue that is ready has a Task there, whose body links to the issue. The issue stays the specification. The Task holds the coordination: who works on it, what they found, and where they stopped.

Follow the loop of the `batzar` skill file (`apps/cli/skills/batzar/SKILL.md`), with these additions:

- **Before the first Session**, install the CLI as `docs/releases.md` shows. Find the Project's id with `batzar project list`; never write it into a file of this repository.
- **One Session per worktree**: name it after the worktree, as the skill file says, with `export BATZAR_SESSION="$(basename "$PWD")"`. A branch name holds a `/`, which a Session name may not.
- **Take the next Task before the branch**, with `batzar task take`, which picks the first ready Task in the Project's order; name a Task only to take back one you parked. Then work on the issue it links to as "Working on an issue" says.
- **Write as you go.** A `decision` or a `finding` that the next Session needs goes on the Task as a Message, not only in the pull request. Progress goes as a `progress` Message with a Link to the pull request or the CI run.
- **Park rather than give back.** A Task that waits for a person or a date is released with a gate, as the skill file shows: a `question` addressed to your Owner, or `--not-before`.
- **Close twice, around the review.** The `batzar` Project reviews every result, through an Agent of its own:
  1. Open the pull request and have it reviewed by a subagent, as "Working on an issue" says. Once its findings are settled, `vp run ready` passes and CI is green, close the Task with a result that links the pull request (`--link "pull_request=https://…"`). The Task moves to `in_review` and keeps its Lease.
  2. Wait for the verdict with `batzar wait`, renewing the Lease between two waits, as the skill file shows. Fix what a request for changes asks on the same branch, answer the threads as `docs/agents/pull-request-review.md` shows, and close again with a new result.
  3. Once the Task is approved and returned to you, merge the pull request, then close the Task again with the merge commit (`--link "commit=https://…"`) and what changed since the approval. That makes it `done`. If the merge changed the work materially, add `--review-again true`.

  A Session that stops before then releases the Lease with a handoff that names the branch, the pull request if any, and the next step.

- **The reviewer's part.** The review policy of the `batzar` Project names a reviewer Agent, set when #175 creates the Project again (`designated`, returning an approved Task to its holder), so that the Agent that does the work never reviews it. That Agent waits for `review_requested` items with `batzar wait`, reviews the pull request as "Review every pull request you open" describes, posting its findings on GitHub, and writes its comments for the holder in the Task with `--to holder`. Then it gives one verdict per result with `batzar task review`: `approve` once no finding stands, `request_changes` otherwise.
- **Every friction becomes an issue**: a confusing error, a missing command, a Lease that lapsed for no reason, a handoff that did not say enough. Open it with `needs-triage` and write a `finding` on the Task that links to it.

## Agent skills

### Issue tracker

Issues are tracked in this repository's GitHub Issues, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
