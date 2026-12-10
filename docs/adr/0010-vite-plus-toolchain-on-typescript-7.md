# Vite+ toolchain on TypeScript 7 throughout

The monorepo is a pnpm workspace driven by Vite+ (`vp`): one root configuration for formatting, linting, type-checking, tests and cached tasks. Every package uses TypeScript 7. Releases go through Changesets, and Renovate keeps dependencies and GitHub Actions on their latest versions.

Staying on TypeScript 7 everywhere is deliberate, because one part of the stack lags: `astro check` accepts TypeScript 5 or 6 only. We do not pin the website to TypeScript 6. `.astro` files are type-checked through Astro's TypeScript 7 route (`@astrojs/ts-content-mapper`) while it is experimental, and logic lives in `.ts` and `.tsx` modules so that little depends on that route.

## Consequences

- Astro keeps its own CLI; `vp run` starts it. `vp dev` and `vp build` are not used for the website.
- Content mappers arrived in TypeScript 7.1. Until it is stable, the website takes TypeScript from a named pnpm catalog, `website`, pinned to the 7.1 release candidate; every other package stays on the default catalog. The `.astro` files are checked through `tsconfig.astro.json`, apart from `tsconfig.json`, because the Vite+ type-checker rejects a configuration that declares content mappers.
- Vite+ type-checks with its bundled Rust port of the compiler, which is in beta. CI also runs `tsc --noEmit` as a cross-check.
- Workers tests use `@cloudflare/vitest-plugin`; the older `@cloudflare/vitest-pool-workers` does not support the Vitest that Vite+ bundles. (Amended by #176: the API runs on Node.js, and its tests with it; no package uses the plugin any more.) The website is the exception: its tests build the site with Astro and serve the build in workerd through Wrangler's `unstable_startWorker`, because the Worker only exists once Astro has built it.
- Vite+ ships a minor release about every week, some of them breaking. Following the latest version is a standing cost, paid through grouped Renovate updates.
- The CLI is a TypeScript package like the others (ADR-0024), versioned by Changesets through its private `package.json`. Its releases are tagged `batzar-v<version>` rather than `@batzar/cli@<version>`, the form that earlier releases took and that the install scripts look for.
