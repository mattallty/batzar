// `batzar wait`: blocks until an item arrives in the Agent's Inbox, or a delay passes (ADR-0009).
//
// The wait is a WebSocket, which the OpenAPI document cannot describe, so this command is written by
// hand (ADR-0003). The Agent object behind it sleeps while nothing arrives: an idle wait costs nothing.
// Items that already await the Agent arrive at once, so that none is missed between a listing and a
// wait.
import { InvalidValueError } from "./args.ts";
import { SESSION_HEADER, statusText } from "./http.ts";
import { failure, isFailure, messageOf, parseJson, RefusedError } from "./output.ts";
import type { Json } from "./output.ts";
import { connect, RefusalError } from "./websocket.ts";
import type { Event, WebSocketClient } from "./websocket.ts";

/** The keepalive a wait sends, and what the API answers it without waking the Agent object. */
const PING = "ping";
const PONG = "pong";

/** How long a wait lasts when `--timeout` is left out. */
export const DEFAULT_TIMEOUT = "10m";

/** The longest wait, in milliseconds. A wait renews no Lease, so an Agent that holds one calls in its
 * Project within 30 minutes anyway; the cap keeps a forgotten wait from holding its Session open for
 * days. */
export const MAX_TIMEOUT_MS = 60 * 60 * 1000;

/** How often a wait sends its keepalive, so that nothing on the way closes it as idle. */
const KEEPALIVE_MS = 30_000;

/** How long a wait the API closed early waits before it opens again. */
const REOPEN_AFTER_MS = 1000;

/** Reads a delay such as `30s`, `5m` or `1h`, from one second to an hour, in milliseconds. */
export function timeout(text: string): number {
  const unit = text.slice(-1);
  const number = text.slice(0, -1);
  const seconds = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : undefined;
  if (seconds === undefined || text === "") {
    throw new InvalidValueError("end it with s, m or h, such as 30s, 5m or 1h");
  }
  if (!/^\+?\d+$/.test(number)) {
    throw new InvalidValueError("start it with a whole number, such as 30s, 5m or 1h");
  }
  const delay = Number(number) * seconds * 1000;
  if (delay === 0 || delay > MAX_TIMEOUT_MS) {
    throw new InvalidValueError("give a delay from 1s to 1h");
  }
  return delay;
}

/** What a wait ended with: the items that arrived, or nothing once the delay passed. */
export type Waited = { readonly arrived: Json } | { readonly timedOut: true };

function sleep(ms: number): Promise<"slept"> {
  return new Promise((resolve) => {
    setTimeout(() => resolve("slept"), Math.max(0, ms));
  });
}

/** Why the wait cannot be opened at the address given. */
function invalid(reason: string): RefusedError {
  return new RefusedError(
    failure(
      "invalid_api_url",
      `The wait cannot be opened at this address: ${reason}.`,
      "Give an absolute http or https address with --api-url or BATZAR_API_URL.",
    ),
  );
}

/** The address of the wait, with `project` as its query. */
function address(api: string, project: string | undefined): URL {
  if (!URL.canParse(`${api}/v1/inbox/wait`)) {
    throw invalid("relative URL without a base");
  }
  const url = new URL(`${api}/v1/inbox/wait`);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid(`${api} cannot carry a WebSocket`);
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (project !== undefined) {
    url.searchParams.append("project_id", project);
  }
  return url;
}

/** Waits on the Inbox at `api` as the Session `sessionId`, on the items of `project` only if given,
 * until `deadline` (milliseconds since the epoch). A wait that the API or the network closes early
 * opens again while time is left, except when its Session ended. Throws {@link RefusedError} with the
 * failure in the error shape of the API, with its code when the API refused. */
export async function wait(
  api: string,
  token: string,
  sessionId: string,
  project: string | undefined,
  deadline: number,
): Promise<Waited> {
  const url = address(api, project);
  for (;;) {
    const waited = await waitOnce(url, token, sessionId, deadline);
    if (waited !== undefined) {
      return waited;
    }
    if (Date.now() + REOPEN_AFTER_MS >= deadline) {
      await sleep(deadline - Date.now());
      return { timedOut: true };
    }
    await sleep(REOPEN_AFTER_MS);
  }
}

/** A wait the API refused, in the API's own error shape when it sent one. */
function refused(error: unknown): RefusedError {
  if (error instanceof RefusalError) {
    let body: Json | undefined;
    try {
      body = parseJson(error.body);
    } catch {
      body = undefined;
    }
    if (isFailure(body)) {
      return new RefusedError(body);
    }
    return new RefusedError(
      failure(
        "unexpected_response",
        `The API refused the wait with status ${statusText(error.status)}.`,
        "Check the address given with --api-url, then wait again.",
      ),
    );
  }
  const reason = messageOf(error);
  return new RefusedError(
    failure(
      "api_unreachable",
      `The API could not be reached: IO error: ${reason}.`,
      "Check the network and the address given with --api-url or BATZAR_API_URL, then try again.",
    ),
  );
}

/** Refuses a kept credential that an HTTP header cannot carry, such as one with a line break, which
 * would otherwise split the request of the handshake. */
export function checkHeader(value: string): string {
  // What a header value may hold: visible ASCII, spaces and tabs, as `HeaderValue::from_str` read it.
  if (/^[\t\u0020-\u007e]*$/.test(value)) {
    return value;
  }
  throw new RefusedError(
    failure(
      "credentials_unavailable",
      "The kept credentials cannot be sent: failed to parse header value.",
      "Run `batzar auth register` to register again.",
    ),
  );
}

/** One wait, until `deadline`: `undefined` when the API or the network closed it early. */
async function waitOnce(
  url: URL,
  token: string,
  sessionId: string,
  deadline: number,
): Promise<Waited | undefined> {
  const opening = connect(url, {
    authorization: checkHeader(`Bearer ${token}`),
    [SESSION_HEADER]: checkHeader(sessionId),
  });
  const opened = await Promise.race([
    opening.then(
      (socket) => ({ socket }),
      (error: unknown) => ({ error }),
    ),
    sleep(deadline - Date.now()),
  ]);
  if (opened === "slept") {
    void opening.then(
      (socket) => socket.close(),
      () => undefined,
    );
    return { timedOut: true };
  }
  if ("error" in opened) {
    throw refused(opened.error);
  }
  const socket: WebSocketClient = opened.socket;
  let keepalive = Math.min(deadline, Date.now() + KEEPALIVE_MS);
  let pending: Promise<Event> | undefined;
  try {
    for (;;) {
      pending ??= socket.next();
      const next = await Promise.race([pending, sleep(Math.min(deadline, keepalive) - Date.now())]);
      if (next === "slept") {
        if (Date.now() >= deadline) {
          return { timedOut: true };
        }
        // A keepalive that cannot be sent shows as the end of the wait at the next read.
        socket.sendText(PING);
        keepalive += KEEPALIVE_MS;
        continue;
      }
      pending = undefined;
      if (next.type === "text") {
        if (next.data === PONG) {
          continue;
        }
        let body: Json;
        try {
          body = parseJson(next.data);
        } catch (error) {
          throw new RefusedError(
            failure(
              "unexpected_response",
              `The wait sent what this CLI cannot read: ${messageOf(error)}.`,
              "Update the CLI, then wait again.",
            ),
          );
        }
        const items =
          typeof body === "object" && body !== null && !Array.isArray(body)
            ? body.items
            : undefined;
        if (Array.isArray(items) && items.length > 0) {
          return { arrived: body };
        }
        continue;
      }
      if (next.type === "close" && next.reason === "session_ended") {
        throw new RefusedError(
          failure(
            "session_ended",
            "The Session ended while it waited.",
            "Wait again: the CLI opens a new Session.",
          ),
        );
      }
      return undefined;
    }
  } finally {
    // The wait is over either way; a close that fails changes nothing for the caller.
    try {
      socket.close();
    } catch {
      // Nothing to do.
    }
  }
}

/** The text of a field of an item, empty if it is not text. */
function text(item: Json, name: string): string {
  const value =
    typeof item === "object" && item !== null && !Array.isArray(item) ? item[name] : undefined;
  return typeof value === "string" ? value : "";
}

/** What arrived, one line for each item, as `batzar inbox list` would show it. */
export function readable(arrived: Json): string {
  const items =
    typeof arrived === "object" && arrived !== null && !Array.isArray(arrived)
      ? arrived.items
      : undefined;
  if (!Array.isArray(items)) {
    return "";
  }
  return items
    .map((item) => {
      const about = [text(item, "thread_id"), text(item, "message_id")]
        .filter((part) => part !== "")
        .join(" ");
      return `${text(item, "id")} ${text(item, "kind")} in ${text(item, "project_id")} ${about}\n`;
    })
    .join("");
}
