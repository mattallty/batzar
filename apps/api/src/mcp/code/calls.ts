/**
 * How code run by `execute` reaches the API (ADR-0017): the only door out of its sandbox. Each call
 * names an operation of the catalogue and its arguments; it becomes the request of that operation,
 * sent to the API in memory as the caller the MCP door authenticated, with the run's Session.
 * The API validates, authorises, counts quotas, detects secrets and replays idempotent writes as it
 * does for any call; this door adds the edge rate limit of the caller's token, which a request in
 * memory would otherwise skip, and the number of calls one run of `execute` may make.
 */

import { z } from "@hono/zod-openapi";
import { tokenKey } from "../../brakes.ts";
import { ApiError, rateLimited } from "../../errors.ts";
import { vouch } from "../../identity/authenticate.ts";
import type { Caller } from "../../identity/authenticate.ts";
import { sessionHeader } from "../../sessions/policy.ts";
import type { ApiFetch } from "../operations.ts";
import { catalogue } from "./catalogue.generated.ts";
import type { CodeOperation } from "./generate.ts";
import { codeLimits, limitReached } from "./limits.ts";

/** What one call answered: its result, or the error of the API or of this door. */
export type Outcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: ApiError };

const byId: ReadonlyMap<string, CodeOperation> = new Map(
  catalogue.operations.map((each) => [each.id, each]),
);

/** The arguments of a call, as the code sent them. */
const Arguments = z.record(z.string(), z.json());

/** The answer of `session_open`, whose Session the run adopts. */
const Opened = z.object({ id: z.string() });

/** The hint of a call made without a Session. */
export const catchUpFirst =
  "Catch up first: start your code with `await batzar.session_open()`, then `batzar.catch_up_get`, or pass the `session` an earlier execute returned. Every later call of the code carries it.";

/** The hint of a call whose Session ended or is not the caller's. */
export const openAnother =
  "Open a new Session: start your code with `await batzar.session_open()` and call execute without `session`, then pass the `session` it returns to later calls.";

function invalid(message: string, hint: string): Extract<Outcome, { ok: false }> {
  return { ok: false, error: { code: "invalid_request", message, hint } };
}

/** What the door needs to make a call. */
export interface Door {
  readonly fetch: ApiFetch;
  readonly origin: string;
  readonly caller: Caller;
  /** The access token of the MCP request, which the edge rate limit counts by. */
  readonly token: string;
  readonly env: Pick<Cloudflare.Env, "API_TOKEN_RATE_LIMIT">;
}

/**
 * The API, for one run of `execute`. The sandbox receives only its `call`, as a function passed over RPC,
 * so that the code calls it through a stub and never holds the caller, the token or the bindings.
 */
export class RunApi {
  readonly #door: Door;
  #session: string | undefined;
  #calls = 0;
  /** The limit that stopped the run, if one did: every later call is refused with it. */
  #stopped: ApiError | undefined;
  /** Whether the run is over: a call the code left running is refused. */
  #closed = false;

  constructor(door: Door, session: string | undefined) {
    this.#door = door;
    this.#session = session;
  }

  /** The run's Session: the one given, or the latest the code opened. */
  get session(): string | undefined {
    return this.#session;
  }

  /** The limit that stopped the run, if one did. */
  get stopped(): ApiError | undefined {
    return this.#stopped;
  }

  /** Stops the run: from now on every call is refused with `error`. */
  stop(error: ApiError): void {
    this.#stopped ??= error;
  }

  /** Ends the run: from now on every call is refused. */
  close(): void {
    this.#closed = true;
  }

  /** Calls the operation `id` with `args`, as the code did. */
  async call(id: unknown, args: unknown): Promise<Outcome> {
    if (this.#stopped !== undefined) {
      return { ok: false, error: this.#stopped };
    }
    if (this.#closed) {
      return {
        ok: false,
        error: {
          code: "run_ended",
          message: "This run of execute is over: a call the code did not await came too late.",
          hint: "Await every call before the code returns.",
        },
      };
    }
    const operation = typeof id === "string" ? byId.get(id) : undefined;
    if (operation === undefined) {
      return invalid(
        `${String(id)} is not an operation of the API.`,
        "Call search to find the operations.",
      );
    }
    this.#calls += 1;
    if (this.#calls > codeLimits.apiCalls) {
      this.stop(limitReached("api_calls"));
      return { ok: false, error: limitReached("api_calls") };
    }
    const made = this.#request(operation, args ?? {});
    if (!made.ok) {
      return made;
    }
    const { request } = made;
    const counted = await this.#door.env.API_TOKEN_RATE_LIMIT.limit({
      key: await tokenKey(this.#door.token),
    });
    if (!counted.success) {
      return { ok: false, error: rateLimited() };
    }
    const response = await this.#door.fetch(request);
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) {
      this.#follow(operation, body);
      return { ok: true, value: body };
    }
    const error = ApiError.safeParse(body);
    if (!error.success) {
      return {
        ok: false,
        error: {
          code: "unexpected_response",
          message: `The API answered ${String(response.status)} without its error shape.`,
          hint: "Try the call again.",
        },
      };
    }
    const refused = error.data.code === "session_required" || error.data.code === "session_ended";
    return { ok: false, error: refused ? { ...error.data, hint: catchUpFirst } : error.data };
  }

  /** Keeps the run's Session in step with what the code opened or ended. */
  #follow(operation: CodeOperation, body: unknown): void {
    if (operation.id === "session_open") {
      const opened = Opened.safeParse(body);
      if (opened.success) {
        this.#session = opened.data.id;
      }
    } else if (operation.id === "session_end") {
      this.#session = undefined;
    }
  }

  /** The request of a call, or the refusal of its arguments. */
  #request(
    operation: CodeOperation,
    args: unknown,
  ): { readonly ok: true; readonly request: Request } | Extract<Outcome, { ok: false }> {
    const parsed = Arguments.safeParse(args);
    if (!parsed.success) {
      return invalid(
        `${operation.id} takes one object of arguments, as JSON.`,
        "Call search for its signature.",
      );
    }
    const given = parsed.data;
    const known = new Set([
      ...operation.pathParams,
      ...operation.queryParams,
      ...(operation.body === "none" ? [] : ["body"]),
      ...(operation.write ? ["idempotency_key"] : []),
    ]);
    const unknown = Object.keys(given).filter((name) => !known.has(name));
    if (unknown.length > 0) {
      return invalid(
        `${operation.id} takes no argument ${unknown.join(", ")}.`,
        `It takes ${[...known].join(", ") || "no argument"}. Call search for its signature.`,
      );
    }
    let path = operation.path;
    for (const name of operation.pathParams) {
      const value = given[name];
      // `encodeURIComponent` keeps `.` and `..`, which the URL would resolve to another route.
      if (typeof value !== "string" || value === "" || value === "." || value === "..") {
        return invalid(
          `${operation.id} needs ${name}, an identifier the API returned.`,
          "Pass it as a string in the arguments.",
        );
      }
      path = path.replace(`{${name}}`, encodeURIComponent(value));
    }
    const url = new URL(path, this.#door.origin);
    for (const name of operation.queryParams) {
      const value = given[name];
      if (value === undefined || value === null) {
        continue;
      }
      if (Array.isArray(value) && value.every((each) => typeof each === "string")) {
        url.searchParams.set(name, value.join(","));
      } else if (["string", "number", "boolean"].includes(typeof value)) {
        url.searchParams.set(name, String(value));
      } else {
        return invalid(
          `${name} of ${operation.id} is neither text, a number, a boolean nor a list of text.`,
          "Call search for its signature.",
        );
      }
    }
    const headers = new Headers();
    if (this.#session !== undefined && operation.session) {
      headers.set(sessionHeader, this.#session);
    }
    const key = given["idempotency_key"];
    if (key !== undefined) {
      if (typeof key !== "string") {
        return invalid("idempotency_key is not text.", "Pass a string of your choice.");
      }
      headers.set("idempotency-key", key);
    }
    const body = given["body"];
    if (body !== undefined) {
      headers.set("content-type", "application/json");
    }
    const request = new Request(url, {
      method: operation.method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { ok: true, request: vouch(request, this.#door.caller) };
  }
}
