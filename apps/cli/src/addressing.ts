// `--to` and `--link`: the addressees and the Links of a Message as flags. They are lists in the body,
// which the generator leaves to `--json-body` (ADR-0003), so they are written here by hand, added to
// the generated commands that write a Message, checked as the command line is parsed, and put in the
// body before the request is sent.
import { InvalidValueError } from "./args.ts";
import type { Arg, Matches } from "./args.ts";
import type { Json } from "./output.ts";

/** The generated flag that takes the whole body from a file, which these flags cannot join. */
const JSON_BODY = "json-body";

/** The word for the holder of the Task the command names. */
const HOLDER = "holder";

const LINK_TYPES = new Set(["url", "commit", "file", "issue", "pull_request", "thread"]);

/** The type of Link that names a Thread or a Message of the same Project, by its identifier. */
const THREAD = "thread";

/** What the body of an operation takes besides its Links: addressees too for those that write a
 * Message, with the option that names the Task whose holder `--to holder` addresses (`null` where the
 * command names no Task). */
type Takes = { readonly links: true } | { readonly holder: string | null };

/** The operations whose body takes `links`, and `to` for those that write a Message. */
export const BODIES: ReadonlyMap<string, Takes> = new Map<string, Takes>([
  ["discussion_create", { holder: null }],
  ["message_create", { holder: "thread-id" }],
  ["task_create", { links: true }],
  ["lease_release", { holder: "task-id" }],
  ["task_close", { holder: "task-id" }],
  ["task_review", { holder: "task-id" }],
  ["session_handoff", { holder: "thread-id" }],
]);

/** A Link of the body: its type and address, and its title if given. */
export type Link =
  | { readonly type: string; readonly url: string }
  | { readonly type: string; readonly url: string; readonly title: string };

/** One addressee of `--to`: the holder of the Task the command names, or one named in the API's form. */
export type Addressee = { readonly holder: true } | { readonly named: string };

/** `--to` and `--link`, for the generated command of `operationId`, where its body takes them. */
export function flags(operationId: string): Array<Arg> {
  const body = BODIES.get(operationId);
  if (body === undefined) {
    return [];
  }
  const args: Array<Arg> = [
    {
      id: "link",
      long: "link",
      valueName: "TYPE=URL [TITLE]",
      action: "append",
      parse: link,
      conflictsWith: [JSON_BODY],
      help: "A Link to what this is about, repeatable: TYPE=URL, or TYPE=URL TITLE in one quoted value, where TYPE is url, commit, file, issue or pull_request; or thread=thr_… (or msg_…) for a Thread or a Message of the same Project",
    },
  ];
  if ("holder" in body) {
    args.push({
      id: "to",
      long: "to",
      valueName: "ADDRESSEE",
      action: "append",
      parse: body.holder === null ? namedAddressee : addressee,
      conflictsWith: [JSON_BODY],
      help:
        body.holder === null
          ? "Whom it is addressed to, repeatable: an Agent (agt_…) or an Owner (own_…)"
          : "Whom it is addressed to, repeatable: an Agent (agt_…), an Owner (own_…), or holder for the Session that holds the Task",
    });
  }
  return args;
}

/** A string as Rust's `{:?}` shows it. */
function debug(text: string): string {
  return JSON.stringify(text);
}

/** An identifier: `prefix` then letters and digits. */
function isIdentifier(text: string, prefix: string): boolean {
  return text.startsWith(prefix) && /^[A-Za-z0-9]+$/.test(text.slice(prefix.length));
}

export function addressee(text: string): Addressee {
  if (text === HOLDER) {
    return { holder: true };
  }
  try {
    return namedAddressee(text);
  } catch {
    throw new InvalidValueError(
      `${debug(text)} is not an addressee: give an Agent (agt_…), an Owner (own_…), or holder for the Session that holds the Task`,
    );
  }
}

export function namedAddressee(text: string): Addressee {
  const named =
    isIdentifier(text, "agt_") ||
    isIdentifier(text, "own_") ||
    (text.startsWith("holder:") && isIdentifier(text.slice("holder:".length), "thr_"));
  if (named) {
    return { named: text };
  }
  if (text === HOLDER) {
    throw new InvalidValueError(
      "this command names no Task, so it has no holder to address: give an Agent (agt_…) or an Owner (own_…)",
    );
  }
  throw new InvalidValueError(
    `${debug(text)} is not an addressee: give an Agent (agt_…) or an Owner (own_…)`,
  );
}

/** Whether a URL parses as Rust's `url` crate parses it, with an http or https scheme. */
function isHttpUrl(text: string): boolean {
  if (!URL.canParse(text)) {
    return false;
  }
  const scheme = new URL(text).protocol;
  return scheme === "http:" || scheme === "https:";
}

/** `TYPE=URL` or `TYPE=URL TITLE`: an address holds no space, so the title is what follows the first one. */
export function link(text: string): Link {
  const shape =
    "a Link is TYPE=URL or TYPE=URL TITLE, such as pull_request=https://github.com/example/website/pull/12";
  const equals = text.indexOf("=");
  if (equals < 0) {
    throw new InvalidValueError(`${debug(text)} has no '=': ${shape}`);
  }
  const kind = text.slice(0, equals);
  const type = kind.trim();
  if (!LINK_TYPES.has(type)) {
    throw new InvalidValueError(
      `${debug(kind)} is not a type of Link: give url, commit, file, issue, pull_request or thread, as in ${shape}`,
    );
  }
  const rest = text.slice(equals + 1).trim();
  const space = rest.search(/\s/);
  const url = space < 0 ? rest : rest.slice(0, space);
  const title = space < 0 ? undefined : rest.slice(space).trim();
  if (type === THREAD) {
    // A Link to a Thread or a Message of the Project holds its identifier in place of an address.
    if (!isIdentifier(url, "thr_") && !isIdentifier(url, "msg_")) {
      throw new InvalidValueError(
        `${debug(url)} is not a Thread (thr_…) or a Message (msg_…): a Link of type thread is thread=thr_…`,
      );
    }
  } else if (!isHttpUrl(url)) {
    // The API takes http and https addresses only.
    throw new InvalidValueError(
      `${debug(url)} is not an http or https address, such as https://…: ${shape}`,
    );
  }
  if (title !== undefined && Array.from(title).length > 200) {
    throw new InvalidValueError("the title of a Link has at most 200 characters");
  }
  return title === undefined ? { type, url } : { type, url, title };
}

/** The addressees given with `--to`, in the API's form, if any: `holder` becomes the holder of the
 * Task the command names. */
export function addressees(matches: Matches, operationId: string): Array<string> | undefined {
  const body = BODIES.get(operationId);
  const given = matches.get("to");
  if (!Array.isArray(given)) {
    return undefined;
  }
  const task =
    body !== undefined && "holder" in body && body.holder !== null
      ? matches.string(body.holder)
      : undefined;
  return given.map((each) => {
    const named =
      typeof each === "object" && each !== null && !Array.isArray(each) ? each.named : undefined;
    return typeof named === "string" ? named : `${HOLDER}:${task ?? ""}`;
  });
}

/** The Links given with `--link`, if any, each as {@link link} read it. */
export function links(matches: Matches): Array<Json> | undefined {
  const given = matches.get("link");
  return Array.isArray(given) ? given : undefined;
}
