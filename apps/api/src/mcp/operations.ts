/**
 * How an MCP tool reaches the API: it sends the request of an operation of the HTTP API to the
 * API itself, in memory, as the caller the MCP door authenticated (ADR-0011). The operation
 * validates, authorises and answers as it does over HTTP, so a tool never reaches data any other
 * way, and its errors are the API's own.
 */

import type { z } from "@hono/zod-openapi";
import { ApiError } from "../errors.ts";
import { vouch } from "../identity/authenticate.ts";
import type { Caller } from "../identity/authenticate.ts";
import { sessionHeader } from "../sessions/policy.ts";

/** What a tool needs of an operation of the API: where it lives and the schema of its answer. */
export interface Operation<Answer extends z.ZodType = z.ZodType> {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly answer: Answer;
}

/**
 * The operation of `route`, a route made with `createRoute`, whose successful answer has the
 * schema `answer`, taken from the route's own responses.
 */
export function operation<Answer extends z.ZodType>(
  route: { readonly operationId: string; readonly method: string; readonly path: string },
  answer: Answer,
): Operation<Answer> {
  return {
    operationId: route.operationId,
    method: route.method.toUpperCase(),
    path: route.path,
    answer,
  };
}

/** A value of a path or a query: what a tool sends as it is. */
type Scalar = string | number | boolean | ReadonlyArray<string> | undefined;

/** What a call to an operation carries. */
export interface Call {
  readonly params?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, Scalar>>;
  readonly body?: unknown;
  /** The Session handle, sent as the API's Session header. */
  readonly session?: string;
}

/** What an operation answered: its result, parsed with its schema, or the API's error. */
export type Answered<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ApiError };

/** The API, as the MCP door sees it: one request in, one response out. */
export type ApiFetch = (request: Request) => Response | Promise<Response>;

/**
 * The operations one tool may call, for one caller. A tool that calls an operation it does not
 * declare is a bug: the declarations are what the tests check against the API.
 */
export class Operations {
  readonly #fetch: ApiFetch;
  readonly #origin: string;
  readonly #caller: Caller;
  readonly #declared: ReadonlySet<string>;

  constructor(fetch: ApiFetch, origin: string, caller: Caller, declared: ReadonlyArray<Operation>) {
    this.#fetch = fetch;
    this.#origin = origin;
    this.#caller = caller;
    this.#declared = new Set(declared.map((each) => each.operationId));
  }

  /** Calls `operation`, and parses its answer with the operation's own schema. */
  async call<Answer extends z.ZodType>(
    operation: Operation<Answer>,
    call: Call = {},
  ): Promise<Answered<z.output<Answer>>> {
    if (!this.#declared.has(operation.operationId)) {
      throw new Error(`A tool called ${operation.operationId}, which it does not declare.`);
    }
    const response = await this.#fetch(this.#request(operation, call));
    const body: unknown = await response.json();
    if (!response.ok) {
      return { ok: false, error: ApiError.parse(body) };
    }
    return { ok: true, value: operation.answer.parse(body) };
  }

  /** Opens a wait on the caller's Inbox, as `batzar wait` does: the API's answer, upgraded. */
  async wait(session: string, project: string | undefined): Promise<Response> {
    const url = new URL("/v1/inbox/wait", this.#origin);
    if (project !== undefined) {
      url.searchParams.set("project_id", project);
    }
    return this.#fetch(
      vouch(
        new Request(url, { headers: { upgrade: "websocket", [sessionHeader]: session } }),
        this.#caller,
      ),
    );
  }

  #request(operation: Operation, call: Call): Request {
    const path = operation.path.replaceAll(/\{(\w+)\}/g, (_, name: string) => {
      const value = call.params?.[name];
      if (value === undefined) {
        throw new Error(`${operation.operationId} needs the path parameter ${name}.`);
      }
      return encodeURIComponent(value);
    });
    const url = new URL(path, this.#origin);
    for (const [name, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(name, Array.isArray(value) ? value.join(",") : String(value));
      }
    }
    const headers = new Headers();
    if (call.session !== undefined) {
      headers.set(sessionHeader, call.session);
    }
    if (call.body !== undefined) {
      headers.set("content-type", "application/json");
    }
    return vouch(
      new Request(url, {
        method: operation.method,
        headers,
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
      }),
      this.#caller,
    );
  }
}
