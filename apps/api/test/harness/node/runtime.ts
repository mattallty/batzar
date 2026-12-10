import { Agent, request as httpRequest } from "node:http";
import { randomBytes } from "node:crypto";
import pg from "pg";
import WebSocket from "ws";
import { inject } from "vite-plus/test";
import { captured } from "../../../src/email.ts";
import { newId } from "../../../src/ids.ts";
import type { Region } from "../../../src/regions.ts";
import { resume } from "../../../src/server/clock.ts";
import type { ApiSettings, ServerConfig } from "../../../src/server/config.ts";
import { LocalSocket } from "../../../src/local-socket.ts";
import { join, purgeIntervalMs, startServer } from "../../../src/server/server.ts";
import { serverProjects } from "../../../src/server/projects.ts";
import { serverRegion } from "../../../src/server/stores.ts";
import type { RunningServer } from "../../../src/server/server.ts";
import { newSigningKey } from "../../../scripts/signing-key.ts";
import type {
  Email,
  Network,
  Owner,
  Settings,
  SettingName,
  Socket,
  WorkspaceRole,
} from "../backend.ts";
import {
  answer,
  emailService,
  forgetAnswers,
  standInForTheInternet,
  turnstile,
} from "../internet.ts";
import { captureLog, releaseLog } from "../log.ts";
import { copyDatabase, databaseName, databaseUrl, dropDatabase } from "./database.ts";

// The API on the server (ADR-0022), as the tests of `vite.config.ts`'s project `api-server` reach
// it: one process of the server, started for each test file in the process of its tests, over a
// PostgreSQL database of its own, copied from the template that ./global-setup.ts migrated. It is
// reached over HTTP, as Cloudflare Tunnel reaches it. Its clock is src/server/clock.ts, which this
// process shares with it, so that moving it moves the time the API, Better Auth and jose read.
//
export { answer, captureLog, turnstile };

/** The server runs the share of ADR-0023 in a Project's core. */
export const messagesThatAct = true;

/** On the server, a loss of access re-checks the Tasks in review of the Projects it touches (#156). */
export const accessLossRechecksReviews = true;

/** On the server, an Inbox item names its sender, the Author of its Message, read beside it (#102). */
export const inboxItemsNameTheirSender = true;

/** On the server, an item for someone who lost access reaches the Maintainers instead (#241). */
export const itemsForLostAccessReachMaintainers = true;

/** On the server, the Maintainers' `review_unmet` stays until a reviewer is asked again (#231). */
export const unmetStaysUntilReviewerTold = true;

/** On the server, the calls of a Session renew its Leases at most once a minute (#244). */
export const leasesRenewOncePerMinute = true;

/** On the server, a Session that expires ends its Leases at its deadline (issue #127). */
export const expiredSessionsEndLeases = true;

/** On the server, a Member leaves a Workspace or is removed from it (issue #95). */
export const membersDepart = true;

/** On the server, an Owner deletes their account (issue #109). */
export const accountsDeleted = true;

/** The server opens its one Region (ADR-0022). */
export const openRegions: ReadonlyArray<Region> = [serverRegion];

/** The settings of the server in the tests, as vite.config.ts gives the Worker its bindings. */
const settings: ApiSettings = {
  SITE_ORIGIN: "https://batzar.test",
  API_ORIGIN: "https://api.batzar.test",
  EMAIL_DELIVERY: "capture",
  EMAIL_DAILY_CAP: "1000",
  // Cloudflare's test keys of Turnstile, as wrangler.jsonc gives them.
  TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
  TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
  // Fresh keys for every run: the tests never see a key that is used anywhere else.
  TOKEN_SIGNING_KEY_EU: newSigningKey("eu"),
  TOKEN_SIGNING_KEY_US: newSigningKey("us"),
  AUTH_SECRET: randomBytes(32).toString("base64url"),
};

/** The database of this test file, the server that serves the API over it, and a pool for seeds. */
let database: string | undefined;
let server: RunningServer | undefined;
let seeds: pg.Pool | undefined;

function seedPool(): pg.Pool {
  if (seeds === undefined) {
    throw new Error("The database of this test file is not ready.");
  }
  return seeds;
}

/** Refuses a seed in a Region the server does not open: the test needs both Regions. */
function inServerRegion(region: Region): void {
  if (region !== serverRegion) {
    throw new Error(
      `The server opens ${serverRegion} only; a test in ${region} needs both Regions.`,
    );
  }
}

/** The URL of this test file's database, for the tests of the storage beside this backend. */
export function fileDatabaseUrl(): string {
  if (database === undefined) {
    throw new Error("The database of this test file is not ready.");
  }
  return databaseUrl(database);
}

function running(): RunningServer {
  if (server === undefined) {
    throw new Error("The server of this test file has not started.");
  }
  return server;
}

/** The port of this test file's server, for the tests of the server beside this backend. */
export function serverPort(): number {
  return running().port;
}

/**
 * Starts another process of the server over this test file's database, with the same settings,
 * as the cluster of src/server/main.ts runs several: the caller stops it.
 */
export function anotherProcess(
  options: { readonly listenAgainAfterMs?: number } = {},
): Promise<RunningServer> {
  return startServer({
    databaseUrl: fileDatabaseUrl(),
    poolSize: 2,
    processes: 2,
    port: 0,
    host: "127.0.0.1",
    settings,
    ...options,
  });
}

/** What the operator's commands read to reach this test file's database (src/server/operator.ts). */
export function operatorConfig(): Pick<ServerConfig, "databaseUrl" | "settings"> {
  return { databaseUrl: fileDatabaseUrl(), settings };
}

export function setting(name: SettingName): string | undefined {
  return settings[name];
}

/**
 * Sets the headers by which Cloudflare's visitor location headers tell the server where a request
 * comes from, as the network sets them.
 */
function locate(headers: Headers, network: Network | undefined): Headers {
  if (network?.continent !== undefined) {
    headers.set("cf-ipcontinent", network.continent);
  }
  if (network?.longitude !== undefined) {
    headers.set("cf-iplongitude", network.longitude);
  }
  return headers;
}

/**
 * The connections of the tunnel to the server, kept alive between requests as Cloudflare Tunnel
 * keeps them. A server that stops waits for the idle ones to close (src/server/server.ts): the
 * tunnel closes them first, as a test has no use for the seconds that would take.
 */
const tunnel = new Agent({ keepAlive: true });

/** Closes the connections of the tunnel that carry no request. */
function closeIdleTunnels(): void {
  for (const sockets of Object.values(tunnel.freeSockets)) {
    for (const socket of sockets ?? []) {
      socket.destroy();
    }
  }
}

/**
 * Sends `request` to the server listening on `port` as Cloudflare Tunnel does: over HTTP on the
 * loopback, with the address the caller used in `Host` and its scheme in `X-Forwarded-Proto`.
 */
async function overTheTunnel(port: number, request: Request, network?: Network): Promise<Response> {
  const url = new URL(request.url);
  const headers = locate(new Headers(request.headers), network);
  headers.set("host", url.host);
  headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
  const body = request.body === null ? undefined : new Uint8Array(await request.arrayBuffer());
  if (body !== undefined) {
    headers.set("content-length", String(body.byteLength));
  }
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: Object.fromEntries(headers),
        agent: tunnel,
      },
      (incoming) => {
        const chunks: Array<Uint8Array<ArrayBuffer>> = [];
        incoming.on("data", (chunk: Uint8Array<ArrayBuffer>) => {
          chunks.push(chunk);
        });
        incoming.on("error", reject);
        incoming.on("end", () => {
          const answered = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            for (const each of Array.isArray(value) ? value : [value ?? ""]) {
              answered.append(name, each);
            }
          }
          const status = incoming.statusCode ?? 500;
          const nullBody = status === 204 || status === 304 || request.method === "HEAD";
          resolve(
            new Response(nullBody ? null : new Blob(chunks), {
              status,
              statusText: incoming.statusMessage,
              headers: answered,
            }),
          );
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

/** The WebSocket each answer of `upgradeOverTheTunnel` carries, for `accept` to give. */
const upgraded = new WeakMap<Response, LocalSocket>();

/**
 * Opens a WebSocket with the server listening on `port` as Cloudflare Tunnel carries one, and
 * answers as the Workers runtime does: `101` with the WebSocket, which `accept` gives, or the
 * API's refusal. What the WebSocket receives before `accept` is kept for it.
 */
function upgradeOverTheTunnel(
  port: number,
  request: Request,
  network?: Network,
): Promise<Response> {
  const url = new URL(request.url);
  const headers = locate(new Headers(request.headers), network);
  headers.set("host", url.host);
  headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
  for (const name of ["upgrade", "connection", "sec-websocket-key", "sec-websocket-version"]) {
    headers.delete(name);
  }
  // Through the tunnel: an upgrade refused leaves its connection kept alive there, not in Node's
  // own Agent, where it would hold the server's stop until it lapses.
  const socket = new WebSocket(`ws://127.0.0.1:${String(port)}${url.pathname}${url.search}`, {
    headers: Object.fromEntries(headers),
    agent: tunnel,
  });
  const [near, far] = LocalSocket.pair();
  join(socket, near);
  return new Promise((resolve, reject) => {
    socket.once("open", () => {
      // Node.js makes no Response of status 101: this one says it, as the Workers runtime does.
      const answer = Object.defineProperty(new Response(null), "status", { value: 101 });
      upgraded.set(answer, far);
      resolve(answer);
    });
    socket.once("unexpected-response", (_request, incoming) => {
      const chunks: Array<Uint8Array<ArrayBuffer>> = [];
      incoming.on("data", (chunk: Uint8Array<ArrayBuffer>) => {
        chunks.push(chunk);
      });
      incoming.on("end", () => {
        const answered = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const each of Array.isArray(value) ? value : [value ?? ""]) {
            answered.append(name, each);
          }
        }
        resolve(
          new Response(new Blob(chunks), { status: incoming.statusCode ?? 500, headers: answered }),
        );
        socket.terminate();
      });
    });
    socket.once("error", reject);
  });
}

export function send(
  input: string | URL | Request,
  init?: RequestInit,
  network?: Network,
): Promise<Response> {
  const request = new Request(input, init);
  return request.headers.get("upgrade")?.toLowerCase() === "websocket"
    ? upgradeOverTheTunnel(running().port, request, network)
    : overTheTunnel(running().port, request, network);
}

export async function sendWith(
  overrides: Settings,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const { emailServiceDown, ...variables } = overrides;
  // Email goes out through the REST API, whose stand-in (../internet.ts) refuses this token.
  const email: Partial<ApiSettings> =
    emailServiceDown === true
      ? {
          EMAIL_DELIVERY: "send",
          EMAIL_ACCOUNT_ID: "test-account",
          EMAIL_API_TOKEN: emailService.downToken,
        }
      : {};
  if (database === undefined) {
    throw new Error("The database of this test file is not ready.");
  }
  // Another process of the server, over the same database, with other settings.
  const other = await startServer({
    databaseUrl: databaseUrl(database),
    poolSize: 2,
    processes: 1,
    port: 0,
    host: "127.0.0.1",
    settings: { ...settings, ...variables, ...email },
  });
  try {
    return await overTheTunnel(other.port, new Request(input, init));
  } finally {
    closeIdleTunnels();
    await other.stop();
  }
}

export function sentEmails(): ReadonlyArray<Email> {
  return captured;
}

/** When the server last purged, on the clock of the test: as the test file starts, it just did. */
let purgedAt = Date.now();

/**
 * Runs what came due: the jobs of the server, such as the warnings and lapses of Leases, and the
 * purges, once 15 minutes of the clock have passed since the last, as the Worker's cron trigger.
 */
export async function runDue(): Promise<void> {
  await running().runJobs();
  const now = Date.now();
  if (now - purgedAt < purgeIntervalMs) {
    return;
  }
  purgedAt = now;
  await running().purge();
}

// States that no operation of the API creates yet.

export async function joinWorkspace(
  owner: Owner,
  workspaceId: string,
  role: WorkspaceRole = "member",
): Promise<void> {
  inServerRegion(owner.region);
  await seedPool().query(
    "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES ($1, $2, $3, $4, $5)",
    [newId("mem"), workspaceId, owner.ownerId, role, new Date()],
  );
}

export async function leaveWorkspace(owner: Owner, workspaceId: string): Promise<void> {
  inServerRegion(owner.region);
  await seedPool().query(
    "DELETE FROM workspace_members WHERE workspace_id = $1 AND owner_id = $2",
    [workspaceId, owner.ownerId],
  );
  // As removal and leaving will (#95): the Workspace's Projects re-check their Tasks in review.
  await serverProjects(seedPool()).recheckReviews?.([workspaceId], Date.now());
}

export function joinWorkspaceAcrossRegions(
  _owner: Owner,
  _workspace: { readonly id: string; readonly slug: string; readonly name: string },
  _project: { readonly id: string; readonly slug: string; readonly region: Region },
): Promise<void> {
  return Promise.reject(
    new Error(`The server opens ${serverRegion} only: no Workspace spans Regions there.`),
  );
}

// What the API sends out.

export function accept(response: Response): Socket {
  const socket = upgraded.get(response);
  if (socket === undefined) {
    throw new Error("The API answered no WebSocket.");
  }
  socket.accept();
  return socket;
}

/**
 * Runs `observe` once: the server's limiters count on its clock, which `withinOneLimitWindow`
 * (../index.ts), the one caller, has stopped before, so that no window rolls over while `observe`
 * runs. Without that stop, the clock would run on and a window could end halfway.
 */
export function inOneLimitWindow<T>(observe: () => Promise<T>): Promise<T> {
  return observe();
}

// The life of a test file and of each test.

/** Copies the template into a database of this test file, starts the server over it. */
export async function prepare(): Promise<void> {
  database = databaseName("file");
  await copyDatabase(inject("templateDatabase"), database);
  seeds = new pg.Pool({ connectionString: databaseUrl(database), max: 1 });
  purgedAt = Date.now();
  server = await startServer({
    databaseUrl: databaseUrl(database),
    poolSize: 4,
    processes: 1,
    port: 0,
    host: "127.0.0.1",
    settings,
  });
  standInForTheInternet(() => settings.TURNSTILE_SECRET_KEY);
}

/** Starts a test on a running clock, where the last test left it. */
export function begin(): void {
  resume();
}

/** Puts back what a test changed: the console and the answers of the Internet. */
export function end(): void {
  forgetAnswers();
  releaseLog();
}

/** Stops the server of this test file and drops its database. */
export async function finish(): Promise<void> {
  closeIdleTunnels();
  await server?.stop();
  server = undefined;
  await seeds?.end();
  seeds = undefined;
  if (database !== undefined) {
    await dropDatabase(database);
    database = undefined;
  }
}
