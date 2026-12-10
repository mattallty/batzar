import { accountsDatabase } from "./accounts.ts";
import {
  applyD1Migrations,
  createExecutionContext,
  createScheduledController,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { createApi } from "../../../src/app.ts";
import { captured } from "../../../src/email.ts";
import { newId } from "../../../src/ids.ts";
import worker from "../../../src/index.ts";
import { resume, wallClock } from "../../../src/server/clock.ts";
import { windowMs } from "../../../src/server/rate-limits.ts";
import { regions } from "../../../src/regions.ts";
import type { Region } from "../../../src/regions.ts";
import type {
  Email,
  Network,
  Owner,
  Settings,
  SettingName,
  Socket,
  WorkspaceRole,
} from "../backend.ts";
import { answer, forgetAnswers, standInForTheInternet, turnstile } from "../internet.ts";
import { captureLog, releaseLog } from "../log.ts";

// The API in the Workers runtime, as `vite.config.ts` starts it: the Worker, its Durable Objects
// and its D1 databases, in the isolate of the tests. Only the harness, and the tests of these
// stores beside it, read this module. Its clock is the `Date` of the isolate, which
// src/server/clock.ts moves.

export { answer, captureLog, turnstile };

/** Both Regions are open in the Workers runtime. */
export const openRegions: ReadonlyArray<Region> = regions;

/** The Workers runtime keeps the protocol before ADR-0023 until the switch (#175). */
export const messagesThatAct = false;

/** In the Workers runtime, nothing re-checks the Tasks in review on a loss of access (#156). */
export const accessLossRechecksReviews = false;

/** In the Workers runtime, an Inbox item does not name its sender: its Inbox lives apart from its Project (#102). */
export const inboxItemsNameTheirSender = false;

/** In the Workers runtime, an item for someone who lost access still reaches them (#241). */
export const itemsForLostAccessReachMaintainers = false;

/** In the Workers runtime, the Maintainers' `review_unmet` is settled once someone may review (#231). */
export const unmetStaysUntilReviewerTold = false;

/** In the Workers runtime, every call of a Session in a Project renews its Leases there. */
export const leasesRenewOncePerMinute = false;

/** In the Workers runtime, a Session that expires leaves its Leases to lapse on their own. */
export const expiredSessionsEndLeases = false;

/** The Workers runtime removes nobody from a Workspace until the switch (#175). */
export const membersDepart = false;

/** The Workers runtime deletes no account until the switch (#175). */
export const accountsDeleted = false;

export function setting(name: SettingName): string | undefined {
  return env[name];
}

function located(network: Network): IncomingRequestCfProperties {
  // Only the fields the API reads are given; the runtime passes them through as they are.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { ...network } as IncomingRequestCfProperties;
}

export async function send(
  input: string | URL | Request,
  init?: RequestInit,
  network?: Network,
): Promise<Response> {
  if (network === undefined) {
    return exports.default.fetch(input, init);
  }
  // `exports.default` cannot set where a request comes from: the API is called as the Worker is,
  // with a context of execution for what it does after answering.
  const request = new Request(input, { ...init, cf: located(network) });
  const context = createExecutionContext();
  const response = await createApi().fetch(request, env, context);
  await waitOnExecutionContext(context);
  return response;
}

export async function sendWith(
  settings: Settings,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const { emailServiceDown, ...variables } = settings;
  const bindings: Cloudflare.Env = { ...env, ...variables };
  if (emailServiceDown === true) {
    bindings.EMAIL_DELIVERY = "send";
    bindings.EMAIL = { send: () => Promise.reject(new Error("The sending quota is spent.")) };
  }
  const context = createExecutionContext();
  const response = await createApi().fetch(new Request(input, init), bindings, context);
  await waitOnExecutionContext(context);
  return response;
}

export function sentEmails(): ReadonlyArray<Email> {
  return captured;
}

// What comes due as the clock moves.

/** How often the cron trigger of `wrangler.jsonc` runs. */
const cronInterval = 15 * 60 * 1000;
const cron = "*/15 * * * *";

/** When the cron trigger ran last, on the clock of the test: as the test starts, it just ran. */
let cronRanAt = Date.now();

/** Runs the alarm of every Project object that is due at the clock's time, until none is. */
async function runDueAlarms(): Promise<void> {
  // An alarm that runs may set the next one for now, such as a delivery that a lapse queued.
  for (let round = 0; round < 20; round++) {
    let ran = false;
    for (const id of await listDurableObjectIds(env.PROJECTS)) {
      const stub = env.PROJECTS.get(id);
      const at = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      if (at !== null && at <= Date.now() && (await runDurableObjectAlarm(stub))) {
        ran = true;
      }
    }
    if (!ran) {
      return;
    }
  }
  throw new Error("The alarms of the Project objects kept coming due.");
}

/** Runs the cron trigger once it is due: 15 minutes of the clock after it last ran. */
async function runDueCron(): Promise<void> {
  const now = Date.now();
  if (now - cronRanAt < cronInterval) {
    return;
  }
  cronRanAt = now;
  const context = createExecutionContext();
  worker.scheduled(createScheduledController({ scheduledTime: now, cron }), env, context);
  await waitOnExecutionContext(context);
}

export async function runDue(): Promise<void> {
  await runDueCron();
  await runDueAlarms();
}

// States that no operation of the API creates yet.

export async function joinWorkspace(
  owner: Owner,
  workspaceId: string,
  role: WorkspaceRole = "member",
): Promise<void> {
  await accountsDatabase(owner.region)
    .prepare(
      "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
    .bind(newId("mem"), workspaceId, owner.ownerId, role, new Date().toISOString())
    .run();
}

export async function leaveWorkspace(owner: Owner, workspaceId: string): Promise<void> {
  await accountsDatabase(owner.region)
    .prepare("DELETE FROM workspace_members WHERE workspace_id = ?1 AND owner_id = ?2")
    .bind(workspaceId, owner.ownerId)
    .run();
}

export async function joinWorkspaceAcrossRegions(
  owner: Owner,
  workspace: { readonly id: string; readonly slug: string; readonly name: string },
  project: { readonly id: string; readonly slug: string; readonly region: Region },
): Promise<void> {
  const accounts = accountsDatabase(owner.region);
  const now = new Date().toISOString();
  await accounts.batch([
    accounts
      .prepare("INSERT INTO workspaces (id, name, slug, created_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(workspace.id, workspace.name, workspace.slug, now),
    accounts
      .prepare(
        "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES (?1, ?2, ?3, 'member', ?4)",
      )
      .bind(newId("mem"), workspace.id, owner.ownerId, now),
    accounts
      .prepare("INSERT INTO projects (id, workspace_id, slug, region) VALUES (?1, ?2, ?3, ?4)")
      .bind(project.id, workspace.id, project.slug, project.region),
  ]);
}

// What the API sends out.

export function accept(response: Response): Socket {
  const socket = response.webSocket;
  if (socket === null) {
    throw new Error("The API answered no WebSocket.");
  }
  socket.accept();
  return socket;
}

/** The window of Cloudflare's rate limiters that the wall clock is in: they align them on it. */
function limitWindow(): number {
  return Math.floor(wallClock() / windowMs);
}

/**
 * Runs `observe` until it runs inside one window of Cloudflare's rate limiters, which count in
 * windows of the wall clock that the harness's clock does not move. A window rolls over at most
 * once while `observe` runs, which takes less than a minute: it runs at most twice.
 */
export async function inOneLimitWindow<T>(observe: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const window = limitWindow();
    const observed = await observe();
    if (limitWindow() === window || attempt === 2) {
      return observed;
    }
  }
}

// The life of a test file and of each test.

/** Readies the storage the API starts with, as a deployment migrates it, and the Internet. */
export async function prepare(): Promise<void> {
  await applyD1Migrations(env.ACCOUNTS_EU, env.ACCOUNT_MIGRATIONS);
  await applyD1Migrations(env.ACCOUNTS_US, env.ACCOUNT_MIGRATIONS);
  await applyD1Migrations(env.DIRECTORY, env.DIRECTORY_MIGRATIONS);
  standInForTheInternet(() => env.TURNSTILE_SECRET_KEY);
}

/** Starts a test on a running clock, where the last test left it, the cron trigger having just run. */
export function begin(): void {
  resume();
  cronRanAt = Date.now();
}

/** Puts back what a test changed: the console and the answers of the Internet. */
export function end(): void {
  forgetAnswers();
  releaseLog();
}

/** Nothing to put back once the test file ends: the Workers runtime discards its storage. */
export async function finish(): Promise<void> {}
