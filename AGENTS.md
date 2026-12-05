## Conventions

- **English** for all code, comments, commit messages, documentation, issues and pull requests.
- **Conventional Commits** for every commit message.
- **Changesets** for releases: a change to a released package ships with a changeset.
- **pnpm** for every package-manager command (`pnpm add`, `pnpm view`, `pnpm dlx`), in place of npm and npx.
- **Vite+** (`vp`) for formatting, linting, type-checking, tests and tasks, in place of calling ESLint, Prettier or Vitest directly.
- **TypeScript 7** in every package. When a tool asks for an older TypeScript, see `docs/adr/0010-vite-plus-toolchain-on-typescript-7.md`.
- **Latest versions**: when adding or updating a dependency or a GitHub Action, look up its current release (`pnpm view <pkg> version`, `cargo search <crate>`, the action's latest release tag) and use that. Version numbers recalled from model memory are stale.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues (mattallty/syncagents) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
