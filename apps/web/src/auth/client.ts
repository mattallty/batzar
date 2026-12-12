/**
 * Calls to the sign-in operations of the API, from the browser. They go to `/auth/*` on the
 * website's own origin, which the Worker forwards to the API, so the session cookie is the
 * website's (ADR-0012).
 */

export type Answer = { ok: true; body: unknown } | { ok: false; status: number; message: string };

/** The message of a failure, from the API's `{code, message, hint}` or from Better Auth. */
function messageOf(status: number, body: unknown): string {
  if (
    typeof body === "object" &&
    body !== null &&
    "message" in body &&
    typeof body.message === "string" &&
    body.message !== ""
  ) {
    const hint = "hint" in body && typeof body.hint === "string" ? ` ${body.hint}` : "";
    return `${body.message}${hint}`;
  }
  if (status === 429) {
    return "Too many attempts. Wait a minute, then try again.";
  }
  return "Something went wrong. Try again.";
}

/** Sends a request to a sign-in operation; a body makes it a POST of JSON, unless `method` says otherwise. */
export async function call(
  path: string,
  body?: unknown,
  method: "GET" | "POST" | "DELETE" = body === undefined ? "GET" : "POST",
): Promise<Answer> {
  let response: Response;
  try {
    response = await fetch(
      path,
      body === undefined
        ? { method, headers: { accept: "application/json" } }
        : {
            method,
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
  } catch {
    return { ok: false, status: 0, message: "The network failed. Check the connection." };
  }
  const parsed: unknown = await response.json().catch(() => null);
  return response.ok
    ? { ok: true, body: parsed }
    : { ok: false, status: response.status, message: messageOf(response.status, parsed) };
}

/** Whether a value has the `challenge` that WebAuthn options always carry. */
export function hasChallenge<T extends { challenge: string }>(value: unknown): value is T {
  return (
    typeof value === "object" &&
    value !== null &&
    "challenge" in value &&
    typeof value.challenge === "string"
  );
}

/** The message to show when a WebAuthn ceremony fails in the browser. */
export function ceremonyFailure(error: unknown): string {
  if (error instanceof Error && error.name === "NotAllowedError") {
    return "The passkey prompt was closed or timed out.";
  }
  if (error instanceof Error && error.name === "InvalidStateError") {
    return "This device already holds a passkey for this account.";
  }
  return "The passkey could not be used on this device.";
}

/**
 * Makes a change, then reloads the page, which reads what changed again on the server. Answers the
 * message of a refusal, or `undefined` once the page is on its way.
 */
export async function change(path: string, body: unknown): Promise<string | undefined> {
  const answer = await call(path, body);
  if (!answer.ok) {
    return answer.message;
  }
  window.location.reload();
  return undefined;
}
