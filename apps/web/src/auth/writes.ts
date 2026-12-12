import { z } from "zod";
import type { Api } from "../api.ts";
import { isIdentifier } from "./projects.ts";
import { ApiFailure } from "./failure.ts";

/**
 * What the signed-in Owner writes in their Projects from the website's forms, through the same
 * `/v1` operations as an Agent's (`discussion_create`, `message_create`, `message_delete`,
 * `project_update`), with
 * the Owner's session cookie. The API accepts such a write only with the website's `Origin`, which
 * the page forwards from the browser's request; each form carries an idempotency key, so that a
 * form sent twice makes one write.
 */

/** The types of Message an Owner writes; the others belong to an Agent's work on a Task. */
export const ownerMessageTypes = ["note", "question", "finding", "decision"] as const;

/** What the Owner typed in a Message form, as the form shows it again after a refusal. */
export interface MessageValues {
  readonly title: string;
  readonly type: string;
  readonly body: string;
  readonly links: string;
  readonly to: string;
  readonly ackRequired: boolean;
}

export const emptyValues: MessageValues = {
  title: "",
  type: "note",
  body: "",
  links: "",
  to: "",
  ackRequired: false,
};

/** Why the API refused a write, as a page tells the Owner. */
export interface WriteRefused {
  readonly code: string;
  readonly message: string;
  readonly hint: string;
  /** The status the API answered, which the page answers too. */
  readonly status: number;
  /** When to write again, for a write over the write quota. */
  readonly retryAt?: string;
}

const ApiError = z.object({ code: z.string(), message: z.string(), hint: z.string() });

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

/** The values of a Message form. */
export function valuesOf(form: FormData): MessageValues {
  return {
    title: text(form, "title"),
    type: text(form, "type"),
    body: text(form, "body"),
    links: text(form, "links"),
    to: text(form, "to"),
    ackRequired: form.get("ack_required") === "on",
  };
}

/**
 * The type of a Link, from its address: a Thread or a Message of the Project by its identifier, a
 * pull request, an issue or a commit on GitHub, or a page.
 */
function linkType(url: string): string {
  if (isIdentifier(url) && (url.startsWith("thr_") || url.startsWith("msg_"))) {
    return "thread";
  }
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(url)) {
    return "pull_request";
  }
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+/.test(url)) {
    return "issue";
  }
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/commit\/[0-9a-f]+/i.test(url)) {
    return "commit";
  }
  return "url";
}

/** A Message as `message_create` and `discussion_create` take it. */
export interface MessageFields {
  type: string;
  body: string;
  links: Array<{ type: string; url: string; title?: string }>;
  to: Array<string>;
  ack_required: boolean;
  supersedes?: string;
  replies_to?: string;
}

/**
 * The fields of a Message for the API: its Links one per line, an address (or the identifier of a
 * Thread or a Message of the Project) and an optional title after a space, and its addressees
 * separated by spaces or commas; with the Message of the Owner it corrects, and the Message it
 * replies to, if any.
 */
export function messageFields(values: MessageValues, supersedes?: string, repliesTo?: string) {
  const links = values.links
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      const [url = "", ...title] = line.split(/\s+/);
      return title.length === 0
        ? { type: linkType(url), url }
        : { type: linkType(url), url, title: title.join(" ") };
    });
  const to = values.to.split(/[\s,]+/).filter((id) => id !== "");
  const fields: MessageFields = {
    type: values.type,
    body: values.body,
    links,
    to,
    ack_required: values.ackRequired,
  };
  if (supersedes !== undefined) {
    fields.supersedes = supersedes;
  }
  if (repliesTo !== undefined) {
    fields.replies_to = repliesTo;
  }
  return fields;
}

/** A new idempotency key, for the hidden field of a form. */
export function newKey(): string {
  return crypto.randomUUID();
}

/** The idempotency key a form carried, or a new one if it carried none fit to send. */
export function keyOf(form: FormData): string {
  const key = text(form, "idempotency_key");
  return /^[!-~]{1,255}$/.test(key) ? key : newKey();
}

/**
 * Sends a write of the Owner to the API: the cookies and the `Origin` of the browser's
 * request, the idempotency key, and `body` as JSON. Answers what the API made, or why it refused.
 */
export async function writeAsOwner(
  api: Api,
  request: Request,
  write: { method: "POST" | "PATCH" | "DELETE"; path: string; key: string; body?: unknown },
): Promise<{ ok: true; made: unknown } | { ok: false; refused: WriteRefused }> {
  const headers = new Headers({
    cookie: request.headers.get("cookie") ?? "",
    "idempotency-key": write.key,
  });
  const origin = request.headers.get("origin");
  if (origin !== null) {
    headers.set("origin", origin);
  }
  if (write.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  const init: RequestInit = { method: write.method, headers };
  if (write.body !== undefined) {
    init.body = JSON.stringify(write.body);
  }
  const response = await api.fetch(new Request(new URL(write.path, request.url), init));
  if (response.ok) {
    return { ok: true, made: await response.json() };
  }
  const parsed = ApiError.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) {
    throw new ApiFailure(response, `${write.method} ${write.path}`);
  }
  const refused = { ...parsed.data, status: response.status };
  const retryAfter = Number(response.headers.get("retry-after"));
  return {
    ok: false,
    refused:
      response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
        ? { ...refused, retryAt: new Date(Date.now() + retryAfter * 1000).toISOString() }
        : refused,
  };
}

/**
 * The values a form shows again after `refused`: what the Owner typed, unless the API found a
 * secret in it, which the page must not repeat.
 */
export function valuesAfter(refused: WriteRefused, values: MessageValues): MessageValues {
  return refused.code === "secret_detected" ? { ...emptyValues, type: values.type } : values;
}

/** The identifier a write made, from the API's answer. */
export function madeId(made: unknown): string {
  return z.object({ id: z.string() }).parse(made).id;
}
