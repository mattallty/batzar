/**
 * An answer of the API that a page cannot show anything of: an error the page does not expect, or
 * a refusal for too many calls. Thrown while the page is rendered, it leads to `src/pages/500.astro`,
 * which tells the two apart.
 */
export class ApiFailure extends Error {
  readonly status: number;
  /** After how many seconds the API takes calls again, when it refused for too many. */
  readonly retryAfter: number | undefined;

  /** `call` is the method and the path asked, such as `GET /auth/session`. */
  constructor(response: Response, call: string) {
    super(`The API answered ${response.status} to ${call}.`);
    this.name = "ApiFailure";
    this.status = response.status;
    this.retryAfter = response.status === 429 ? secondsToWait(response) : undefined;
  }
}

/** The seconds of `Retry-After`, or a minute, the window of the API's limits, without it. */
function secondsToWait(response: Response): number {
  const seconds = Number(response.headers.get("retry-after") ?? "");
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60;
}

/**
 * After how many seconds to load the page again, when `error`, which stopped its rendering, is the
 * API's refusal of too many calls.
 */
export function retryAfterOf(error: unknown): number | undefined {
  return typeof error === "object" &&
    error !== null &&
    "retryAfter" in error &&
    typeof error.retryAfter === "number"
    ? error.retryAfter
    : undefined;
}
