/**
 * Where `execute` runs the code (ADR-0018): a Dynamic Worker of its own, made by the Worker Loader
 * for one run and dropped after it, so that nothing survives from one call to the next. It has no
 * network (`globalOutbound: null`), no binding and no variable: the only thing it reaches is the
 * function given to its entrypoint, which calls the API as the caller (`./calls.ts`).
 *
 * The code is the body of an async function, which receives `batzar`, one function per operation
 * of the catalogue, and returns what the code returns. `fetch`, `env` and `process` refuse with an
 * error that says why, and that refusal stands even if the code catches it. The sandbox checks the
 * size of what the code returns or throws before anything of it leaves.
 */

import { z } from "@hono/zod-openapi";
import type { WorkerEntrypoint } from "cloudflare:workers";
import { ApiError } from "../../errors.ts";
import type { Outcome, RunApi } from "./calls.ts";
import { catalogue } from "./catalogue.generated.ts";
import { codeLimits, limitReached } from "./limits.ts";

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

/** What the runtime says when code reaches for the network. */
const networkMessage = /not permitted to access the internet/i;

/** The longest message of an error thrown by the code that goes back to the client. */
const errorChars = 2000;

/**
 * Installs the refusals before the code is evaluated, and keeps what `main.js` relies on before
 * the code could replace it: `main.js` imports this module first, so even code at the top level of
 * its module meets them.
 */
const guards = `export const kept = {
  stringify: JSON.stringify,
  parse: JSON.parse,
  encode: TextEncoder.prototype.encode,
  encoder: new TextEncoder(),
  has: WeakMap.prototype.has,
  get: WeakMap.prototype.get,
  set: WeakMap.prototype.set,
  answered: new WeakMap(),
};
const refusals = ${JSON.stringify({ network: noNetwork, environment: noEnvironment })};
export let violation;
export function refuse(kind) {
  violation ??= refusals[kind];
  throw new Error(refusals[kind].message);
}
export const blocked = new Proxy({}, {
  get: () => refuse("environment"),
  has: () => refuse("environment"),
  ownKeys: () => refuse("environment"),
});
globalThis.fetch = () => refuse("network");
try {
  Object.defineProperty(globalThis, "process", { get: () => refuse("environment") });
} catch {}
`;

/** The entrypoint of the sandbox, which runs `./code.js` and reports how it ended. */
const main = `import { violation, blocked, kept } from "./guards.js";
import { WorkerEntrypoint } from "cloudflare:workers";
import code from "./code.js";

const resultBytes = ${String(codeLimits.resultBytes)};
const errorChars = ${String(errorChars)};
const tooLarge = ${JSON.stringify(limitReached("result"))};
const network = ${JSON.stringify(noNetwork)};
const networkMessage = ${String(networkMessage)};

export default class extends WorkerEntrypoint {
  async run(call, ids) {
    // The errors of the API, told apart from any the code makes up.
    const { answered } = kept;
    const batzar = {};
    for (const id of ids) {
      batzar[id] = async (args) => {
        const answer = await call(id, args ?? {});
        if (answer.ok) {
          return answer.value;
        }
        const { code, message, hint } = answer.error;
        const error = Object.assign(new Error(code + ": " + message + " " + hint), { code, hint });
        kept.set.call(answered, error, answer.error);
        throw error;
      };
    }
    Object.freeze(batzar);
    try {
      const value = await code(batzar, blocked, blocked);
      if (violation !== undefined) {
        return { ok: false, error: violation };
      }
      const json = kept.stringify.call(JSON, value) ?? "null";
      if (kept.encode.call(kept.encoder, json).byteLength > resultBytes) {
        return { ok: false, error: tooLarge };
      }
      return { ok: true, value: kept.parse.call(JSON, json) };
    } catch (error) {
      if (violation !== undefined) {
        return { ok: false, error: violation };
      }
      if (kept.has.call(answered, error)) {
        return { ok: false, error: kept.get.call(answered, error) };
      }
      const text = String(error?.stack ?? error);
      if (networkMessage.test(text)) {
        return { ok: false, error: network };
      }
      return {
        ok: false,
        error: {
          code: "code_failed",
          message: "The code threw: " + (text.length > errorChars ? text.slice(0, errorChars) + "…" : text),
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
  ): Promise<{ readonly ok: boolean }>;
}

/** The module of the code: its body, in an async function of `batzar`. */
function codeModule(code: string): string {
  return `export default async function (batzar, env, process) {\n${code}\n}\n`;
}

const operationIds = catalogue.operations.map((each) => each.id);

/** What the sandbox answers, as `main.js` builds it. */
const Answer = z.union([
  z.object({ ok: z.literal(true), value: z.json() }),
  z.object({ ok: z.literal(false), error: ApiError }),
]);

/** What the sandbox answered, checked against its shape and, again, its size. */
function checked(answer: unknown): Outcome {
  const parsed = Answer.safeParse(answer);
  if (parsed.success) {
    const { data } = parsed;
    const bytes = new TextEncoder().encode(JSON.stringify(data.ok ? data.value : data.error));
    return bytes.byteLength > codeLimits.resultBytes
      ? { ok: false, error: limitReached("result") }
      : data;
  }
  return {
    ok: false,
    error: {
      code: "code_failed",
      message: "The code ended without an answer the API could read.",
      hint: "Return a JSON value.",
    },
  };
}

/** Why the runtime stopped the sandbox, from the error it threw. */
function stoppedBy(error: unknown): ApiError {
  const said = (error instanceof Error ? error.message : String(error)).slice(0, errorChars);
  if (/CPU time limit|exceeded CPU/i.test(said)) {
    return limitReached("cpu");
  }
  if (/memory limit|out of memory/i.test(said)) {
    return limitReached("memory");
  }
  if (networkMessage.test(said) || said.includes(noNetwork.message)) {
    return noNetwork;
  }
  if (said.includes(noEnvironment.message)) {
    return noEnvironment;
  }
  if (/SyntaxError/.test(said)) {
    return {
      code: "code_failed",
      message: `The code could not run: ${said}`,
      hint: "Write the body of an async function: statements, `await batzar.<operation>(…)`, and `return` what you want back.",
    };
  }
  // The sandbox catches whatever the code throws, so it was the runtime that stopped it.
  const runtime = limitReached("runtime");
  return { ...runtime, message: `${runtime.message} The runtime said: ${said}` };
}

/** Runs `code` in a sandbox of its own, against `api`, within `timeMs`. */
export async function runCode(
  loader: WorkerLoader,
  code: string,
  api: RunApi,
  timeMs: number,
): Promise<Outcome> {
  if (new TextEncoder().encode(code).byteLength > codeLimits.codeBytes) {
    return { ok: false, error: limitReached("code") };
  }
  const worker = loader.load({
    compatibilityDate: "2026-12-01",
    mainModule: "main.js",
    modules: { "main.js": main, "guards.js": guards, "code.js": codeModule(code) },
    env: {},
    globalOutbound: null,
    limits: { cpuMs: codeLimits.cpuMs, subRequests: codeLimits.apiCalls + 1 },
  });
  const entrypoint = worker.getEntrypoint<Sandbox>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: limitReached("time", timeMs) }), timeMs);
  });
  const ran = entrypoint
    .run((id, args) => api.call(id, args), operationIds)
    .then(
      (answer): Outcome => checked(answer),
      (error: unknown): Outcome => ({ ok: false, error: stoppedBy(error) }),
    );
  const run = await Promise.race([ran, timeout]);
  if (timer !== undefined) {
    clearTimeout(timer);
  }
  if (!run.ok && run.error.code === limitReached("time").code) {
    api.stop(run.error);
  }
  const stopped = api.stopped;
  // Whatever the code left running may call no more.
  api.close();
  return stopped === undefined ? run : { ok: false, error: stopped };
}
