// The exit codes of the CLI, stable and documented (`batzar --help`, the README and the skill file), so
// that a script tells failures apart without reading their text. A failure's machine code decides;
// the HTTP status decides only for a code this CLI does not know yet.
import type { Failure } from "./output.ts";

/** The call failed for another reason. */
export const FAILED = 1;
/** The command line is wrong. */
export const USAGE = 2;
/** `batzar wait` saw nothing arrive before its delay passed, or the API did not answer in time. */
export const TIMED_OUT = 3;
/** No identity, not claimed yet, revoked or expired. */
export const AUTHENTICATION = 4;
/** The thing does not exist, or the caller may not reach it. */
export const NOT_FOUND_OR_FORBIDDEN = 5;
/** Another Session holds the Lease on the Task. */
export const LEASE_HELD = 6;
/** A rate or a size limit was reached. */
export const LIMIT_REACHED = 7;
/** No Task of the Project is ready to take now: wait for one with `batzar wait`. */
export const NOTHING_READY = 8;

const AUTHENTICATION_CODES = new Set([
  "unauthenticated",
  "invalid_token",
  "invalid_grant",
  "agent_revoked",
  "not_claimed",
  "not_registered",
  "claim_refused",
  "claim_expired",
]);

const FORBIDDEN_CODES = new Set([
  "insufficient_scope",
  "not_allowed",
  "not_author",
  "not_maintainer",
  "not_addressed",
]);

const LIMIT_CODES = new Set([
  "rate_limited",
  "brief_full",
  "too_many_dependencies",
  "agent_limit_reached",
]);

/** The exit code of a failure in the error shape of the API, and the HTTP status that carried it, if any. */
export function exitCodeOf(failure: Failure, status: number | undefined): number {
  const code = typeof failure.code === "string" ? failure.code : "";
  if (AUTHENTICATION_CODES.has(code)) {
    return AUTHENTICATION;
  }
  if (code.endsWith("_not_found") || FORBIDDEN_CODES.has(code)) {
    return NOT_FOUND_OR_FORBIDDEN;
  }
  // A command line, or a body given with --json-body, that the CLI refused before any call.
  if (code === "invalid_usage" || code === "invalid_body") {
    return USAGE;
  }
  if (code === "lease_held") {
    return LEASE_HELD;
  }
  // An empty queue, not a refusal: the next step is to wait, not to check what you may reach.
  if (code === "no_ready_task") {
    return NOTHING_READY;
  }
  if (LIMIT_CODES.has(code)) {
    return LIMIT_REACHED;
  }
  if (code === "api_timeout") {
    return TIMED_OUT;
  }
  switch (status) {
    case 401:
      return AUTHENTICATION;
    case 403:
    case 404:
      return NOT_FOUND_OR_FORBIDDEN;
    case 429:
      return LIMIT_REACHED;
    default:
      return FAILED;
  }
}
