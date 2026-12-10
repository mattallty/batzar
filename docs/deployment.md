# Deployment

The website runs on Cloudflare Workers in two environments. Production's API runs on a fixed-cost server in the EU, with PostgreSQL (ADR-0021, ADR-0022), since the switch ([#175](https://github.com/mattallty/batzar/issues/175)): see [The API on the server](#the-api-on-the-server). Staging's API stays on Workers until [#176](https://github.com/mattallty/batzar/issues/176) removes it. Each environment has its own storage. Only the **Deploy** workflow ([`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml)) deploys them.

| Environment | API                                                   | Website                                 | Deployed when                                                      |
| ----------- | ----------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------ |
| staging     | `https://api.staging.batzar.io`, on Workers           | `https://staging.batzar.io`, on Workers | A change is merged to `main`: the API and the website              |
| production  | `https://api.batzar.io`, on the server, by its tunnel | `https://batzar.io`, on Workers         | A release of `@batzar/api` or `@batzar/web` is published: that one |

A prerelease deploys nothing. Staging deploys in parallel with the checks of the merge commit, so it relies on the ruleset of `main` that requires the checks to pass before a pull request merges.

A release is published by the Changesets workflow of [`docs/releases.md`](releases.md), with a tag such as `@batzar/api@1.2.0`; the production deployment runs the code of that tag. Staging always runs the head of `main`.

The Workers' environments are the `staging` and `production` sections of each app's `wrangler.jsonc`; production's API on the server takes its settings from the Deploy workflow instead. The top level of those files is the local Worker of `wrangler dev`, `astro dev` and the tests, and is never deployed. Wrangler picks the environment from the `CLOUDFLARE_ENV` variable, and the `deploy` and `migrate:remote` scripts refuse to run without it, so that nothing reaches the top level by mistake.

## What a deployment does

**API on staging**, in `apps/api`, on Workers:

1. `wrangler deploy` uploads the Worker. At the first deployment of an environment it creates the storage, as described below; afterwards it finds it by name.
2. `wrangler d1 migrations apply --remote` applies the pending migrations of the two account stores and of the Directory. The Worker is already live by then, so a migration must leave the schema usable by the code before it and after it: add first, remove in a later deployment.
3. `pnpm --filter @batzar/api run keys:remote` then creates the secrets the environment lacks: the token signing keys and `AUTH_SECRET` (see [Secrets the API makes](#secrets-the-api-makes)), then the Turnstile widget and its keys (see [Turnstile and the email budget](#turnstile-and-the-email-budget)).
4. The smoke check ([`scripts/smoke-check.ts`](../scripts/smoke-check.ts)) calls `GET /v1/health` until it answers, for at most ten minutes, and fails the workflow when it does not answer 200. The health operation answers 200 only when, in each Region, the account store answers and a Project object reports the Region's jurisdiction. That is how the placement of Project objects, which no local run can check, is checked on the real environment at every deployment. It then requests `/eu/.well-known/jwks.json` and `/us/.well-known/jwks.json`, which publish a key only when the Region's signing key is set and loads, and `/auth/passkey/options`, which hands out a passkey challenge only when Owner sign-in works (`AUTH_SECRET` set, tables migrated), and `/auth/code/options`, which gives a Turnstile site key only when both Turnstile secrets are set and are not the test keys, and `EMAIL_DAILY_CAP` is a positive whole number (see [Turnstile and the email budget](#turnstile-and-the-email-budget)).

**Website**, in `apps/web`:

1. `astro build` with `CLOUDFLARE_ENV` set builds the site for that environment, and writes its indexing policy into the static files (see [`apps/web`](../apps/web/README.md#indexing)).
2. `wrangler deploy` uploads the Worker and the static files. It refuses a build made for another environment.
3. The smoke check requests `/` and fails unless it answers 200 with the indexing policy the build was made with, then `/auth/passkey/options`, which the website forwards to the API at its address.

The website depends on the API: it forwards `/auth/*` to the API of its environment at the address that `API_ORIGIN` of `apps/web/wrangler.jsonc` gives (`https://api.staging.batzar.io`, `https://api.batzar.io`), so that Owner sign-in answers on the website's origin (ADR-0012), and so that it follows the API to the server (ADR-0022). The two jobs run in parallel, and the website's smoke check retries for ten minutes, which covers the API's deployment of the same push. In production, release the API with or before a website that needs something new from it: Changesets releases both together when one change touches both.

**API in production**: see [The API on the server](#the-api-on-the-server).

On staging, both smoke checks carry the Cloudflare Access service token, and a last step checks that a request without it is stopped by Access (see [Staging behind Cloudflare Access](#staging-behind-cloudflare-access)).

One deployment of an app runs at a time in each environment. A running deployment is never cancelled; of the ones waiting behind it, only the newest runs.

## The API on the server

The job **API on the server** of the Deploy workflow deploys production's API, on Node.js, to the server of ADR-0022, when a release of `@batzar/api` is published; a prerelease deploys nothing. Until the switch (#175) a merge to `main` deployed it instead. The server is provisioned from a private repository (ADR-0004), which also holds the script that receives a release on the server, the tunnel that carries `api.batzar.io`, and the API's alerts.

1. `pnpm --filter @batzar/api run build:server` builds the API for Node.js into `apps/api/dist/server`, every dependency bundled, so that the server installs nothing.
2. `pnpm --filter @batzar/api run bundle:server` packs that build, the SQL migrations of `apps/api/migrations/postgres`, the commit, and the settings into one gzipped tar ([`apps/api/scripts/server-bundle.ts`](../apps/api/scripts/server-bundle.ts)). It checks the settings as the server would, and stops on one that is missing or wrong, naming it without its value. The server names its database itself.
3. The job reaches the server over SSH through its Cloudflare Tunnel, behind Cloudflare Access, with a service token and an SSH key of its own. The key belongs to a `deploy` account whose only command is the server's deploy script, which reads the bundle on its standard input. That script:
   1. applies the pending migrations, as a role that may change the schema, which the API's own role may not (ADR-0022). A migration that fails stops the deploy there: no process restarts, and the running version keeps serving;
   2. points the service at the new release, writes the settings, and reloads the API: its primary replaces the processes one at a time, each new one listening before an old one stops and finishes its requests ([`apps/api`](../apps/api/README.md#run-it-on-nodejs)). The first deploy of a server starts the service instead;
   3. checks that every process was replaced and that `GET /v1/health` answers `ok` on the server. Otherwise it puts the previous release and settings back and reloads again, and the job fails;
   4. keeps the last five releases.
4. The smoke check of [What a deployment does](#what-a-deployment-does) then asks `https://api.batzar.io` through Cloudflare and the tunnel, as a caller does: the health report, each Region's signing key, and Owner sign-in behind the real Turnstile keys.

The old processes keep serving while the new ones start, so a migration must leave the schema usable by the code before it and after it, as on Workers: add first, remove in a later deployment.

**Settings.** The workflow writes those that are not secret: `SITE_ORIGIN` and `API_ORIGIN`, production's; `EMAIL_DELIVERY=send`, so that email goes out through the REST API of Email Service; and `EMAIL_DAILY_CAP`, 800, which leaves staging's 150 within the account's 1,000 a day (see [Turnstile and the email budget](#turnstile-and-the-email-budget)). Until the switch it wrote `EMAIL_DELIVERY=log` and Turnstile's test keys, since no website reached the server. The rest comes from the GitHub environment `server`:

| Name                          | Kind     | What it holds                                                                             |
| ----------------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `TOKEN_SIGNING_KEY_EU`        | secret   | The private key that signs the EU's tokens, as on Workers                                 |
| `TOKEN_SIGNING_KEY_US`        | secret   | The US's                                                                                  |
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

**Alerts.** Every minute the server checks that the API's service runs every process its settings ask for, and that `GET /v1/health` answers `ok` at `https://api.batzar.io`, through Cloudflare and the tunnel as a caller reaches it; each check alerts the owner when it fails, or when its reports stop.

**Rolling back.** Re-running the job **API on the server** of an earlier release's run deploys that release's code again, with the secrets of today; GitHub re-runs a run for 30 days. Its migrations stay applied, which the rule above allows. The server's deploy script also keeps the last five releases.

**One-time setup (owner).** In the private repository, its documentation names the server's hostname and makes the `deploy` account's key and Access token. Then, in **GitHub → Settings → Environments**, create the environment `server`, limit its deployments to the tags `@batzar/api@*`, and set its secrets and variables, each value going from a pipe to `gh`, never to the screen. The signing keys and `AUTH_SECRET`:

```bash
node -e 'import("./apps/api/scripts/signing-key.ts").then((m) => process.stdout.write(m.newSigningKey("eu")))' | gh secret set TOKEN_SIGNING_KEY_EU --env server
node -e 'import("./apps/api/scripts/signing-key.ts").then((m) => process.stdout.write(m.newSigningKey("us")))' | gh secret set TOKEN_SIGNING_KEY_US --env server
node -e 'import("./apps/api/scripts/signing-key.ts").then((m) => process.stdout.write(m.newAuthSecret()))' | gh secret set AUTH_SECRET --env server
```

A new signing key invalidates its Region's tokens and a new `AUTH_SECRET` signs every Owner out, as on Workers.

The others come from the Cloudflare account: `EMAIL_ACCOUNT_ID` is the account of the variable `CLOUDFLARE_ACCOUNT_ID`; `EMAIL_API_TOKEN` is a token made for it in **My Profile → API Tokens**; the Turnstile keys are those of the widget `batzar-production`, in **Turnstile**. `SITE_SECRET` is drawn once and set in both environments, `server` and `production`, from the same pipe, so that the server and the website hold the same value. A new `SITE_SECRET` takes effect when both the API and the website are deployed again.

## Storage

Each environment has its own storage. Nothing is shared between staging and production, and a test fails if two environments name the same database. Production's API keeps its data in PostgreSQL on the server (ADR-0022); the production storage of the table below belonged to the Workers until the switch, which erased it, and #176 removes it with the rest of the Workers' API.

| Binding       | Staging                      | Production                      | Jurisdiction |
| ------------- | ---------------------------- | ------------------------------- | ------------ |
| `ACCOUNTS_EU` | `batzar-staging-accounts-eu` | `batzar-production-accounts-eu` | `eu`         |
| `ACCOUNTS_US` | `batzar-staging-accounts-us` | `batzar-production-accounts-us` | `us`         |
| `DIRECTORY`   | `batzar-staging-directory`   | `batzar-production-directory`   | none, global |
| `PROJECTS`    | Worker `batzar-api-staging`  | Worker `batzar-api-production`  | per object   |

**How it is created.** The procedure is the deployment itself, and it can be repeated as often as needed:

- **Account stores and Directory.** For each D1 binding of the environment, `wrangler deploy` looks for a database with the configured name. When there is none, it creates it in the jurisdiction set in `wrangler.jsonc`. When there is one, it checks that its jurisdiction matches and fails otherwise: the jurisdiction of a database cannot be changed after creation. The Directory has no jurisdiction on purpose: it is the global layer of ADR-0001 and holds no content and no email address.
- **Project objects.** The Durable Object namespace belongs to the Worker of the environment and is created by its first deployment, from the `migrations` of `wrangler.jsonc`. A namespace has no jurisdiction: each object is created in the jurisdiction of its Region by `regional()` in [`apps/api/src/regions.ts`](../apps/api/src/regions.ts) (ADR-0002), and the smoke check verifies it after every deployment.
- **Nothing is committed.** No database carries a `database_id` and no file holds the account identifier (ADR-0004). Wrangler resolves every database by its name.

To rebuild an environment from nothing, delete its Worker and its databases in the Cloudflare dashboard, then run the Deploy workflow again: re-run the last run of the workflow for staging, or publish a release for production. To rename a database, which also means moving its data, change `database_name` and copy the data with `wrangler d1 export` and `wrangler d1 execute`.

## Secrets the API makes

This section is about the API on Workers, which staging alone runs since the switch. The server's secrets are in [The API on the server](#the-api-on-the-server).

The identity service signs its tokens with one key per Region (ADR-0005), held in the Worker secrets `TOKEN_SIGNING_KEY_EU` and `TOKEN_SIGNING_KEY_US` of each environment, each a private P-256 JSON Web Key with a `kid`. Owner sign-in signs its cookies with `AUTH_SECRET`, a random 32-byte value shared by both Regions' instances (ADR-0012). Nobody handles these secrets: after each deployment, [`apps/api/scripts/ensure-secrets.ts`](../apps/api/scripts/ensure-secrets.ts) lists the Worker's secrets and creates, with `wrangler secret bulk`, each one that is missing. It never replaces a secret that exists, except a Turnstile key whose partner is missing, since the two go together. The values never leave the runner's memory except to Cloudflare: wrangler's debug log file, which would copy them, is turned off, and a failed wrangler command is reported without its output. The deployment token already allows it (Workers Scripts, Edit). The secrets are deliberately not listed as required in the environments of `wrangler.jsonc`: Wrangler would then refuse to deploy a Worker that lacks them, before this step could create them.

To rotate a key, which invalidates every identity assertion and access token of its Region, delete its secret in the Cloudflare dashboard (the Worker's Settings, Variables and Secrets) and re-run the Deploy workflow. Until the key exists, that Region of that environment can neither register an Agent nor accept its tokens (the requests fail with 500), and the smoke check fails; the other Region keeps working.

To rotate `AUTH_SECRET`, which signs every Owner out and cancels the sign-ins in progress, delete it the same way and re-run the Deploy workflow. Until it exists, Owner sign-in fails in that environment.

## Turnstile and the email budget

Every sign-in code costs an email, and the Cloudflare account may send 1,000 a day across all environments. Two brakes keep that quota out of reach of a script (ADR-0012):

- **Turnstile.** `POST /auth/code` needs a token of Cloudflare's Turnstile widget, which the sign-in page shows and the API checks. Each environment has its own widget, `batzar-staging` or `batzar-production`, on the website's hostname, in managed mode; Cloudflare also lets a widget work on subdomains of its hostnames, so the API checks the exact hostname of each token, on Workers and on the server alike. The server reads the keys of `batzar-production` from the secrets of its environment, and the job checks that they are not the test keys. For the Workers of staging, the Deploy workflow creates the widget at the first deployment that lacks it (`wrangler turnstile widget create`), and stores its keys in the API Worker secrets `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, like the signing keys ([Secrets the API makes](#secrets-the-api-makes)); a later run that finds a key missing reuses the widget of that name, after checking that it allows the hostname and is in managed mode, and writes both keys again. The Turnstile API is asked nothing while the Worker has both keys. This needs the permission **Account → Turnstile → Edit** on the deployment token. The site key is public, as every visitor's browser gets it, but it is a resource identifier, so it stays out of the repository (ADR-0004). Without the two secrets, the API sends no code and answers `codes_unavailable`, and so it does when Cloudflare cannot check a token within 5 seconds. The API also checks that a token comes from the website's hostname and the sign-in action. The top level of `apps/api/wrangler.jsonc` holds Cloudflare's test keys, which pass every check, for local development and the tests only; where email really goes out, the API refuses them (`codes_unavailable`), so the smoke check fails.
- **Daily cap.** The `EmailBudget` Durable Object counts the emails of each environment over the last 24 hours, in hourly buckets, since Cloudflare does not say whether its quota is a calendar day or a sliding one; it holds kinds, hours and counts only. `EMAIL_DAILY_CAP` is 150 in staging and 800 in production, so that the two stay under 1,000 together; a test checks the sum in `wrangler.jsonc`, and the Deploy workflow writes production's 800 for the server. On the server the budget is a table of PostgreSQL rather than a Durable Object, with the same rules. Sign-in codes have 75% of the cap, claim emails to the address an Agent named (`service_auth`) 10%, invitations to a Workspace 5% and notices 10%, each counted apart, so none spends another's: past their share, codes pause (`codes_paused`) and passkeys keep working, claim emails pause (`temporarily_unavailable`), and an invitation is saved without its email, which its invitee finds on the website. An Owner also gets at most 10 notices a day, so that adding and removing passkeys in a loop cannot spend everyone's.

To replace a widget's keys, delete the widget and both secrets, then re-run the Deploy workflow.

## Logs

Workers Logs receive what the Workers write to the console, and the uncaught exceptions of the runtime, but no record of the requests themselves:

- **Invocation logs are off.** They record the URL and the headers of every request.
- **Traces are off.** They record the URL of each request and the spans of its calls to storage and to other services.
- **Query strings are redacted** from what remains.
- **No Logpush and no Tail Worker** receives events from the Workers.

In the API, the only module allowed to write to the console is the request log, which writes identifiers, the method, the route pattern and the status (see [`apps/api`](../apps/api/README.md#logs)), and an error is answered by the API's own handler, which logs nothing. No request or response body can reach Workers Logs (ADR-0001). A test checks these settings in both environments of both Workers, and fails when any other observability setting, such as a log export destination, is added.

## Hostnames

`api.batzar.io` goes through the server's Cloudflare Tunnel, which the private repository sets up with a proxied DNS record; no Access stands in front of it. The tunnel passes the WebSocket upgrades of `GET /v1/inbox/wait`. Production's API Worker holds no hostname since the switch.

Each Worker is reachable on its custom domain only: `workers_dev` and `preview_urls` are off. `wrangler deploy` creates the DNS record and the certificate of the custom domain at the first deployment; a hostname that already has a CNAME record must have it removed first. The smoke check waits for the new hostname to answer. A hostname two levels under the zone, such as `api.staging.batzar.io`, gets its own certificate, which took about seven minutes the first time.

Staging refuses indexing for good, including after the public launch: a test checks that its `INDEXING` stays `refused`. The API refuses indexing on every hostname: each of its responses carries `X-Robots-Tag: noindex, nofollow`. Production opens at the launch (M3), by setting `INDEXING` to `allowed` in its section of `apps/web/wrangler.jsonc` and releasing the website.

## Staging behind Cloudflare Access

Staging is private: Cloudflare Access stands in front of `staging.batzar.io` and `api.staging.batzar.io`, so only the owner, signed in, and holders of the staging service token reach them. Production stays public.

- **People** open staging in a browser and sign in with Access (a one-time code sent by email).
- **Scripts and agents** send the two headers of the service token with every request:

  ```bash
  curl https://api.staging.batzar.io/v1/health \
    -H "CF-Access-Client-Id: $CLOUDFLARE_ACCESS_CLIENT_ID" \
    -H "CF-Access-Client-Secret: $CLOUDFLARE_ACCESS_CLIENT_SECRET"
  ```

- **The Deploy workflow** reads them from the secrets `CLOUDFLARE_ACCESS_CLIENT_ID` and `CLOUDFLARE_ACCESS_CLIENT_SECRET` of the GitHub `staging` environment, and gives them only to the smoke checks of staging and to the staging website. The website calls the API at its address (`API_ORIGIN`), so it holds the token as the Worker secrets `API_ACCESS_CLIENT_ID` and `API_ACCESS_CLIENT_SECRET`, which the workflow uploads with each staging version, and sends it with its relay of `/auth/*` and its reads. A refusal by Access fails the smoke check at once, without retrying, and names the secrets to check. After the smoke checks, it requests each staging hostname without them and fails unless Access stops the request (a redirect to its login page, or a 401 or 403 that is neither an error of the Workers nor a Cloudflare challenge): staging cannot become public by mistake.

The Access application and the service token live in the Cloudflare account, not in this repository; they are set up once by hand (below). The service token expires after the duration chosen at its creation: renew it in Cloudflare and update the two secrets before then, or the staging deployments fail at the smoke check with a message that names Access.

## One-time setup (owner)

These steps belong to the owner of the Cloudflare account and of the repository ([#10](https://github.com/mattallty/batzar/issues/10), [#11](https://github.com/mattallty/batzar/issues/11)):

1. `batzar.io` is a zone of the Cloudflare account, which is on the Workers Paid plan (Durable Object jurisdictions need it).
2. An API token with the **Edit Cloudflare Workers** template plus **Account → D1 → Edit** and **Account → Turnstile → Edit**, limited to that account and to the `batzar.io` zone.
3. The Actions secret `CLOUDFLARE_API_TOKEN` (the token) and the Actions variable `CLOUDFLARE_ACCOUNT_ID` (the account identifier). A variable is not masked in the logs of the workflow, which become public with the repository (ADR-0004); the account identifier is not a credential, but it can be made a secret again: create the secret, then change `vars.` to `secrets.` in the workflow. Logs already written keep the value until their runs are deleted.

4. Cloudflare Access in front of staging, set up before the Deploy workflow starts checking it:
   1. The first time Zero Trust is opened, choose a team name and the Free plan. In **Zero Trust → Settings → Authentication → Login methods**, make sure **One-time PIN** is on.
   2. In **Zero Trust → Access controls → Service credentials → Service Tokens**, create a service token named `batzar-staging-ci`, and copy its Client ID and Client Secret (the secret is shown once).
   3. In **Zero Trust → Access controls → Applications**, **Create new application → Self-hosted and private**, named `Batzar staging`. **Add public hostname** twice: `staging.batzar.io` and `api.staging.batzar.io`. Add two policies: **Owner**, action **Allow**, selector _Emails_ with the owner's address; and **CI**, action **Service Auth**, selector _Service Token_ `batzar-staging-ci`.
   4. In **GitHub → Settings → Environments → staging**, add the environment secrets `CLOUDFLARE_ACCESS_CLIENT_ID` and `CLOUDFLARE_ACCESS_CLIENT_SECRET` with the two values. Kept in the `staging` environment, they cannot reach a production job.

GitHub creates the `staging` and `production` environments at the first run of the workflow, with a link to each deployment.

**Recommended once it works.** Repository secrets can be read by a workflow on any branch. To keep production out of reach of anything but a release, in **Settings → Environments → production**, limit deployments to the tags `@batzar/api@*` and `@batzar/web@*`, and move the token there (ideally with a token of its own for production, and another in **staging** for staging). The workflow needs no change: an environment secret takes precedence over a repository secret of the same name, and so does an environment variable over a repository variable.
