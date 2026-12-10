# Self-hosted Better Auth, one instance per Region

Owner sign-in, the claim page and Workspace membership run on Better Auth inside our own Worker, with one instance per Region, each bound to that Region's D1 database. Hosted identity vendors (WorkOS AuthKit, Clerk, Stytch) store accounts in the US only, which ADR-0001 rules out. (Amended by ADR-0021 and ADR-0022: Better Auth runs inside the API on the server, its accounts in PostgreSQL, and only the EU opens at first. Amended again by ADR-0029: one instance, at `/auth/*`, since a deployment stores one Region.)

Owners sign in with a passkey or an emailed code (ADR-0012). Workspaces use the organization plugin.

The auth.md endpoints of ADR-0005 are hand-written with `jose` against the same databases, because Better Auth's OAuth provider has no JWT-bearer grant.

## Consequences

- No enterprise SSO in v1. Better Auth's self-hosted SSO and SCIM plugins keep that path open inside the Region.
- Patching is ours: versions are pinned and its security advisories followed.
