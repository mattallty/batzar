// `batzar api <METHOD> <PATH>`: any operation of the API, called with the Agent's credentials and
// Session, so that an operation newer than this CLI is usable before the CLI catches up.
import { readFileSync } from "node:fs";
import type { Command, Matches } from "./args.ts";
import { AUTHORITY, afterHelp } from "./help.ts";
import { send, statusText } from "./http.ts";
import type { Answer } from "./http.ts";
import { InvalidValueError } from "./args.ts";
import { failure, isFailure, messageOf, parseJson } from "./output.ts";
import type { Failure, Json } from "./output.ts";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

export function command(): Command {
  return {
    name: "api",
    about: "Call any operation of the API with your credentials and Session",
    longAbout:
      "Calls the operation at METHOD and PATH with your access token and Session, as every command does, renewing them when the API refuses them, and prints the answer as the other commands do: readable, or as JSON with --json. It sends an idempotency key with every write. Use it for an operation newer than this CLI; the OpenAPI document lists them all, and every path starts with /v1.",
    afterHelp: afterHelp(
      [
        "batzar api GET /v1/whoami",
        "batzar api GET '/v1/projects?limit=5'",
        `batzar api POST /v1/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA/discussions --body '{"title":"Which bundler?","type":"question","body":"Vite or esbuild?"}'`,
        "batzar api POST /v1/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA/tasks --body @task.json",
      ],
      AUTHORITY,
    ),
    args: [
      {
        id: "method",
        required: true,
        valueName: "METHOD",
        parse: method,
        help: "The HTTP method: GET, POST, PUT, PATCH or DELETE",
      },
      {
        id: "path",
        required: true,
        valueName: "PATH",
        parse: path,
        help: "The path of the operation, with its query if any, such as /v1/projects?limit=5",
      },
      {
        id: "body",
        long: "body",
        valueName: "JSON",
        parse: body,
        help: "The JSON body: the JSON itself, @FILE to read it from a file, or @- from standard input",
      },
      {
        id: "idempotency-key",
        long: "idempotency-key",
        valueName: "KEY",
        help: "The idempotency key of a write, to replay it across executions; the CLI sends a new one otherwise",
      },
    ],
    subcommands: [],
  };
}

export function method(text: string): string {
  const upper = text.toUpperCase();
  if (!METHODS.includes(upper)) {
    throw new InvalidValueError(`expected one of ${METHODS.join(", ")}`);
  }
  return upper;
}

export function path(text: string): string {
  if (text.startsWith("/") && !text.startsWith("//")) {
    return text;
  }
  throw new InvalidValueError("a path starts with a single /, such as /v1/whoami");
}

export function body(text: string): Json {
  let json: string;
  if (text.startsWith("@")) {
    const file = text.slice(1);
    try {
      json = readFileSync(file === "-" ? 0 : file, "utf8");
    } catch (error) {
      const reason = messageOf(error);
      throw new InvalidValueError(
        file === "-"
          ? `standard input cannot be read: ${reason}`
          : `${file} cannot be read: ${reason}`,
      );
    }
  } else {
    json = text;
  }
  try {
    return parseJson(json);
  } catch (error) {
    throw new InvalidValueError(`not valid JSON: ${messageOf(error)}`);
  }
}

/** What the API answered: the body of a success (`null` when it is empty), or a failure in the error
 * shape. */
export type Answered = { readonly ok: Json } | { readonly refused: Failure };

export function answered(answer: Answer): Answered {
  if (answer.status >= 200 && answer.status < 300) {
    if (answer.body !== undefined) {
      return { ok: answer.body };
    }
    return { ok: answer.text === "" ? null : answer.text };
  }
  if (isFailure(answer.body)) {
    return { refused: answer.body };
  }
  return {
    refused: failure(
      "unexpected_response",
      `The API answered ${statusText(answer.status)}, without the error shape.`,
      "Check the method and the path against the OpenAPI document; every path starts with /v1.",
    ),
  };
}

export interface Request {
  readonly method: string;
  readonly path: string;
  readonly body: Json | undefined;
}

export function requestOf(matches: Matches): Request {
  return {
    method: matches.string("method") ?? "",
    path: matches.string("path") ?? "",
    body: matches.get("body"),
  };
}

/** Sends the call with `token` and `session`, if any. */
export async function call(
  api: string,
  request: Request,
  token: string | undefined,
  session: string | undefined,
  idempotencyKey: string | undefined,
): Promise<{ answered: Answered; status: number }> {
  const answer = await send({
    method: request.method,
    url: `${api}${request.path}`,
    token,
    session,
    idempotencyKey,
    json: request.body,
  });
  return { answered: answered(answer), status: answer.status };
}
