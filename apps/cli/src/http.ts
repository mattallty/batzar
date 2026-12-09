// The calls of the CLI to the API: every one has the same delay, and a call that gets no answer fails
// in the error shape of the API.
import { failure, parseJson, RefusedError } from "./output.ts";
import type { Failure, Json } from "./output.ts";

/** How long a call may take. */
export const CALL_TIMEOUT_MS = 15_000;

/** The header that names the Session of a call. */
export const SESSION_HEADER = "Batzar-Session";

/** The header that makes a write idempotent: the API answers a replay with the first result. */
export const IDEMPOTENCY_HEADER = "idempotency-key";

export interface Call {
  readonly method: string;
  readonly url: string;
  readonly token?: string | undefined;
  readonly session?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  /** A JSON body. */
  readonly json?: unknown;
  /** A form body, as the token endpoint takes it. */
  readonly form?: Readonly<Record<string, string>>;
}

/** What the API answered: its status, and its body as sent. */
export interface Answer {
  readonly status: number;
  readonly text: string;
  /** The body as JSON, when it is. */
  readonly body: Json | undefined;
}

/** A call that got no answer: `api_timeout` when the API did not answer within the CLI's delay, which
 * exits as a timeout, `api_unreachable` otherwise. */
export function unreachable(url: string, timedOut: boolean): Failure {
  if (timedOut) {
    return failure(
      "api_timeout",
      `The API did not answer in time: error sending request for url (${url}): operation timed out.`,
      "Try again in a moment; a write sent with the same idempotency key is not made twice.",
    );
  }
  return failure(
    "api_unreachable",
    `The API could not be reached: error sending request for url (${url}).`,
    "Check the network and the address given with --api-url or BATZAR_API_URL, then try again.",
  );
}

/** A header value must be visible ASCII, or the call cannot carry it. */
function headerValue(value: string, refusal: () => Failure): string {
  if (!/^[\t\u0020-\u007e]*$/.test(value)) {
    throw new RefusedError(refusal());
  }
  return value;
}

/** Sends a call and reads its answer. Throws {@link RefusedError} when no answer came. */
export async function send(call: Call): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (call.idempotencyKey !== undefined) {
    headers[IDEMPOTENCY_HEADER] = headerValue(call.idempotencyKey, () =>
      failure(
        "invalid_idempotency_key",
        "The idempotency key cannot be sent: failed to parse header value.",
        "Give a key of visible ASCII characters with --idempotency-key.",
      ),
    );
  }
  if (call.session !== undefined) {
    headers[SESSION_HEADER] = headerValue(call.session, () =>
      failure(
        "session_unavailable",
        "The kept Session cannot be sent: failed to parse header value.",
        "Run `batzar session open` to open a new one.",
      ),
    );
  }
  if (call.token !== undefined) {
    headers.authorization = headerValue(`Bearer ${call.token}`, () =>
      failure(
        "credentials_unavailable",
        "The kept access token cannot be sent: failed to parse header value.",
        "Run `batzar auth register` to register again.",
      ),
    );
  }
  let body: string | undefined;
  if (call.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(call.json);
  } else if (call.form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(call.form).toString();
  }
  let response: Response;
  let text: string;
  try {
    response = await fetch(call.url, {
      method: call.method,
      headers,
      body,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    const timedOut =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new RefusedError(unreachable(call.url, timedOut));
  }
  let parsed: Json | undefined;
  try {
    parsed = parseJson(text);
  } catch {
    parsed = undefined;
  }
  return { status: response.status, text, body: parsed };
}

/** A status as Rust's `http::StatusCode` shows it: `404 Not Found`. */
export function statusText(status: number): string {
  const reasons = new Map<number, string>([
    [200, "OK"],
    [201, "Created"],
    [202, "Accepted"],
    [204, "No Content"],
    [301, "Moved Permanently"],
    [302, "Found"],
    [400, "Bad Request"],
    [401, "Unauthorized"],
    [403, "Forbidden"],
    [404, "Not Found"],
    [405, "Method Not Allowed"],
    [409, "Conflict"],
    [410, "Gone"],
    [413, "Payload Too Large"],
    [415, "Unsupported Media Type"],
    [418, "I'm a teapot"],
    [422, "Unprocessable Entity"],
    [426, "Upgrade Required"],
    [429, "Too Many Requests"],
    [500, "Internal Server Error"],
    [502, "Bad Gateway"],
    [503, "Service Unavailable"],
    [504, "Gateway Timeout"],
  ]);
  const reason = reasons.get(status);
  return reason === undefined ? `${status}` : `${status} ${reason}`;
}

/** A 64-bit number in 16 hexadecimal digits. */
function hex(value: bigint): string {
  return value.toString(16).padStart(16, "0");
}

/** A key for the writes of this execution, new each time the CLI runs, so that the CLI's own retries
 * (a renewed token, a replaced Session) never write twice. */
export function freshIdempotencyKey(): string {
  const nanos = process.hrtime.bigint() + BigInt(Date.now()) * 1_000_000n;
  const random = crypto.getRandomValues(new BigUint64Array(2));
  return `cli-${nanos.toString(16)}-${hex(random[0] ?? 0n)}${hex(random[1] ?? 0n)}`;
}
