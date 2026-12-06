## Conventions

- **English** for all code, comments, commit messages, documentation, issues and pull requests.
- **Conventional Commits** for every commit message and every pull request title. Pull requests are squash-merged, so the title becomes the commit on `main`: write it as `type(scope): summary`, for example `feat(api): open a Session on first call`.
- **Changesets** for releases: a change to a released package ships with a changeset, written as `.changeset/README.md` says: one package, one sentence that starts with a verb, for the changelog's reader.
- **pnpm** for every package-manager command (`pnpm add`, `pnpm view`, `pnpm dlx`), in place of npm and npx.
- **Vite+** (`vp`) for formatting, linting, type-checking, tests and tasks, in place of calling ESLint, Prettier or Vitest directly.
- **TypeScript 7** in every package. When a tool asks for an older TypeScript, see `docs/adr/0010-vite-plus-toolchain-on-typescript-7.md`.
- **Latest versions**: when adding or updating a dependency or a GitHub Action, look up its current release (`pnpm view <pkg> version`, `cargo search <crate>`, the action's latest release tag) and use that. Version numbers recalled from model memory are stale.

## Working on an issue

The work is cut into GitHub issues, grouped by milestone. `docs/roadmap.md` gives the order and the reason for it.

- **Pick an issue that is ready**: it carries `ready-for-agent` and every issue that blocks it is closed. `docs/agents/issue-tracker.md` shows how to query that.
- **Read before writing**: the issue, the parts of `docs/spec.md` and the ADRs it references, and `GLOSSARY.md`. Use the glossary's words in code, tests and messages.
- **One issue, one branch, one pull request** that closes it. The acceptance criteria are the definition of done: the pull request says how each one is met.
- **Green before review**: `vp run ready` (or `pnpm ready`) passes before the pull request opens. It runs `vp check`, the `tsc` cross-check of ADR-0010 and every package's tests.
- **Review every pull request you open**: once it is open, dispatch a subagent that runs the `mattpocock-skills:code-review` skill on the diff since the pull request's base branch. Hand it only the pull request number and its spec: the issue it closes or, when it closes none, the request that led to it, with the instruction to work without asking the user. Where the skill is missing or cannot run, the subagent reviews the same diff itself, against every rule in this file and that spec. The subagent posts its findings as a GitHub review, each one on its line of the diff. Fix the findings you agree with on the same branch, push once `vp run ready` is green again, then answer every thread, fixed or set aside with the reason, and resolve those fixed. `docs/agents/pull-request-review.md` shows how to post, answer and resolve.
- **Test through the HTTP API**, inside the Workers runtime, as the "Testing Decisions" of the specification describe.
- **Keep the documents true**: when the work changes a decision or a term, update the ADR or the glossary in the same pull request.
- **Nothing private in a commit**: no secret, account identifier or resource identifier. The history of this repository becomes public (ADR-0004).

## Agent skills

### Issue tracker

Issues are tracked in this repository's GitHub Issues, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
