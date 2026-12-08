/**
 * The limits of one run of `execute`, in code mode (ADR-0017). Each one stops the run with an error
 * of its own, which names it. The memory of the sandbox is the Workers isolate's, 128 MB, which no
 * binding lowers.
 */

import type { ApiError } from "../../errors.ts";

export const codeLimits = {
  /** Bytes of UTF-8 in the code of one run. */
  codeBytes: 64 * 1024,
  /** Milliseconds of CPU time, enforced by the Worker Loader in a deployed Worker. */
  cpuMs: 1000,
  /** Milliseconds a run may last, waiting on the API included. */
  timeMs: 30_000,
  /** Calls to the API one run may make. */
  apiCalls: 50,
  /** Bytes of UTF-8 in the JSON of what the code returns. */
  resultBytes: 64 * 1024,
} as const;

/**
 * The time limit in force: `timeMs`, unless the binding `CODE_MODE_TIME_LIMIT_MS` lowers it, for
 * the tests only (src/env.d.ts). The description of `execute` states the limit in force.
 */
export function timeLimitMs(env: Pick<Cloudflare.Env, "CODE_MODE_TIME_LIMIT_MS">): number {
  const lowered = Number(env.CODE_MODE_TIME_LIMIT_MS);
  return Number.isInteger(lowered) && lowered > 0
    ? Math.min(lowered, codeLimits.timeMs)
    : codeLimits.timeMs;
}

export type CodeLimit = "code" | "cpu" | "time" | "api_calls" | "result" | "memory" | "runtime";

const kib = (bytes: number) => `${String(bytes / 1024)} KiB`;

/** The error of a run stopped by `limit`. */
export function limitReached(limit: CodeLimit, timeMs: number = codeLimits.timeMs): ApiError {
  switch (limit) {
    case "code":
      return {
        code: "code_too_large",
        message: `The code is longer than ${kib(codeLimits.codeBytes)}.`,
        hint: "Send shorter code, or split the work over several calls of execute.",
      };
    case "cpu":
      return {
        code: "cpu_limit_reached",
        message: `The code ran past its ${String(codeLimits.cpuMs)} ms of CPU time and was stopped.`,
        hint: "Do less computing in the code: let the API filter and page what you read.",
      };
    case "time":
      return {
        code: "time_limit_reached",
        message: `The code ran past ${String(timeMs / 1000)} seconds and was stopped.`,
        hint: "Writes the code had already sent may have landed: read before writing again, and give each write an `idempotency_key` so that sending it again does it once. Split the work over several calls of execute.",
      };
    case "api_calls":
      return {
        code: "api_call_limit_reached",
        message: `The code made more than ${String(codeLimits.apiCalls)} calls to the API and was stopped.`,
        hint: "Split the work over several calls of execute.",
      };
    case "result":
      return {
        code: "result_too_large",
        message: `What the code returned is longer than ${kib(codeLimits.resultBytes)} as JSON.`,
        hint: "Return only what you need: pick fields, count, or page.",
      };
    case "memory":
      return {
        code: "memory_limit_reached",
        message: "The code ran out of memory and was stopped.",
        hint: "Hold less at once: page through what you read.",
      };
    case "runtime":
      return {
        code: "runtime_limit_reached",
        message: `The runtime stopped the code before it returned, past one of its limits: ${String(codeLimits.cpuMs)} ms of CPU time or 128 MB of memory.`,
        hint: "Do less at once: let the API filter and page what you read, and split the work over several calls of execute.",
      };
  }
}
