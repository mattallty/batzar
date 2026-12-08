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
import { vi } from "vite-plus/test";
import { z } from "zod";
import { createApi } from "../../../src/app.ts";
import { captured } from "../../../src/email.ts";
import type { Email } from "../../../src/email.ts";
import { newId } from "../../../src/ids.ts";
import worker from "../../../src/index.ts";
import { regional } from "../../../src/regions.ts";
import type { Region } from "../../../src/regions.ts";
import { resume } from "../clock.ts";

// The API in the Workers runtime, as `vite.config.ts` starts it: the Worker, its Durable Objects
// and its D1 databases, in the isolate of the tests. Only the harness, and the tests of these
// stores beside it, read this module.

export type { Email };

/** Where Cloudflare says a request comes from, which only the network sets. */
export interface Network {
  /** The continent Cloudflare locates the caller on, such as `EU` or `NA`. */
  readonly continent?: string;
  /** The longitude Cloudflare locates the caller at, as text. */
  readonly longitude?: string;
}

/** The settings of a deployment, which `wrangler.jsonc` and its secrets give the API. */
export interface Settings {
  readonly EMAIL_DAILY_CAP?: string;
  readonly EMAIL_DELIVERY?: string;
  readonly TURNSTILE_SITE_KEY?: string;
  readonly TURNSTILE_SECRET_KEY?: string;
  readonly TOKEN_SIGNING_KEY_EU?: string;
  readonly TOKEN_SIGNING_KEY_US?: string;
  /** The email service refuses every message, as when its sending quota is spent. */
  readonly emailServiceDown?: boolean;
}

/** The names of the settings the API runs with, which a test may read. */
export type SettingName = Exclude<keyof Settings, "emailServiceDown">;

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

/** An Owner, as the tests know one: its identifier and Home Region. */
export interface Owner {
  readonly ownerId: string;
  readonly region: Region;
}

export type WorkspaceRole = "owner" | "admin" | "member";

export async function joinWorkspace(
  owner: Owner,
  workspaceId: string,
  role: WorkspaceRole = "member",
): Promise<void> {
  await regional(env, owner.region)
    .accounts.prepare(
      "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
    .bind(newId("mem"), workspaceId, owner.ownerId, role, new Date().toISOString())
    .run();
}

export async function leaveWorkspace(owner: Owner, workspaceId: string): Promise<void> {
  await regional(env, owner.region)
    .accounts.prepare("DELETE FROM workspace_members WHERE workspace_id = ?1 AND owner_id = ?2")
    .bind(workspaceId, owner.ownerId)
    .run();
}

export async function joinWorkspaceAcrossRegions(
  owner: Owner,
  workspace: { readonly id: string; readonly slug: string; readonly name: string },
  project: { readonly id: string; readonly slug: string; readonly region: Region },
): Promise<void> {
  const { accounts } = regional(env, owner.region);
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

/** A WebSocket the API accepted, as the test holds it. */
export interface Socket {
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code: number; reason: string }) => void,
  ): void;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

export function accept(response: Response): Socket {
  const socket = response.webSocket;
  if (socket === null) {
    throw new Error("The API answered no WebSocket.");
  }
  socket.accept();
  return socket;
}

export function captureLog(): ReadonlyArray<string> {
  const lines: Array<string> = [];
  const record = (...args: Array<unknown>) => {
    lines.push(args.map(String).join(" "));
  };
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    logSpies.push(vi.spyOn(console, level).mockImplementation(record));
  }
  return lines;
}

const logSpies: Array<{ mockRestore(): void }> = [];

/** Tokens and secret keys of Turnstile that its stand-in, below, tells apart. */
export const turnstile = {
  /** A token of the widget that a person solved on the website: it passes. */
  human: "XXXX.DUMMY.TOKEN.XXXX",
  /** A token of the widget solved on another site: it passes, from another hostname. */
  elsewhere: "token-from-another-site",
  /** A secret key that is not one of Cloudflare's test keys, and that Cloudflare knows. */
  realSecret: "0x4AAAAAAAnotARealSecretKey",
  /** A secret key with which Cloudflare answers 500, as when it cannot check a token. */
  downSecret: "0x4AAAAAAAdownSecretKey",
} as const;

const siteverify = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Answers Turnstile's verification in place of Cloudflare. */
async function answerTurnstile(request: Request): Promise<Response | undefined> {
  if (request.url !== siteverify) {
    return undefined;
  }
  const check = z
    .object({ secret: z.unknown(), response: z.unknown() })
    .parse(await request.json());
  if (check.secret === turnstile.downSecret) {
    return new Response("Internal Server Error", { status: 500 });
  }
  const known = check.secret === env.TURNSTILE_SECRET_KEY || check.secret === turnstile.realSecret;
  const solved = check.response === turnstile.human || check.response === turnstile.elsewhere;
  return Response.json({
    success: known && solved,
    hostname: check.response === turnstile.human ? "batzar.test" : "elsewhere.test",
    action: "sign-in-code",
  });
}

/** What answers a request the API sends out, or `undefined` to let the next one answer. */
export type Answer = (request: Request) => Promise<Response | undefined> | Response | undefined;

/** What the test answers in place of the Internet, tried in order, then Turnstile's stand-in. */
const answers: Array<Answer> = [];

export function answer(handler: Answer): void {
  answers.push(handler);
}

/**
 * Stands in for the Internet, which the API reaches with `fetch` in the isolate of the tests:
 * a request that no answer takes goes out as it would.
 */
function standInForTheInternet(): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    for (const handler of [...answers, answerTurnstile]) {
      const response = await handler(request.clone());
      if (response !== undefined) {
        return response;
      }
    }
    return realFetch(request);
  };
}

// The life of a test file and of each test.

/** Readies the storage the API starts with, as a deployment migrates it, and the Internet. */
export async function prepare(): Promise<void> {
  await applyD1Migrations(env.ACCOUNTS_EU, env.ACCOUNT_MIGRATIONS);
  await applyD1Migrations(env.ACCOUNTS_US, env.ACCOUNT_MIGRATIONS);
  await applyD1Migrations(env.DIRECTORY, env.DIRECTORY_MIGRATIONS);
  standInForTheInternet();
}

/** Starts a test on a running clock, where the last test left it, the cron trigger having just run. */
export function begin(): void {
  resume();
  cronRanAt = Date.now();
}

/** Puts back what a test changed: the console and the answers of the Internet. */
export function end(): void {
  answers.splice(0);
  logSpies.splice(0).forEach((spy) => {
    spy.mockRestore();
  });
}
