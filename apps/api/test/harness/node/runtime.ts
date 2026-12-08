import { request as httpRequest } from "node:http";
import { randomBytes } from "node:crypto";
import { inject } from "vite-plus/test";
import { captured } from "../../../src/email.ts";
import type { Region } from "../../../src/regions.ts";
import { resume } from "../../../src/server/clock.ts";
import type { ApiSettings } from "../../../src/server/config.ts";
import { startServer } from "../../../src/server/server.ts";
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
import { answer, forgetAnswers, standInForTheInternet, turnstile } from "../internet.ts";
import { captureLog, releaseLog } from "../log.ts";
import { copyDatabase, databaseName, databaseUrl, dropDatabase } from "./database.ts";

// The API on the server (ADR-0022), as the tests of `vite.config.ts`'s project `api-server` reach
// it: one process of the server, started for each test file in the process of its tests, over a
// PostgreSQL database of its own, copied from the template that ./global-setup.ts migrated. It is
// reached over HTTP, as Cloudflare Tunnel reaches it. Its clock is src/server/clock.ts, which this
// process shares with it, so that moving it moves the time the API, Better Auth and jose read.
//
// What the server does not do yet throws here, naming the slice that brings it: the stores of
// ./pending.ts.

export { answer, captureLog, turnstile };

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

/** The database of this test file, and the server that serves the API over it. */
let database: string | undefined;
let server: RunningServer | undefined;

/** Something that the server does not do yet, which `slice` brings. */
function notYet(what: string, slice: string): Error {
  return new Error(`${what} is not on the server yet: it comes with ${slice}.`);
}

function running(): RunningServer {
  if (server === undefined) {
    throw new Error("The server of this test file has not started.");
  }
  return server;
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
 * Sends `request` to the server listening on `port` as Cloudflare Tunnel does: over HTTP on the
 * loopback, with the address the caller used in `Host` and its scheme in `X-Forwarded-Proto`.
 */
async function overTheTunnel(
  port: number,
  request: Request,
  network?: Network,
): Promise<Response> {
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

export function send(
  input: string | URL | Request,
  init?: RequestInit,
  network?: Network,
): Promise<Response> {
  return overTheTunnel(running().port, new Request(input, init), network);
}

export async function sendWith(
  overrides: Settings,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const { emailServiceDown, ...variables } = overrides;
  if (emailServiceDown === true) {
    throw notYet("Email through the HTTP API of Email Service", "Accounts on PostgreSQL (#168)");
  }
  if (database === undefined) {
    throw new Error("The database of this test file is not ready.");
  }
  // Another process of the server, over the same database, with other settings.
  const other = await startServer({
    databaseUrl: databaseUrl(database),
    poolSize: 2,
    port: 0,
    host: "127.0.0.1",
    settings: { ...settings, ...variables },
  });
  try {
    return await overTheTunnel(other.port, new Request(input, init));
  } finally {
    await other.stop();
  }
}

export function sentEmails(): ReadonlyArray<Email> {
  return captured;
}

/** The server has no jobs yet: they come with Tasks and jobs on PostgreSQL (#171). */
export async function runDue(): Promise<void> {}

// States that no operation of the API creates yet: the account store has not moved.

export function joinWorkspace(
  _owner: Owner,
  _workspaceId: string,
  _role?: WorkspaceRole,
): Promise<void> {
  return Promise.reject(notYet("A membership of a Workspace", "Accounts on PostgreSQL (#168)"));
}

export function leaveWorkspace(_owner: Owner, _workspaceId: string): Promise<void> {
  return Promise.reject(notYet("A membership of a Workspace", "Accounts on PostgreSQL (#168)"));
}

export function joinWorkspaceAcrossRegions(
  _owner: Owner,
  _workspace: { readonly id: string; readonly slug: string; readonly name: string },
  _project: { readonly id: string; readonly slug: string; readonly region: Region },
): Promise<void> {
  return Promise.reject(notYet("A membership of a Workspace", "Accounts on PostgreSQL (#168)"));
}

// What the API sends out.

export function accept(_response: Response): Socket {
  throw notYet("The WebSocket of `wait`", "the wait on PostgreSQL (#172)");
}

// The life of a test file and of each test.

/** Copies the template into a database of this test file, starts the server over it. */
export async function prepare(): Promise<void> {
  database = databaseName("file");
  await copyDatabase(inject("templateDatabase"), database);
  server = await startServer({
    databaseUrl: databaseUrl(database),
    poolSize: 4,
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
  await server?.stop();
  server = undefined;
  if (database !== undefined) {
    await dropDatabase(database);
    database = undefined;
  }
}
