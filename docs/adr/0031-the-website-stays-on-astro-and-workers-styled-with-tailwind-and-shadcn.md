# The website stays on Astro and Workers, styled with Tailwind CSS and shadcn/ui

The website does not explain what Batzar is. Its home page is a single paragraph, and no page has a stylesheet: every page renders in the browser's default font. Sign-in gives its methods no hierarchy, and a signed-in Owner is not told what to do next. The Website milestone (`docs/roadmap.md`) gives the site a public face, a design system shared by every page, and a guided start. Before building any of it, the owner asked to challenge the stack the site is built on.

**The decision.** The site keeps its framework and its host, and gains a design system.

- **Astro 7, rendered on the server.** Most of the site is content: the home page, a page per use case, the guides for agents, and later the Public Project pages of M3. Astro sends no JavaScript for such pages, and its integration in this repository already writes the Markdown twin of every public page and `/llms.txt` (ADR-0016). The Owner pages stay Astro pages, whose interactive parts are React 19 islands, as today.
- **Cloudflare Workers.** The site still costs next to nothing there and needs nothing from the server, as ADR-0022 decided. Public pages and Owner pages stay on one origin, `batzar.io`, so the session cookie and the relay of `/auth/*` do not change.
- **Tailwind CSS 4 and shadcn/ui, on Base UI.** Tailwind holds the theme's tokens (colours, type, spacing, radii) as CSS variables, and every page uses the same ones. shadcn/ui brings accessible components (buttons, forms, dialogs, menus, tables) that are copied into the repository, where they can be changed. They are built on Base UI rather than Radix, where shadcn/ui is heading. The components are React and serve the islands; plain Astro pages use the same tokens through Tailwind's classes.
- **Two themes.** The public pages are dark. The Owner pages follow the system's light or dark preference, which an Owner can override with a theme menu (light, dark, or back to the system), kept in their browser. Both themes come from the same tokens.

## Considered Options

- **Next.js**: rejected. All of it would be React, which suits the Owner pages, but every content page would ship a runtime it does not need. The Markdown twins would have to be rebuilt for another framework, and Next.js reaches Workers only through an adapter (OpenNext) that trails its releases.
- **TanStack Start or React Router 7**: rejected. Both are made for applications. They suit the Owner pages and add nothing for content, SEO or the Markdown twins.
- **SvelteKit**: rejected. It is light, but the existing islands would have to be rewritten, and React's components given up.
- **Plain CSS with custom properties, no library**: rejected. It needs no dependency, but every form, dialog and menu would have to be written, and made accessible, by hand. Tailwind's tokens are the same custom properties.
- **Tailwind without a component library**: rejected for the same reason. shadcn/ui's components become code of this repository, so they lock nothing in.
- **Static public pages and a separate application**: rejected. It would take two deployments and two origins for a site that one Worker serves.

## Consequences

- Every page gets one layout, one navigation, and the components of `apps/web/src/components/ui`. A page that styles itself apart from the tokens is a defect.
- shadcn/ui's command line writes components into the repository, so updating them is a reviewed change, not a version bump.
- The look came from a throwaway prototype of three dark directions. The owner chose direction A, "Lease" (Geist, slate-blue, amber for Leases), kept at the tag `proto/website-a`; its tokens are the site's.
