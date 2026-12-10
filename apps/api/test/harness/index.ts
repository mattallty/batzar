import { regions } from "../../src/regions.ts";
import type { Region } from "../../src/regions.ts";
import { now, shiftBy, stop } from "../../src/server/clock.ts";
import { windowMs } from "../../src/server/rate-limits.ts";
import {
  accept as acceptSocket,
  answer,
  captureLog as captureApiLog,
  inOneLimitWindow,
  joinWorkspace,
  joinWorkspaceAcrossRegions,
  leaveWorkspace,
  openRegions as backendRegions,
  runDue,
  send as sendRequest,
  sendWith as sendRequestWith,
  sentEmails,
  setting as settingOf,
  turnstile as turnstileKeys,
} from "./node/runtime.ts";
import { answerNames as answerNamesOf, metadataConnections as connectionsOf } from "./internet.ts";
import type { Email } from "./backend.ts";

// The harness: how the API tests reach the API, move its clock and read what it sent out. It is
// the only code of those tests that knows where the API runs: the server on Node.js with
// PostgreSQL (ADR-0022), which ./node/runtime.ts starts. A test imports this module, never the
// runtime.

export type { Connection, NameAnswer } from "./internet.ts";
export type {
  Answer,
  Email,
  Network,
  Owner,
  SettingName,
  Settings,
  Socket,
  WorkspaceRole,
} from "./backend.ts";

/**
 * Sends a request to the API, as the network delivers it, from where `network` says the caller
 * is, if it says.
 */
export const send = sendRequest;

/**
 * The Regions the API opens: the EU alone on the server (ADR-0022). A request that names another
 * is refused with `region_not_open`.
 */
export const openRegions = backendRegions;

/** Whether both Regions are open: a test of what crosses them runs only then, with `test.runIf`. */
export const bothRegionsOpen = regions.every((region) => openRegions.includes(region));

/**
 * The last open Region: the US where both are open, the EU on the server. A test that puts
 * something in another Region than the EU where it can names this one.
 */
export const secondRegion: Region = openRegions.at(-1) ?? "eu";

/** Sends a request to the API run with other settings of its deployment, such as a lower cap. */
export const sendWith = sendRequestWith;

/** A setting the API runs with, such as the site key of Turnstile or a Region's signing key. */
export const setting = settingOf;

/** Takes the WebSocket out of the API's answer to an upgrade, such as the one of `wait`. */
export const accept = acceptSocket;

/** The lines the API writes to its log from now until the test ends. */
export const captureLog = captureApiLog;

/** The emails the API sent to `address`, oldest first. */
export function emailsTo(address: string): ReadonlyArray<Email> {
  return sentEmails().filter((email) => email.to === address);
}

/**
 * Answers the requests the API sends out to the Internet, such as a DNS query or a document of
 * a client, in place of the hosts they name, until the test ends: `handler` returns a response,
 * or `undefined` for the request to go on. Requests that no handler takes reach Turnstile's
 * stand-in, then the Internet.
 */
export const answerFromTheInternet = answer;

/**
 * Answers the names the API resolves before it fetches a client's metadata, until the test ends:
 * `handler` gives the addresses of a name, or `undefined` for the next handler. A name no handler
 * knows does not exist. The fetch itself is answered by `answerFromTheInternet`.
 */
export const answerNames = answerNamesOf;

/**
 * The connections the API opened to fetch clients' metadata since the test began: the URL, and
 * the addresses it connected to, which it checked once and never resolved again.
 */
export const metadataConnections = connectionsOf;

/**
 * Turnstile, answered by the harness in place of Cloudflare: the token `human` passes, from the
 * website; `elsewhere` passes, from another site; the secret key `downSecret` makes Cloudflare
 * fail; `realSecret` is a secret key Cloudflare knows, which is not one of its test keys.
 */
export const turnstile = turnstileKeys;

/**
 * The time the API reads. It runs as the real clock does, and only a test moves it, forward: it
 * never goes back, so each test starts where the last test of its file left it. What comes due
 * runs once the clock has moved, at its new time, as after a pause of the server: its jobs and its
 * purges. A Lease past its end when its job runs lapses without the warning it was due first.
 */
export const clock = {
  /** The time the API reads now, in milliseconds since the epoch. */
  now,

  /**
   * Holds the clock still, so that times can be checked to the millisecond, until the test ends;
   * `advance` moves it and keeps it still.
   */
  stop,

  /** Moves the clock `ms` forward, then runs what came due on the way, at the new time. */
  async advance(ms: number): Promise<void> {
    shiftBy(ms);
    await runDue();
  },

  /**
   * Runs what is due at the clock's time without moving it, such as what a write left for the
   * Inboxes to receive.
   */
  runDue,
};

/**
 * Runs `observe`, which calls the API past one of its rate limits, inside one window of that limit,
 * and gives back what it saw: the test checks it once `observe` is done. The clock stops, then
 * moves a minute on, so that every window opened before has ended. The server's limiters count on
 * that clock: nothing a test sent before counts and no window rolls over. `observe` still calls
 * from keys of its own: network addresses, email addresses and access tokens that nothing else
 * sends from.
 */
export async function withinOneLimitWindow<T>(observe: () => Promise<T>): Promise<T> {
  stop();
  await clock.advance(windowMs);
  return inOneLimitWindow(observe);
}

/**
 * States that no operation of the API creates yet, written where the API keeps them. Each goes
 * once the API has the operation: until then, a test reaches these states only here.
 */
export const seed = {
  /**
   * Makes `owner` a Member of the Workspace with `role`, as an accepted invitation does (#94): a
   * shortcut for the tests that are not about invitations, and the only way to an `admin` or an
   * `owner` beside the creator until roles can be changed.
   */
  joinWorkspace,

  /**
   * Takes `owner` out of the Workspace without the API's departure (#95), and has its Projects
   * re-check their Tasks in review as a departure does: for the tests that are not about it.
   */
  leaveWorkspace,

  /**
   * Lets `owner`, whose Home Region is not the Workspace's, reach `project` of the Workspace, as
   * Workspaces that span Regions will.
   */
  joinWorkspaceAcrossRegions,
};
