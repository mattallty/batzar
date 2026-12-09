// The Session of this execution, opened and kept for the Agent (ADR-0007, ADR-0013).
//
// Every call of an Agent names its Session in the `Batzar-Session` header. The CLI opens one at the
// first command, keeps it in a slot of the sessions file, and opens a new one when the API says the
// kept one has ended. Two executions of the same Agent on one machine keep two Sessions by naming two
// slots, with `--session` or `BATZAR_SESSION`.
import { InvalidValueError } from "./args.ts";
import type { Store } from "./auth.ts";
import { send, statusText } from "./http.ts";
import { failure, isFailure, RefusedError } from "./output.ts";
import type { Json } from "./output.ts";

/** Names the slot of this execution's Session, as `--session` does. */
export const VARIABLE = "BATZAR_SESSION";

/** The slot used when neither `--session` nor `BATZAR_SESSION` names one. */
export const DEFAULT_SLOT = "default";

/** The error codes by which the API refuses the Session a call names, or the lack of one. */
export function isRefusal(code: string): boolean {
  return code === "session_required" || code === "session_ended";
}

/** Checks a slot name: letters, digits, `.`, `_` and `-`, 64 at most, as a file name would. */
export function slotName(name: string): string {
  if (name.length > 0 && name.length <= 64 && /^[A-Za-z0-9._-]+$/.test(name)) {
    return name;
  }
  throw new InvalidValueError("use letters, digits, '.', '_' and '-', 64 at most");
}

/** Opens a new Session and keeps it in `slot`. Returns the API's answer. With `idempotencyKey`, a
 * retry of the same opening returns the Session the first one opened. */
export async function open(
  store: Store,
  api: string,
  token: string,
  slot: string,
  idempotencyKey?: string,
): Promise<{ [key: string]: Json }> {
  const answer = await send({ method: "POST", url: `${api}/v1/sessions`, token, idempotencyKey });
  const body = answer.body;
  const object =
    typeof body === "object" && body !== null && !Array.isArray(body) ? body : undefined;
  const id = object?.id;
  if (
    answer.status >= 200 &&
    answer.status < 300 &&
    typeof id === "string" &&
    object !== undefined
  ) {
    store.putSession(api, slot, id);
    return object;
  }
  if (isFailure(object)) {
    throw new RefusedError(object);
  }
  throw new RefusedError(
    failure(
      "unexpected_response",
      `The API answered ${statusText(answer.status)} to the opening of a Session, which the CLI does not expect.`,
      "Check that --api-url points at the Batzar API, and update the CLI.",
    ),
  );
}

/** The Session kept in `slot`, or a new one opened for it. */
export async function current(
  store: Store,
  api: string,
  token: string,
  slot: string,
): Promise<string> {
  const kept = store.session(api, slot);
  if (kept !== undefined) {
    return kept;
  }
  const opened = await open(store, api, token, slot);
  return typeof opened.id === "string" ? opened.id : "";
}
