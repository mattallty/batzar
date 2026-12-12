# Deployment

Batzar has one environment, production. The website runs on Cloudflare Workers; the API runs on a fixed-cost server in the EU, with PostgreSQL (ADR-0021, ADR-0022), since the switch ([#175](https://github.com/WeAreNendo/batzar/issues/175)): see [The API on the server](#the-api-on-the-server). Only the **Deploy** workflow ([`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml)) deploys them.

| App     | Address                                | Deployed when                           |
| ------- | -------------------------------------- | --------------------------------------- |
| API     | `https://api.batzar.io`, on the server | A release of `@batzar/api` is published |
| Website | `https://batzar.io`, on Workers        | A release of `@batzar/web` is published |

A prerelease deploys nothing, and neither does a merge to `main`. A release is published by the Changesets workflow of [`docs/releases.md`](releases.md), with a tag such as `@batzar/api@1.2.0`; the deployment runs the code of that tag.

There is no staging environment: the Workers' staging went with the Workers' API ([#176](https://github.com/WeAreNendo/batzar/issues/176)). A staging environment comes back when changes need to be tried apart from paying customers (ADR-0022).

The website's Worker is the `production` section of `apps/web/wrangler.jsonc`; the API on the server takes its settings from the Deploy workflow. The top level of that file is the local Worker of `astro dev` and the tests, and is never deployed. Wrangler picks the environment from the `CLOUDFLARE_ENV` variable, and the website's `deploy` script refuses to run without it, so that nothing reaches the top level by mistake.

## What a deployment does

**API**: see [The API on the server](#the-api-on-the-server).

**Website**, in `apps/web`:

1. `astro build` with `CLOUDFLARE_ENV` set builds the site for production, and writes its indexing policy into the static files (see [`apps/web`](../apps/web/README.md#indexing)).
2. `wrangler deploy` uploads the Worker and the static files, with the Worker secret `SITE_SECRET`. It refuses a build made for another environment.
3. The smoke check ([`scripts/smoke-check.ts`](../scripts/smoke-check.ts)) requests `/` and fails unless it answers 200 with the indexing policy the build was made with, then `/auth/passkey/options`, which the website forwards to the API at its address. It retries for at most ten minutes.

The website depends on the API: it forwards `/auth/*` to the API at the address that `API_ORIGIN` of `apps/web/wrangler.jsonc` gives (`https://api.batzar.io`), so that Owner sign-in answers on the website's origin (ADR-0012). Release the API with or before a website that needs something new from it: Changesets releases both together when one change touches both.

One deployment of an app runs at a time. A running deployment is never cancelled; of the ones waiting behind it, only the newest runs.

## The API on the server

The job **API on the server** of the Deploy workflow deploys production's API, on Node.js, to the server of ADR-0022, when a release of `@batzar/api` is published; a prerelease deploys nothing. Until the switch (#175) a merge to `main` deployed it instead. The server is provisioned from a private repository (ADR-0004), which also holds the script that receives a release on the server, the tunnel that carries `api.batzar.io`, and the API's alerts.

1. `pnpm --filter @batzar/api run build:server` builds the API for Node.js into `apps/api/dist/server`, every dependency bundled, so that the server installs nothing.
2. `pnpm --filter @batzar/api run bundle:server` packs that build, the SQL migrations of `apps/api/migrations/postgres`, the commit, and the settings into one gzipped tar ([`apps/api/scripts/server-bundle.ts`](../apps/api/scripts/server-bundle.ts)). It checks the settings as the server would, and stops on one that is missing or wrong, naming it without its value. The server names its database itself.
3. The job reaches the server over SSH through its Cloudflare Tunnel, behind Cloudflare Access, with a service token and an SSH key of its own. The key belongs to a `deploy` account whose only command is the server's deploy script, which reads the bundle on its standard input. That script:
   1. applies the pending migrations, as a role that may change the schema, which the API's own role may not (ADR-0022). A migration that fails stops the deploy there: no process restarts, and the running version keeps serving;
   2. points the service at the new release, writes the settings, and reloads the API: its primary hands over to the new release's primary, which reads the settings with its own schema and replaces the processes one at a time, each new one listening before an old one stops and finishes its requests ([`apps/api`](../apps/api/README.md#the-server)). The first deploy of a server starts the service instead;
   3. checks that every process was replaced and that `GET /v1/health` answers `ok` on the server. Otherwise it puts the previous release and settings back and reloads again, and the job fails;
   4. keeps the last five releases.
4. The smoke check ([`scripts/smoke-check.ts`](../scripts/smoke-check.ts)) then asks `https://api.batzar.io` through Cloudflare and the tunnel, as a caller does, for at most ten minutes: `GET /v1/health`, which answers 200 only when the account store and the store of the Projects answer; `/.well-known/jwks.json`, which publishes a key only when the signing key is set and loads; `/auth/passkey/options`, which hands out a passkey challenge only when Owner sign-in works; and `/auth/code/options`, which gives a Turnstile site key only when both Turnstile keys are set and are not the test keys, and `EMAIL_DAILY_CAP` is a positive whole number (see [Turnstile and the email budget](#turnstile-and-the-email-budget)).

The old processes keep serving while the new ones start, so a migration must leave the schema usable by the code before it and after it: add first, remove in a later deployment.

**Settings.** The workflow writes those that are not secret: `SITE_ORIGIN` and `API_ORIGIN`, production's; `EMAIL_DELIVERY=send`, so that email goes out through the REST API of Email Service; and `EMAIL_DAILY_CAP`, 800, which keeps a margin within the account's 1,000 a day (see [Turnstile and the email budget](#turnstile-and-the-email-budget)). Until the switch it wrote `EMAIL_DELIVERY=log` and Turnstile's test keys, since no website reached the server. The rest comes from the GitHub environment `server`:

| Name                          | Kind     | What it holds                                                                             |
| ----------------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `TOKEN_SIGNING_KEY`           | secret   | The private key that signs the tokens (ADR-0005)                                          |
| `AUTH_SECRET`                 | secret   | The secret that signs the cookies of Owner sign-in                                        |
| `EMAIL_ACCOUNT_ID`            | secret   | The Cloudflare account of the sending domain                                              |
| `EMAIL_API_TOKEN`             | secret   | An API token of that account with the permission Email Sending Write, and nothing else    |
| `TURNSTILE_SITE_KEY`          | secret   | The site key of the Turnstile widget `batzar-production`                                  |
| `TURNSTILE_SECRET_KEY`        | secret   | Its secret key                                                                            |
| `SITE_SECRET`                 | secret   | The website's secret, at least 32 characters, also in the environment `production`        |
| `DEPLOY_SSH_PRIVATE_KEY`      | secret   | The private key of the `deploy` account                                                   |
| `DEPLOY_ACCESS_CLIENT_ID`     | secret   | The Client ID of the deploy's Cloudflare Access service token                             |
| `DEPLOY_ACCESS_CLIENT_SECRET` | secret   | Its Client Secret                                                                         |
| `SERVER_SSH_HOSTNAME`         | variable | The hostname that reaches SSH through the tunnel                                          |
| `SERVER_SSH_KNOWN_HOSTS`      | variable | The server's SSH host key, as a line of `known_hosts` for that hostname, so SSH checks it |
| `OPERATOR_OWNER_IDS`          | variable | The Operators' Owner identifiers, separated by commas or spaces (ADR-0033); empty, none   |
| `OAUTH_GITHUB_CLIENT_ID`      | secret   | The client ID of the GitHub OAuth application of sign-in (ADR-0032); optional             |
| `OAUTH_GITHUB_CLIENT_SECRET`  | secret   | Its client secret                                                                         |
| `OAUTH_GOOGLE_CLIENT_ID`      | secret   | The client ID of the Google OAuth client of sign-in (ADR-0032); optional                  |
| `OAUTH_GOOGLE_CLIENT_SECRET`  | secret   | Its client secret                                                                         |

**Alerts.** Every minute the server checks that the API's service runs every process its settings ask for, and that `GET /v1/health` answers `ok` at `https://api.batzar.io`, through Cloudflare and the tunnel as a caller reaches it; each check alerts the owner when it fails, or when its reports stop.

**Rolling back.** Re-running the job **API on the server** of an earlier release's run deploys that release's code again, with the secrets of today; GitHub re-runs a run for 30 days. Its migrations stay applied, which the rule above allows. The server's deploy script also keeps the last five releases.

**One-time setup (owner).** In the private repository, its documentation names the server's hostname and makes the `deploy` account's key and Access token. Then, in **GitHub → Settings → Environments**, create the environment `server`, limit its deployments to the tags `@batzar/api@*`, and set its secrets and variables, each value going from a pipe to `gh`, never to the screen. The signing key and `AUTH_SECRET`:

```bash
node -e 'import("./apps/api/scripts/signing-key.ts").then((m) => process.stdout.write(m.newSigningKey()))' | gh secret set TOKEN_SIGNING_KEY --env server
node -e 'import("./apps/api/scripts/signing-key.ts").then((m) => process.stdout.write(m.newAuthSecret()))' | gh secret set AUTH_SECRET --env server
```

A new signing key invalidates every token and a new `AUTH_SECRET` signs every Owner out.

The others come from the Cloudflare account: `EMAIL_ACCOUNT_ID` is the account of the variable `CLOUDFLARE_ACCOUNT_ID`; `EMAIL_API_TOKEN` is a token made for it in **My Profile → API Tokens**; the Turnstile keys are those of the widget `batzar-production`, in **Turnstile**. `SITE_SECRET` is drawn once and set in both environments, `server` and `production`, from the same pipe, so that the server and the website hold the same value. A new `SITE_SECRET` takes effect when both the API and the website are deployed again.

GitHub and Google sign-in each need an OAuth application, made by a person (roadmap step H11): on GitHub, an OAuth App of the organisation `WeAreNendo` with the callback `https://batzar.io/auth/callback/github`; on Google, an OAuth client of type Web application with the redirect URI `https://batzar.io/auth/callback/google` and the scopes `openid`, `email` and `profile`. Its client ID and secret go to the secrets above, each from a pipe to `gh secret set … --env server`. A provider whose two secrets are not both set is not offered, and the deploy goes on without it. The names do not start with `GITHUB_`, which GitHub keeps for itself.

## Storage

The API keeps its data in PostgreSQL on the server (ADR-0022), backed up as the private repository describes (ADR-0021). The website keeps none. The D1 databases and Durable Objects of the Workers' API are gone with it (#176).

## Turnstile and the email budget

Every sign-in code costs an email, and the Cloudflare account may send 1,000 a day. Two brakes keep that quota out of reach of a script (ADR-0012):

- **Turnstile.** `POST /auth/code` needs a token of Cloudflare's Turnstile widget, which the sign-in page shows and the API checks. The widget `batzar-production` is on the website's hostname, in managed mode; Cloudflare also lets a widget work on subdomains of its hostnames, so the API checks the exact hostname of each token, and that it comes from the sign-in action. The server reads the widget's keys from the secrets of its environment, and the Deploy workflow checks that they are not Cloudflare's test keys, which pass every check and serve local development and the tests only; where email really goes out, the API refuses them (`codes_unavailable`), so the smoke check fails. The site key is public, as every visitor's browser gets it, but it is a resource identifier, so it stays out of the repository (ADR-0004). Without the two keys, the API sends no code and answers `codes_unavailable`, and so it does when Cloudflare cannot check a token within 5 seconds. To replace the keys, make a new widget in **Turnstile**, set both secrets of the environment `server`, and release the API.
- **Daily cap.** A table of PostgreSQL counts the emails sent over the last 24 hours, in hourly buckets, since Cloudflare does not say whether its quota is a calendar day or a sliding one; it holds kinds, hours and counts only. `EMAIL_DAILY_CAP` is 800, which the Deploy workflow writes for the server. Sign-in codes have 65% of the cap, claim emails to the address an Agent named (`service_auth`) 10%, invitations to a Workspace 5%, Inbox emails 10% and notices 10%, each counted apart, so none spends another's: past their share, codes pause (`codes_paused`) and passkeys keep working, claim emails pause (`temporarily_unavailable`), an invitation is saved without its email, which its invitee finds on the website, the email of an Admission from the Waitlist, which shares the invitations' 5%, waits an hour before another try, and an Inbox email waits an hour before another try (ADR-0030). An Owner also gets at most 10 notices a day, so that adding and removing passkeys in a loop cannot spend everyone's.

## Logs

Workers Logs receive what the website's Worker writes to the console, and the uncaught exceptions of the runtime, but no record of the requests themselves:

- **Invocation logs are off.** They record the URL and the headers of every request.
- **Traces are off.** They record the URL of each request and the spans of its calls to storage and to other services.
- **Query strings are redacted** from what remains.
- **No Logpush and no Tail Worker** receives events from the Worker.

A test checks these settings, and fails when any other observability setting, such as a log export destination, is added. In the API, on the server, the only module allowed to write to the console is the request log, which writes identifiers, the method, the route pattern and the status (see [`apps/api`](../apps/api/README.md#logs)), and an error is answered by the API's own handler, which logs nothing. No request or response body reaches a log (ADR-0001).

## Hostnames

`api.batzar.io` goes through the server's Cloudflare Tunnel, which the private repository sets up with a proxied DNS record; no Access stands in front of it. The tunnel passes the WebSocket upgrades of `GET /v1/inbox/wait`.

The website's Worker is reachable on `batzar.io` only: `workers_dev` and `preview_urls` are off. `wrangler deploy` created the DNS record and the certificate of the custom domain at the first deployment; a hostname that already has a CNAME record must have it removed first.

The API refuses indexing on every hostname: each of its responses carries `X-Robots-Tag: noindex, nofollow`. The website opens at the launch (M3), by setting `INDEXING` to `allowed` in the `production` section of `apps/web/wrangler.jsonc` and releasing the website.

## One-time setup (owner)

These steps belong to the owner of the Cloudflare account and of the repository ([#10](https://github.com/WeAreNendo/batzar/issues/10), [#11](https://github.com/WeAreNendo/batzar/issues/11)); the API's are in [The API on the server](#the-api-on-the-server):

1. `batzar.io` is a zone of the Cloudflare account.
2. An API token with the **Edit Cloudflare Workers** template, limited to that account and to the `batzar.io` zone, deploys the website.
3. The Actions secret `CLOUDFLARE_API_TOKEN` (the token) and the Actions variable `CLOUDFLARE_ACCOUNT_ID` (the account identifier). A variable is not masked in the logs of the workflow, which become public with the repository (ADR-0004); the account identifier is not a credential, but it can be made a secret again: create the secret, then change `vars.` to `secrets.` in the workflow. Logs already written keep the value until their runs are deleted.
4. The environment `production` holds `SITE_SECRET`, the same as the environment `server`'s.

GitHub creates the `production` environment at the first run of the workflow, with a link to each deployment.

**Recommended once it works.** Repository secrets can be read by a workflow on any branch. To keep production out of reach of anything but a release, in **Settings → Environments → production**, limit deployments to the tags `@batzar/web@*`, and move the token there. The workflow needs no change: an environment secret takes precedence over a repository secret of the same name, and so does an environment variable over a repository variable.
