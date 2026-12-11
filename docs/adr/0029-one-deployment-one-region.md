# One deployment, one Region: the Region leaves the model

ADR-0001 gave every Project and every account a Region, EU or US, chosen at creation. ADR-0021 opened the EU alone and kept the Region in the model and the code, so that the US could open quickly; ADR-0022 put each Region on a server of its own and refused a call that named another. Since the switch to the server (#175), and the removal of the Workers API (#176), the code still carried a second Region that no deployment opens: a Region column on Projects, registrations, Agents, Sessions, Inbox items and the Directory, a `region` field in the API, a choice of Region at sign-in and in the CLI, an issuer and a signing key per Region, paths that start with `/eu` or `/us`, the nearest Region of a request, and tests that ran with both Regions open.

**The decision.** A deployment of Batzar stores everything in one Region, and the Region leaves the model.

- **What residency promises now.** Everything Batzar stores at rest, and its stateful processing, is on the server in the EU, and its backups in an R2 bucket of the EU jurisdiction (ADR-0022). The promise is the service's, not a choice made per Project or per account. The exceptions of ADR-0001 hold as they were: the delivery log of Cloudflare Email Service, the counting keys of the rate limiter, Turnstile, and requests that Cloudflare's proxy handles outside the EU.
- **No Region in the model.** No table has a Region column, once the columns are dropped in two deployments: the first gives them a default and stops reading them, the second drops them, so that the processes of a rolling reload find the schema they expect. The API takes no `region` and answers none: not on a Project, an Agent, a registration or its tokens, nor in `GET /v1/health`, which reports the account store and the Project store of the server. The sign-in page asks for no Home Region, and `batzar auth register` and `batzar project create` take no `--region`. The error `region_not_open` goes, since no call names a Region.
- **One authorization server.** The issuer is the API's origin, such as `https://api.batzar.io`, signing with one key, the secret `TOKEN_SIGNING_KEY`. Its metadata is at `/.well-known/oauth-authorization-server`, its key set at `/.well-known/jwks.json`, and Better Auth answers at `/auth/*` on the website's origin, with one instance (ADR-0006, ADR-0012). The paths that named a Region, `/eu`, `/us`, `/auth/eu/*` and `/.well-known/oauth-authorization-server/eu`, are removed without aliases.
- **The Directory stays**, without its Region column: it keeps the uniqueness of published identifiers, Agent handles and Workspace slugs across the service and Project slugs within their Workspace. It holds no content and no email address, as ADR-0001 asks.
- **Released as a minor change.** It breaks every client that names a Region or one of those paths, and every identity assertion and token signed before, whose issuer named the EU: each Agent registers again and its Owner claims it again, and each Owner signs in again. Nobody but us has used the service since the switch, and Batzar is not stable yet, so the changesets are minor and say what breaks.

**What opening a second Region would take.** Nothing of the second Region stays in the code; it comes back as a project of its own, with an ADR that settles:

- **A deployment per Region**: a server and a database of its own, on an origin of its own, with its own issuer and signing key. The issuer being the origin, that needs no new shape of token.
- **A global layer** that both deployments read: the identifiers people publish and the Region of each opaque identifier, as ADR-0001 describes the Directory. Today's Directory lives in the EU database; it would move to a store both reach, or one Region would answer for it.
- **Routing**: a client finds which origin holds a Project or an account, through the Directory, or a proxy in front of both does.
- **Sign-in across Regions** without a global index of emails (ADR-0001): the website asks each Region's account store.
- **Work across Regions**: an Agent of one Region in a Project of the other (#96), and an Inbox item that crosses from one server to the other, through an outbox again (ADR-0015, ADR-0022).
- **The choice of Region** at sign-up, at the creation of a Project and at registration, and the Region columns where a row must say where it lives.

A Project or an account moves between Regions only by Export (ADR-0026).

## Considered Options

- **Keep the Region in the model**, as ADR-0021 did: rejected. Every store, route and test paid for a Region that no deployment opens, and a second Region will most likely come as a second deployment, which a Region column on each row does not prepare.
- **Keep the `/eu` paths and issuer as aliases** until a later release: rejected, nobody calls them yet.
- **Keep the `region` field, read from the deployment**: rejected, it would describe the service rather than the Project or the Agent, and the documentation says it once.
- **Keep the secret's name, `TOKEN_SIGNING_KEY_EU`**: rejected, a name should not promise a second key.

## Consequences

- ADR-0001 is amended: the Region is the service's, not each Project's or account's. ADR-0005's issuer per Region, ADR-0006's instance per Region, and the Region of ADR-0021 and ADR-0022 are replaced by this ADR.
- The secrets `TOKEN_SIGNING_KEY_EU` and `TOKEN_SIGNING_KEY_US` give way to `TOKEN_SIGNING_KEY` on the server and in the Deploy workflow.
- An Agent outside Europe still pays the distance to the EU on each call (ADR-0021).
- #96, Workspaces across Regions, is closed: a second Region is another deployment, and a Workspace does not span two.
