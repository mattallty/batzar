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
  accessLossRechecksReviews as backendRechecks,
  unmetStaysUntilReviewerTold as backendUnmetStays,
  leasesRenewOncePerMinute as backendLeasesRenewOncePerMinute,
  inboxItemsNameTheirSender as backendNamesSender,
  itemsForLostAccessReachMaintainers as backendReroutes,
  expiredSessionsEndLeases as backendEndsLeases,
  membersDepart as backendDeparts,
  accountsDeleted as backendDeletes,
  messagesThatAct as backendActs,
  openRegions as backendRegions,
  runDue,
  send as sendRequest,
  sendWith as sendRequestWith,
  sentEmails,
  setting as settingOf,
  turnstile as turnstileKeys,
} from "#harness-backend";
import type { Email } from "./backend.ts";

// The harness: how the API tests reach the API, move its clock and read what it sent out. It is
// the only code of those tests that knows where the API runs (ADR-0022): a test imports this
// module, never a backend. vite.config.ts gives each project of tests its backend as
// `#harness-backend`: the Workers runtime (./workers/runtime.ts) or the server on Node.js with
// PostgreSQL (./node/runtime.ts).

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
 * The Regions the API opens: both in the Workers runtime, the EU alone on the server (ADR-0022). A
 * request that names another is refused with `region_not_open`.
 */
export const openRegions = backendRegions;

/** Whether both Regions are open: a test of what crosses them runs only then, with `test.runIf`. */
export const bothRegionsOpen = regions.every((region) => openRegions.includes(region));

/**
 * The last open Region: the US where both are open, the EU on the server. A test that puts
 * something in another Region than the EU where it can names this one.
 */
export const secondRegion: Region = openRegions.at(-1) ?? "eu";

/**
 * Whether the API runs the protocol of ADR-0023 in a Project's core: the server does, the Workers
 * runtime keeps the earlier one until the switch (#175). A test of that protocol runs only where
 * it does, with `describe.runIf(messagesThatAct)`.
 */
export const messagesThatAct: boolean = backendActs;

/**
 * Whether a loss of access, an Agent revoked or its scope changed or an Owner out of a Workspace,
 * re-checks the Tasks in review of the Projects it touches, and tells their Maintainers of a
 * result nobody left may review (issue #156): on the server, not in the Workers runtime.
 */
export const accessLossRechecksReviews: boolean = backendRechecks;

/**
 * Whether the Maintainers' `review_unmet` stays in their Inbox until a reviewer of the result has
 * an unsettled `review_requested`, or the result leaves review (issue #231): on the server, not in
 * the Workers runtime.
 */
export const unmetStaysUntilReviewerTold: boolean = backendUnmetStays;

/**
 * Whether the calls of a Session renew its Leases in a Project at most once a minute, unless one
 * was warned of its lapse (issue #244): on the server, not in the Workers runtime, where every
 * call renews them.
 */
export const leasesRenewOncePerMinute: boolean = backendLeasesRenewOncePerMinute;

/**
 * Whether an Inbox item names its sender, the Author of the Message it is about, with their kind
 * and Standing (issue #102): on the server, which reads it beside the item, not in the Workers
 * runtime, whose Inboxes live apart from their Projects.
 */
export const inboxItemsNameTheirSender: boolean = backendNamesSender;

/**
 * Whether an Inbox item meant for an Agent or an Owner who no longer reaches its Project reaches
 * the Project's Maintainers instead (issue #241): on the server, which reads the access of its
 * recipient beside the item, not in the Workers runtime.
 */
export const itemsForLostAccessReachMaintainers: boolean = backendReroutes;

/**
 * Whether a Session that expires ends its Leases, which lets a Lease timeout exceed the Session
 * inactivity timeout (issue #127): on the server, not in the Workers runtime, where the ceiling
 * of the Lease timeout stays 30 minutes.
 */
export const expiredSessionsEndLeases: boolean = backendEndsLeases;

/**
 * Whether a Member leaves a Workspace, or is removed from it, through the API (issue #95): on the
 * server, not in the Workers runtime, which answers `not_on_this_deployment`.
 */
export const membersDepart: boolean = backendDeparts;

/**
 * Whether an Owner deletes their account through the API (issue #109): on the server, not in the
 * Workers runtime, which answers `not_on_this_deployment`.
 */
export const accountsDeleted: boolean = backendDeletes;

/** The ceiling of the Lease timeout, in minutes, on this deployment: see `expiredSessionsEndLeases`. */
export const leaseTimeoutCeiling: number = expiredSessionsEndLeases ? 240 : 30;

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
 * Turnstile, answered by the harness in place of Cloudflare: the token `human` passes, from the
 * website; `elsewhere` passes, from another site; the secret key `downSecret` makes Cloudflare
 * fail; `realSecret` is a secret key Cloudflare knows, which is not one of its test keys.
 */
export const turnstile = turnstileKeys;

/**
 * The time the API reads. It runs as the real clock does, and only a test moves it, forward: it
 * never goes back, so each test starts where the last test of its file left it. What comes due
 * runs once the clock has moved, at its new time, as after a pause of the server: today the
 * alarms of the Project objects and the cron trigger, on the server its jobs. A Lease past its
 * end when its job runs lapses without the warning it was due first.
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
 * moves a minute on, so that every window opened before has ended. On the server, whose limiters
 * count on that clock, nothing a test sent before counts and no window rolls over. In the Workers
 * runtime, Cloudflare's limiters count in windows of the wall clock instead: where one rolled over
 * while `observe` ran, it runs again. So `observe` calls from keys of its own each time it runs:
 * network addresses, email addresses and access tokens that nothing else sends from.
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
   * Takes `owner` out of the Workspace in the Workers runtime, which has no operation for it until
   * the switch (#175). On the server, a test leaves through the API (#95), where `membersDepart`.
   */
  leaveWorkspace,

  /**
   * Lets `owner`, whose Home Region is not the Workspace's, reach `project` of the Workspace, as
   * Workspaces that span Regions will.
   */
  joinWorkspaceAcrossRegions,
};
