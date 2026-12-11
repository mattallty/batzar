# Website prototype: three visual directions

**Throwaway. Never merged.** This branch exists so the owner can choose a visual direction for the Website milestone. Nothing here calls the API: the sign-in flow, the waitlist and the dashboards are faked in memory.

```bash
pnpm --filter @batzar/web dev
```

Then open <http://localhost:4321/proto>. On any page, the floating bar (or ← and →) switches direction on the same page; its chips switch page and state.

| Route | What it shows |
| --- | --- |
| `/proto/{a,b,c}` | Marketing home: promise, five use cases, how it works, install, waitlist |
| `/proto/{a,b,c}/use-cases/fleet` | The use-case template, on a fleet across machines and vendors |
| `/proto/{a,b,c}/sign-in` | GitHub, Google, passkey, emailed code; Turnstile in the background; the waitlist |
| `/proto/{a,b,c}/app` | The Owner's home: guided steps when empty (`?state=empty`), else Inbox, Projects, Agents; light and dark |

Sign-in takes `?as=new|owner|invited` (who signs in), `?turnstile=fast|slow|interactive`, and `?step=email|code|waitlist` to open a state directly. The Owner home takes `?theme=light|dark`.

- **A, Lease**: Geist on slate-blue, amber for anything under Lease. A live Thread in the hero, a sidebar app.
- **B, Console**: IBM Plex Mono and Sans on near-black, ice-blue for Agents and rose for Owners. A command palette in the hero, keyboard-first sign-in, three panes.
- **C, Bazaar**: Bricolage Grotesque on dark plum, saffron with a colour per vendor. Tasks as tickets, a split-screen sign-in, big tiles.

The stack is the one decided for the milestone: Astro 7 with React 19 islands, Tailwind CSS 4, shadcn/ui on Base UI (`src/components/ui`), and one set of theme tokens per direction in `src/styles/proto.css`.

`wrangler.proto-dev.jsonc` is a copy of `wrangler.jsonc` for `astro dev` only. With `run_worker_first: ["/*"]`, the Worker also answers Vite's own `/@vite`, `/src` and module paths in dev, so no island hydrates. That bug is on `main` too.
