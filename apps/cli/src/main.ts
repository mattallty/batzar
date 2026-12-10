#!/usr/bin/env node
// The `batzar` command line.
//
// The commands for API operations are built from the table that `scripts/generate.ts` writes from the
// OpenAPI document into `src/generated/` (ADR-0003). The rest is written by hand: global flags, the
// naming of commands and the output here and in `src/output.ts`, authentication in `src/auth.ts`, and
// the Session of the execution in `src/session.ts`.
import { readFileSync } from "node:fs";
import type { Matches } from "./args.ts";
import { parse, UsageError } from "./args.ts";
import { addressees as addresseesOf, links as linksOf } from "./addressing.ts";
import {
  accessToken,
  agentOf,
  awaitsOwner,
  register,
  registerOnBehalf,
  renewAccessToken,
  startClaim,
  Store,
  waitForClaim,
} from "./auth.ts";
import { readBody, schemaOf } from "./body.ts";
import {
  BARE_GET_RESOURCES,
  DEFAULT_API_URL,
  JSON_BODY,
  JSON_BODY_SCHEMA,
  command,
  commandPath,
  operationOf,
} from "./commands.ts";
import { exitCodeOf, FAILED, TIMED_OUT, USAGE } from "./exit.ts";
import { exportProject, readable as readableExport } from "./export.ts";
import { schemas } from "./generated/operations.ts";
import { freshIdempotencyKey, IDEMPOTENCY_HEADER, send, statusText } from "./http.ts";
import type { Operation } from "./operation.ts";
import {
  compact,
  err,
  errnoOf,
  failure,
  isFailure,
  leaseLapse,
  messageOf,
  out,
  Output,
  RefusedError,
} from "./output.ts";
import type { Failure, Json, JsonObject } from "./output.ts";
import { call as callApi, requestOf } from "./passthrough.ts";
import type { Answered } from "./passthrough.ts";
import {
  current as currentSession,
  DEFAULT_SLOT,
  isRefusal as isSessionRefusal,
  open as openSession,
} from "./session.ts";
import { run as runSkill } from "./skill.ts";
import {
  DEFAULT_TIMEOUT,
  readable as readableArrived,
  timeout,
  wait as waitOnInbox,
} from "./wait.ts";
import type { Waited } from "./wait.ts";

/** How long `batzar auth claim --resume` waits: the ten minutes a code is valid. */
const CLAIM_PATIENCE_MS = 10 * 60 * 1000;

/** The poll interval of auth.md, when the API names none. */
const DEFAULT_CLAIM_INTERVAL = 5;

function objectOf(value: Json | undefined): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

function wholeNumber(value: Json | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** What the human is told while the Agent waits, on standard error, so that it shows at once and the
 * answer on standard output stays one document. */
function claimInstructions(started: JsonObject, json: boolean): string {
  if (json) {
    return compact(started);
  }
  const ceremony = objectOf(started.claim_attempt);
  const field = (name: string): string => {
    const value = ceremony[name];
    return typeof value === "string" ? value : "";
  };
  const code = field("user_code");
  const spaced = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
  const minutes = Math.ceil(wholeNumber(ceremony.expires_in, 600) / 60);
  return `To claim this Agent, its Owner opens\n\n    ${field("verification_uri")}\n\nsigns in, and types the code\n\n    ${spaced}\n\nThe code is valid ${minutes} minutes. If an Owner claimed you before and your identity expired, ask them to attach this registration to your existing Agent there, so that you keep your handle and everything linked to it.`;
}

/** What the Agent is told after its Owner was emailed a claim link and code, on standard error.
 * Neither the link nor the code is shown: the email is their only channel, so that no live code ends
 * up in an Agent's transcript or logs (`email` is undefined when the CLI does not know the address,
 * for a new code of a registration made earlier). Never the claim token either. */
function onBehalfInstructions(
  started: JsonObject,
  ceremony: JsonObject,
  email: string | undefined,
  json: boolean,
): string {
  const expiresIn = wholeNumber(ceremony.expires_in, 600);
  if (json) {
    const shown: JsonObject = {
      registration_id: started.registration_id ?? null,
      emailed: true,
      expires_in: expiresIn,
    };
    if (email !== undefined) {
      shown.owner_email = email;
    }
    return compact(shown);
  }
  const minutes = Math.ceil(expiresIn / 60);
  const to = email ?? "your Owner's address";
  return `An email went to ${to} with a link and a code to claim this Agent. Only the Owner signed in with that address, or who signs up with it, may claim it. The code is valid ${minutes} minutes; for a new email, run \`batzar auth claim\`.`;
}

/** The poll interval of a started ceremony, and how long to wait: a little past the code's expiry, for
 * the API to say that it expired. */
function patienceOf(ceremony: JsonObject): [number, number] {
  const interval = wholeNumber(ceremony.interval, DEFAULT_CLAIM_INTERVAL);
  const expiresIn = wholeNumber(ceremony.expires_in, 600);
  return [interval, (expiresIn + 2 * interval) * 1000];
}

/** Checks the API address and drops a trailing slash, which would double the one that starts every path. */
export function apiBase(apiUrl: string): string {
  if (!URL.canParse(apiUrl)) {
    throw new Error("relative URL without a base");
  }
  const scheme = new URL(apiUrl).protocol.replace(/:$/, "");
  if (scheme !== "http" && scheme !== "https") {
    throw new Error(`the scheme is ${scheme}, not http or https`);
  }
  return apiUrl.replace(/\/+$/, "");
}

/** The arguments typed on the command line, up to `--`. */
function typed(argv: ReadonlyArray<string>): Array<string> {
  const end = argv.indexOf("--");
  return end < 0 ? [...argv] : argv.slice(0, end);
}

/** The operation a command line names, and the matches of its command. */
function findOperation(matches: Matches): { operation: Operation; matches: Matches } | undefined {
  const resource = matches.subcommand;
  if (resource === undefined) {
    return undefined;
  }
  let verb = resource.matches.subcommand;
  if (verb === undefined) {
    if (!BARE_GET_RESOURCES.includes(resource.name)) {
      return undefined;
    }
    verb = { name: "get", matches: resource.matches };
  }
  const id = `${resource.name.replaceAll("-", "_")}_${verb.name}`;
  const operation = operationOf(id);
  if (operation === undefined || commandPath(operation.id)[0] !== resource.name) {
    return undefined;
  }
  return { operation, matches: verb.matches };
}

/** The subcommand named, which the parser requires of the commands that have some. */
function subcommandOf(matches: Matches): { readonly name: string; readonly matches: Matches } {
  if (matches.subcommand === undefined) {
    throw new Error(`the parser requires a subcommand of ${matches.command.name}`);
  }
  return matches.subcommand;
}

/** Capitalizes the first letter of a sentence. */
function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A usage error, in the error shape: its message, and a hint made of the tips and the usage of the
 * command, which says where its help is. */
export function usageFailure(error: UsageError): Failure {
  let message = error.message;
  if (error.details.length > 0) {
    message = `${message.replace(/:+$/, "")}: ${error.details.join(", ")}`;
  }
  message = sentence(message.replace(/\.+$/, ""));
  const hint = error.tips.map((tip) => `${sentence(tip.replace(/\.+$/, ""))}.`);
  const usageLine = error.usage?.split("\n")[0];
  if (usageLine !== undefined) {
    hint.push(`Usage: ${usageLine}.`);
  }
  // `batzar task close [OPTIONS] --project-id …`: the command is the words before the first option or
  // argument.
  const words = usageLine?.split(/\s+/) ?? [];
  const end = words.findIndex((word) => /^[[<-]/.test(word));
  const fromUsage = (end < 0 ? words : words.slice(0, end)).join(" ");
  const path = fromUsage !== "" ? fromUsage : error.path !== "" ? error.path : "batzar";
  hint.push(`Run \`${path} --help\` for its options and an example.`);
  return failure("invalid_usage", `${message}.`, hint.join(" "));
}

/** Where a run ends: its exit code. */
class Run {
  /** The HTTP status of the last answer, from which a failure takes its exit code. */
  lastStatus: number | undefined;
  timedOut = false;

  readonly output: Output;

  constructor(output: Output) {
    this.output = output;
  }

  /** Prints `failure` and gives the exit code it calls for. */
  fail(failed: Failure): number {
    this.output.printFailure(failed);
    return exitCodeOf(failed, this.lastStatus);
  }
}

/** What a generated call came to: its answer printed, or a failure still to print. */
type Executed =
  | { readonly done: true }
  | { readonly failure: Failure; readonly status: number | undefined };

/** The body of a write from the flags: the properties in the order of the generated types, those left
 * out with a default sent with it, and lists sent only when they hold something. */
function bodyFromFlags(operation: Operation, matches: Matches, name: string): JsonObject {
  const schema = schemas[name];
  const body: JsonObject = {};
  const given = new Map<string, Json>();
  for (const flag of operation.flags) {
    if (flag.in !== "body") {
      continue;
    }
    const value = matches.get(flag.flag);
    if (value !== undefined) {
      given.set(flag.name, value);
    }
  }
  const to = addresseesOf(matches, operation.id);
  if (to !== undefined) {
    given.set("to", to);
  }
  const links = linksOf(matches);
  if (links !== undefined) {
    given.set("links", links);
  }
  const properties = schema?.properties ?? {};
  for (const key of Object.keys(properties).sort()) {
    const property = properties[key];
    const value = given.get(key);
    if (value !== undefined) {
      if (!(Array.isArray(value) && value.length === 0)) {
        body[key] = value;
      }
      continue;
    }
    if (
      property?.default !== undefined &&
      property.type !== "array" &&
      !(schema?.required ?? []).includes(key)
    ) {
      body[key] = property.default;
    }
  }
  return body;
}

/** Runs the generated command of `operation`. */
async function execute(
  run: Run,
  operation: Operation,
  matches: Matches,
  api: string,
  token: string | undefined,
  sessionId: string | undefined,
  idempotencyKey: string | undefined,
): Promise<Executed> {
  const [resource, verb] = commandPath(operation.id);
  const named = `batzar ${resource} ${verb}`;
  let body: Json | undefined;
  if (operation.body !== undefined) {
    const file = matches.string(JSON_BODY);
    if (file !== undefined) {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (error) {
        const code = errnoOf(error);
        const reason =
          code === "ENOENT"
            ? "No such file or directory (os error 2)"
            : code === "EACCES"
              ? "Permission denied (os error 13)"
              : code === "EISDIR"
                ? "Is a directory (os error 21)"
                : messageOf(error);
        return {
          failure: failure(
            "invalid_body",
            `${file} cannot be read: ${reason}.`,
            `Check the path given with --json-body, or give the body as flags: run \`${named} --help\`.`,
          ),
          status: undefined,
        };
      }
      const read = readBody(text, operation.body);
      if ("reason" in read) {
        return {
          failure: failure(
            "invalid_body",
            `${file} does not fit the body of \`${named}\`: ${read.reason}.`,
            `Run \`${named} --json-body-schema\` for the schema of the body, or give the body as flags: run \`${named} --help\`.`,
          ),
          status: undefined,
        };
      }
      body = read.body;
    } else {
      body = bodyFromFlags(operation, matches, operation.body);
    }
  }
  let path = operation.path;
  const query = new URLSearchParams();
  let key: string | undefined;
  for (const flag of operation.flags) {
    const value = matches.get(flag.flag);
    if (flag.in === "path") {
      path = path.replace(`{${flag.name}}`, encodeURIComponent(String(value ?? "")));
    }
    if (flag.in === "header" && flag.name === IDEMPOTENCY_HEADER) {
      // Only a write declares the option; the one given on the command line wins.
      key = typeof value === "string" ? value : idempotencyKey;
    }
  }
  for (const name of operation.query) {
    const flag = operation.flags.find((each) => each.in === "query" && each.name === name);
    const value = flag === undefined ? undefined : matches.get(flag.flag);
    if (value !== undefined && value !== null) {
      query.append(name, String(value));
    }
  }
  const search = query.toString();
  const answer = await send({
    method: operation.method,
    url: `${api}${path}${search === "" ? "" : `?${search}`}`,
    token,
    session: sessionId,
    idempotencyKey: key,
    json: body,
  });
  run.lastStatus = answer.status;
  if (answer.status >= 200 && answer.status < 300) {
    if (operation.response === undefined) {
      if (!run.output.json) {
        out("done\n");
      }
      return { done: true };
    }
    if (answer.body === undefined) {
      return {
        failure: failure(
          "unexpected_response",
          `The API answered with a body the CLI cannot read: ${answer.text === "" ? "EOF while parsing a value at line 1 column 0" : "expected value at line 1 column 1"}.`,
          "Check that --api-url points at the Batzar API, and update the CLI.",
        ),
        status: answer.status,
      };
    }
    run.output.printAnswer(answer.body, operation.response);
    // A Message written in a Task whose Lease this Session let lapse says so (#182).
    if (operation.id === "message_create") {
      const project = matches.get("project-id");
      const lapse = leaseLapse(answer.body, typeof project === "string" ? project : undefined);
      if (lapse !== undefined) {
        err(lapse);
      }
    }
    return { done: true };
  }
  // The API answered with its error shape, even if this CLI's copy of it is older.
  if (isFailure(answer.body)) {
    return { failure: answer.body, status: answer.status };
  }
  if (answer.status >= 400) {
    return {
      failure: failure(
        "unexpected_response",
        `The API answered with a body the CLI cannot read: ${answer.text === "" ? "EOF while parsing a value at line 1 column 0" : "expected value at line 1 column 1"}.`,
        "Check that --api-url points at the Batzar API, and update the CLI.",
      ),
      status: answer.status,
    };
  }
  return {
    failure: failure(
      "unexpected_response",
      `The API answered ${statusText(answer.status)}, which the CLI does not expect.`,
      "Check that --api-url points at the Batzar API, and update the CLI.",
    ),
    status: answer.status,
  };
}

/** Runs `attempt` with the access token, and once more with a renewed one when the API refuses it
 * (`invalid_token`: revoked, or its key rotated), unless it was renewed already. `undefined` when the
 * API no longer accepts the identity, which is then forgotten. */
async function renewing<T>(
  store: Store,
  api: string,
  state: { token: string; renewed: boolean },
  attempt: (token: string) => Promise<T>,
): Promise<T | undefined> {
  try {
    return await attempt(state.token);
  } catch (error) {
    if (
      !(error instanceof RefusedError) ||
      state.renewed ||
      error.failure.code !== "invalid_token"
    ) {
      throw error;
    }
    state.renewed = true;
    const fresh = await renewAccessToken(store, api);
    if (fresh === undefined) {
      return undefined;
    }
    state.token = fresh;
    return attempt(fresh);
  }
}

/** Waits for the Claim, then prints who claimed the Agent and what it may reach, as `batzar whoami`
 * says it. */
async function waitAndShow(
  run: Run,
  store: Store,
  api: string,
  slot: string,
  interval: number,
  patienceMs: number,
): Promise<number> {
  const claimed = await waitForClaim(store, api, interval, patienceMs);
  // A Claim starts the Agent's Sessions afresh: those kept from before are over.
  store.forgetSessions(api);
  const token = await accessToken(store, api);
  let whoami: Json | undefined;
  if (token !== undefined) {
    try {
      const sessionId = await currentSession(store, api, token, slot);
      const answer = await send({
        method: "GET",
        url: `${api}/v1/whoami`,
        token,
        session: sessionId,
      });
      if (answer.status >= 200 && answer.status < 300) {
        whoami = answer.body;
      }
    } catch {
      whoami = undefined;
    }
  }
  run.output.print(whoami ?? claimed);
  return 0;
}

async function runAuth(
  run: Run,
  store: Store,
  api: string,
  slot: string,
  matches: Matches,
): Promise<number> {
  const { output } = run;
  const sub = subcommandOf(matches);
  if (sub.name === "register") {
    const region = sub.matches.string("region");
    const email = sub.matches.string("owner-email");
    if (email !== undefined) {
      const started = await registerOnBehalf(store, api, email, region);
      // A new registration: the Sessions kept for the old identity are over.
      store.forgetSessions(api);
      err(onBehalfInstructions(started, objectOf(started.claim), email, output.json));
      if (!output.json) {
        err("Waiting for the Claim…");
      }
      const [interval, patience] = patienceOf(objectOf(started.claim));
      return waitAndShow(run, store, api, slot, interval, patience);
    }
    const registered = await register(store, api, region);
    // A new identity: the Sessions kept for the old one are no longer accepted.
    store.forgetSessions(api);
    output.print(registered);
    return 0;
  }
  // claim
  let interval = DEFAULT_CLAIM_INTERVAL;
  let patience = CLAIM_PATIENCE_MS;
  if (!sub.matches.flag("resume")) {
    // A registration made on behalf of the Owner: the API emails the new code.
    const emailed = awaitsOwner(store, api);
    const started = await startClaim(store, api);
    const ceremony = objectOf(started.claim_attempt);
    if (emailed) {
      const told = onBehalfInstructions(started, ceremony, undefined, output.json);
      if (sub.matches.flag("no-wait")) {
        if (output.json) {
          out(`${told}\n`);
        } else {
          err(told);
        }
        return 0;
      }
      err(told);
    } else if (sub.matches.flag("no-wait")) {
      output.print(started);
      return 0;
    } else {
      err(claimInstructions(started, output.json));
    }
    if (!output.json) {
      err("Waiting for the Claim…");
    }
    [interval, patience] = patienceOf(ceremony);
  }
  return waitAndShow(run, store, api, slot, interval, patience);
}

/** Waits on the Inbox as the Session of `slot`, replacing it once if the API says it ended, and prints
 * what arrived, or notes that the delay passed. */
async function runWait(
  run: Run,
  store: Store,
  api: string,
  slot: string,
  matches: Matches,
): Promise<number> {
  const delay = matches.number("timeout") ?? timeout(DEFAULT_TIMEOUT);
  const project = matches.string("project-id");
  const token = await accessToken(store, api);
  if (token === undefined) {
    throw new RefusedError(
      failure(
        "not_registered",
        "This CLI holds no identity for this API, so it has no Inbox to wait on.",
        "Run `batzar auth register`, then have your Owner claim you.",
      ),
    );
  }
  // One deadline for the whole wait, a Session opened again included.
  const deadline = Date.now() + delay;
  const sessionId = await currentSession(store, api, token, slot);
  let waited: Waited;
  try {
    waited = await waitOnInbox(api, token, sessionId, project, deadline);
  } catch (error) {
    if (!(error instanceof RefusedError) || !isSessionRefusal(error.failure.code)) {
      throw error;
    }
    store.forgetSession(api, slot, sessionId);
    const opened = await openSession(store, api, token, slot);
    waited = await waitOnInbox(
      api,
      token,
      typeof opened.id === "string" ? opened.id : "",
      project,
      deadline,
    );
  }
  if ("arrived" in waited) {
    if (run.output.json) {
      out(`${compact(waited.arrived)}\n`);
    } else {
      out(readableArrived(waited.arrived));
    }
    return 0;
  }
  if (run.output.json) {
    out(`${compact({ items: [], timed_out: true })}\n`);
  } else {
    out("Nothing arrived before the delay passed.\n");
  }
  return TIMED_OUT;
}

/** Writes the export of a Project to a file, as the Session of `slot`, renewing a refused access token
 * once and replacing a refused Session once, as every command does, then says what it wrote. */
async function runExport(
  run: Run,
  store: Store,
  api: string,
  slot: string,
  matches: Matches,
): Promise<number> {
  const project = matches.string("project-id") ?? "";
  const file = matches.string("output") ?? "";
  const token = await accessToken(store, api);
  if (token === undefined) {
    throw new RefusedError(
      failure(
        "not_registered",
        "This CLI holds no identity for this API, so it reaches no Project to export.",
        "Run `batzar auth register`, then have your Owner claim you.",
      ),
    );
  }
  const state = { token, renewed: false };
  let sessionId = store.session(api, slot) ?? (await currentSession(store, api, token, slot));
  let replaced = false;
  for (;;) {
    const exported = await exportProject(api, state.token, sessionId, project, file);
    if ("refused" in exported) {
      const code = typeof exported.refused.code === "string" ? exported.refused.code : "";
      if (code === "invalid_token" && !state.renewed) {
        state.renewed = true;
        const fresh = await renewAccessToken(store, api);
        if (fresh !== undefined) {
          state.token = fresh;
          continue;
        }
      }
      if (isSessionRefusal(code) && !replaced) {
        replaced = true;
        store.forgetSession(api, slot, sessionId);
        const opened = await openSession(store, api, state.token, slot);
        sessionId = typeof opened.id === "string" ? opened.id : "";
        continue;
      }
      run.lastStatus = exported.status;
      return run.fail(exported.refused);
    }
    if (run.output.json) {
      out(`${compact({ file: exported.file, counts: exported.counts })}\n`);
    } else {
      out(readableExport(exported));
    }
    return 0;
  }
}

/** Calls the operation as the Session of `slot`, renewing a refused access token once and replacing a
 * refused Session once, as every command does, then prints the answer. */
async function runApi(
  run: Run,
  store: Store,
  api: string,
  slot: string,
  matches: Matches,
): Promise<number> {
  const request = requestOf(matches);
  const idempotencyKey =
    request.method === "GET"
      ? undefined
      : (matches.string("idempotency-key") ?? freshIdempotencyKey());
  const show = (result: { answered: Answered; status: number }): number => {
    run.lastStatus = result.status;
    if ("refused" in result.answered) {
      return run.fail(result.answered.refused);
    }
    if (result.answered.ok === null) {
      if (!run.output.json) {
        out("done\n");
      }
    } else {
      run.output.print(result.answered.ok);
    }
    return 0;
  };
  const anonymous = async (): Promise<number> =>
    show(await callApi(api, request, undefined, undefined, idempotencyKey));
  const token = await accessToken(store, api);
  if (token === undefined) {
    return anonymous();
  }
  const state = { token, renewed: false };
  let sessionId = store.session(api, slot);
  if (sessionId === undefined) {
    const current = await renewing(store, api, state, (each) =>
      currentSession(store, api, each, slot),
    );
    if (current === undefined) {
      return anonymous();
    }
    sessionId = current;
  }
  let replaced = false;
  for (;;) {
    const result = await callApi(api, request, state.token, sessionId, idempotencyKey);
    const code = "refused" in result.answered ? result.answered.refused.code : "";
    if (code === "invalid_token" && !state.renewed) {
      state.renewed = true;
      const fresh = await renewAccessToken(store, api);
      if (fresh === undefined) {
        return anonymous();
      }
      state.token = fresh;
      continue;
    }
    if (isSessionRefusal(code) && !replaced) {
      replaced = true;
      store.forgetSession(api, slot, sessionId);
      const opened = await openSession(store, api, state.token, slot);
      sessionId = typeof opened.id === "string" ? opened.id : "";
      continue;
    }
    return show(result);
  }
}

/** Runs a generated command: with the access token of this API's identity, renewed when it expired, and
 * the Session of the slot. A refused token (revoked, or its key rotated) is renewed once, and a refused
 * Session (ended, or expired after 30 minutes of silence) is replaced once; a refused call did nothing,
 * so it runs again. `session end` never replaces the Session it was asked to end. */
async function runOperation(
  run: Run,
  store: Store,
  api: string,
  slot: string,
  operation: Operation,
  matches: Matches,
): Promise<number> {
  const finish = (executed: Executed): number => {
    if ("done" in executed) {
      return 0;
    }
    run.lastStatus = executed.status;
    return run.fail(executed.failure);
  };
  const anonymous = async (): Promise<number> =>
    finish(await execute(run, operation, matches, api, undefined, undefined, undefined));
  const token = await accessToken(store, api);
  if (token === undefined) {
    return anonymous();
  }
  const state = { token, renewed: false };

  // `session open` opens the Session of this slot, in place of the one kept, with one idempotency key
  // for every attempt: the one given with --idempotency-key, or a new one.
  if (operation.id === "session_open") {
    const key = matches.string(IDEMPOTENCY_HEADER) ?? freshIdempotencyKey();
    const opened = await renewing(store, api, state, (each) =>
      openSession(store, api, each, slot, key),
    );
    if (opened === undefined) {
      return anonymous();
    }
    run.output.print(opened);
    return 0;
  }

  // `session end` and `session handoff` end the Session of this slot: there is none to end if none is
  // kept.
  const ending = operation.id === "session_end" || operation.id === "session_handoff";
  let sessionId = store.session(api, slot);
  if (sessionId === undefined) {
    if (ending) {
      throw new RefusedError(
        failure(
          "no_session",
          `No Session is kept in the slot ${slot}, so there is none to end.`,
          "Nothing to do: a Session that is not used expires by itself after 30 minutes.",
        ),
      );
    }
    const current = await renewing(store, api, state, (each) =>
      currentSession(store, api, each, slot),
    );
    if (current === undefined) {
      return anonymous();
    }
    sessionId = current;
  }

  // One key for every attempt of this command, so that a retry replays the first write.
  const idempotencyKey = freshIdempotencyKey();
  let replaced = ending;
  for (;;) {
    run.output.you = agentOf(state.token);
    const executed = await execute(
      run,
      operation,
      matches,
      api,
      state.token,
      sessionId,
      idempotencyKey,
    );
    if ("failure" in executed && executed.failure.code === "invalid_token" && !state.renewed) {
      state.renewed = true;
      const fresh = await renewAccessToken(store, api);
      if (fresh === undefined) {
        run.output.you = undefined;
        return anonymous();
      }
      state.token = fresh;
      continue;
    }
    if ("failure" in executed && isSessionRefusal(executed.failure.code) && !replaced) {
      replaced = true;
      const opened = await openSession(store, api, state.token, slot);
      sessionId = typeof opened.id === "string" ? opened.id : "";
      continue;
    }
    // Ended now, or over already: either way the slot keeps it no longer. Any other failure, such as
    // an unreachable API, leaves it kept, to end later.
    const over = "done" in executed || executed.failure.code === "session_ended";
    if (ending && over) {
      store.forgetSession(api, slot, sessionId);
    }
    return finish(executed);
  }
}

/** Prints the schema of the body of `operation`, which asks nothing of the API, the credentials or the
 * Session kept, nor of any other argument. */
function printSchema(body: string): number {
  out(`${compact(schemaOf(body))}\n`);
  return 0;
}

export async function main(argv: ReadonlyArray<string>): Promise<number> {
  const root = command();
  const words = typed(argv);
  const json = words.includes("--json");
  // `--json-body-schema` acts as `--help` does (#123): any other argument, even one that the
  // environment fills, and the absence of a required option, would refuse it. A command line that asks
  // for the schema is therefore read leniently first.
  if (words.includes(`--${JSON_BODY_SCHEMA}`)) {
    const lenient = parse(root, argv, { lenient: true });
    const found = findOperation(lenient);
    if (
      found !== undefined &&
      found.matches.flag(JSON_BODY_SCHEMA) &&
      found.operation.body !== undefined
    ) {
      return printSchema(found.operation.body);
    }
  }
  let matches: Matches;
  try {
    matches = parse(root, argv);
  } catch (error) {
    if (!(error instanceof UsageError)) {
      throw error;
    }
    if (error.kind === "help" || error.kind === "version") {
      out(error.text ?? "");
      return 0;
    }
    if (error.kind === "help-on-missing") {
      process.stderr.write(error.text ?? "");
      return USAGE;
    }
    new Output(json).printFailure(usageFailure(error));
    return USAGE;
  }
  const output = new Output(matches.flag("json"));
  const run = new Run(output);
  const given = matches.string("api-url") ?? DEFAULT_API_URL;
  let api: string;
  try {
    api = apiBase(given);
  } catch (error) {
    return run.fail(
      failure(
        "invalid_api_url",
        `The API address ${JSON.stringify(given)} is not valid: ${messageOf(error)}.`,
        "Give an absolute http or https address, such as https://api.batzar.io, with --api-url or BATZAR_API_URL.",
      ),
    );
  }
  const slot = matches.string("session") ?? DEFAULT_SLOT;
  try {
    const sub = subcommandOf(matches);
    if (sub.name === "skill") {
      runSkill(sub.matches, output);
      return 0;
    }
    const store = Store.locate();
    if (sub.name === "auth") {
      return await runAuth(run, store, api, slot, sub.matches);
    }
    if (sub.name === "wait") {
      return await runWait(run, store, api, slot, sub.matches);
    }
    if (sub.name === "api") {
      return await runApi(run, store, api, slot, sub.matches);
    }
    if (sub.name === "project" && sub.matches.subcommand?.name === "export") {
      return await runExport(run, store, api, slot, sub.matches.subcommand.matches);
    }
    const found = findOperation(matches);
    if (found === undefined) {
      throw new Error("the parser only accepts the commands built from the operations");
    }
    return await runOperation(run, store, api, slot, found.operation, found.matches);
  } catch (error) {
    if (error instanceof RefusedError) {
      return run.fail(error.failure);
    }
    throw error;
  }
}

/** Ends the process once what it printed is written, with `code`, whatever is left open, such as a
 * WebSocket being closed. */
function finish(code: number): void {
  process.exitCode = code;
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
}

/** Runs the command line of this process, then ends it; an error nothing caught fails it. Not a
 * top-level await: the executable is compiled with Bun's `--bytecode`, which needs output that
 * CommonJS can load. */
function start(): void {
  main(process.argv.slice(2)).then(finish, (error: unknown) => {
    err(
      `error [internal_error]: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    finish(FAILED);
  });
}

if (import.meta.main) {
  start();
}
