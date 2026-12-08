/**
 * Where `execute` runs the code (ADR-0017): a Dynamic Worker of its own, made by the Worker Loader
 * for one execution and dropped after it, so that nothing survives from one call to the next. It
 * has no network (`globalOutbound: null`), no binding and no variable: the only thing it reaches
 * is the function given to its entrypoint, which calls the API as the caller (`./calls.ts`).
 *
 * The code is the body of an async function, which receives `batzar`, one function per operation
 * of the catalogue, and returns what the code returns. `fetch`, `env` and `process` refuse with an
 * error that says why, and that refusal stands even if the code catches it.
 */

import type { WorkerEntrypoint } from "cloudflare:workers";
import type { ApiError } from "../../errors.ts";
import type { ExecutionApi, Outcome } from "./calls.ts";
import { catalogue } from "./catalogue.generated.ts";
import { codeLimits, limitReached } from "./limits.ts";

/** What an execution came to: what the code returned, or why it stopped. */
export type Execution =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: ApiError };

const noNetwork: ApiError = {
  code: "network_refused",
  message: "Code in execute has no network: it cannot fetch or connect anywhere.",
  hint: "Reach Batzar through the `batzar` functions; anything else stays out of reach.",
};

const noEnvironment: ApiError = {
  code: "environment_refused",
  message: "Code in execute has no environment: no variable, no secret, no binding.",
  hint: "Pass what the code needs in the code itself, and reach Batzar through the `batzar` functions.",
};

/** The entrypoint of the sandbox, which runs `./code.js` and reports how it ended. */
const main = `import { WorkerEntrypoint } from "cloudflare:workers";
import code from "./code.js";

const refusals = ${JSON.stringify({ network: noNetwork, environment: noEnvironment })};
let violation;
function refuse(kind) {
  violation ??= refusals[kind];
  throw Object.assign(new Error(refusals[kind].message), { batzar: refusals[kind] });
}
const blocked = new Proxy({}, {
  get: () => refuse("environment"),
  has: () => refuse("environment"),
  ownKeys: () => refuse("environment"),
});
globalThis.fetch = () => refuse("network");
try {
  Object.defineProperty(globalThis, "process", { get: () => refuse("environment") });
} catch {}

export default class extends WorkerEntrypoint {
  async run(call, ids) {
    const batzar = {};
    for (const id of ids) {
      batzar[id] = async (args) => {
        const answer = await call(id, args ?? {});
        if (answer.ok) {
          return answer.value;
        }
        const { code, message, hint } = answer.error;
        throw Object.assign(new Error(code + ": " + message + " " + hint), { code, hint, batzar: answer.error });
      };
    }
    Object.freeze(batzar);
    try {
      const value = await code(batzar, blocked, blocked);
      if (violation !== undefined) {
        return { ok: false, error: violation };
      }
      return { ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value) ?? "null") };
    } catch (error) {
      if (violation !== undefined) {
        return { ok: false, error: violation };
      }
      if (error?.batzar !== undefined) {
        return { ok: false, error: error.batzar };
      }
      const message = String(error?.message ?? error);
      if (/not permitted to access the internet/i.test(message)) {
        return { ok: false, error: refusals.network };
      }
      return {
        ok: false,
        error: {
          code: "code_failed",
          message: "The code threw: " + String(error?.stack ?? error),
          hint: "Fix the code and call execute again.",
        },
      };
    }
  }
}
`;

/** The entrypoint of the sandbox, as the API calls it. */
interface Sandbox extends WorkerEntrypoint {
  run(
    call: (id: string, args: unknown) => Promise<Outcome>,
    ids: ReadonlyArray<string>,
  ): Promise<Execution>;
}

/** The module of the code: its body, in an async function of `batzar`. */
function codeModule(code: string): string {
  return `export default async function (batzar, env, process) {\n${code}\n}\n`;
}

const operationIds = catalogue.operations.map((each) => each.id);

/** Why the runtime stopped the sandbox, from the error it threw, if it was a limit. */
function runtimeLimit(error: unknown): ApiError | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (/CPU time limit|exceeded CPU/i.test(message)) {
    return limitReached("cpu");
  }
  if (/memory limit|out of memory/i.test(message)) {
    return limitReached("memory");
  }
  if (/not permitted to access the internet/i.test(message)) {
    return noNetwork;
  }
  return undefined;
}

/** The refusal of code the runtime could not load. */
function unloadable(error: unknown): ApiError {
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: "code_failed",
    message: `The code could not run: ${message}`,
    hint: "Write the body of an async function: statements, `await batzar.<operation>(…)`, and `return` what you want back.",
  };
}

/** Runs `code` in a sandbox of its own, against `api`, within `timeMs`. */
export async function runCode(
  loader: WorkerLoader,
  code: string,
  api: ExecutionApi,
  timeMs: number,
): Promise<Execution> {
  if (new TextEncoder().encode(code).byteLength > codeLimits.codeBytes) {
    return { ok: false, error: limitReached("code") };
  }
  const worker = loader.load({
    compatibilityDate: "2026-12-01",
    mainModule: "main.js",
    modules: { "main.js": main, "code.js": codeModule(code) },
    env: {},
    globalOutbound: null,
    limits: { cpuMs: codeLimits.cpuMs, subRequests: codeLimits.apiCalls + 1 },
  });
  const entrypoint = worker.getEntrypoint<Sandbox>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Execution>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: limitReached("time", timeMs) }), timeMs);
  });
  const ran = entrypoint
    .run((id, args) => api.call(id, args), operationIds)
    .then(
      (execution) => execution,
      (error: unknown): Execution => ({
        ok: false,
        error: runtimeLimit(error) ?? unloadable(error),
      }),
    );
  const execution = await Promise.race([ran, timeout]);
  if (timer !== undefined) {
    clearTimeout(timer);
  }
  if (!execution.ok && execution.error.code === limitReached("time").code) {
    api.stop(execution.error);
  }
  const stopped = api.stopped;
  // Whatever the code left running may call no more.
  api.close();
  return settled(execution, stopped);
}

/** `execution`, unless a limit stopped it or what it returned is too large. */
function settled(execution: Execution, stopped: ApiError | undefined): Execution {
  if (stopped !== undefined) {
    return { ok: false, error: stopped };
  }
  if (!execution.ok) {
    return execution;
  }
  const json = JSON.stringify(execution.value ?? null);
  if (new TextEncoder().encode(json).byteLength > codeLimits.resultBytes) {
    return { ok: false, error: limitReached("result") };
  }
  return execution;
}
