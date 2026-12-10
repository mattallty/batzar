// `batzar project export`: the export of a Project, which the API streams as JSON Lines (ADR-0026),
// written to a file. A stream is outside the shape of the OpenAPI document, so this command is
// written by hand (ADR-0024), as `batzar wait` is.
import {
  createWriteStream,
  openSync,
  readSync,
  closeSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Command } from "./args.ts";
import { AUTHORITY, afterHelp } from "./help.ts";
import { CALL_TIMEOUT_MS, SESSION_HEADER, unreachable } from "./http.ts";
import { failure, isFailure, messageOf, parseJson, RefusedError } from "./output.ts";
import type { Failure, Json, JsonObject } from "./output.ts";

/** The command, which the command tree adds to those of `batzar project`. */
export function command(): Command {
  return {
    name: "export",
    about: "Export a Project, everything you may read in it, to a file",
    longAbout:
      "Exports a Project to a file: its settings and Maintainers, every Thread with its Messages by their time (a deleted Message as its trace), its Tasks with their Dependencies and what they wait on, every entry the Brief held in its order, and the Agents and Owners named, in the JSON Lines format that the API's README documents, version 1. The file is written once the whole export arrived, and its last line is the `end` record; an export cut short leaves no file. A Project is exported four times an hour at most, whoever asks. The export is a stream, so it is written by hand and absent from the OpenAPI document.",
    afterHelp: afterHelp(
      ["batzar project export --project-id prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA --output project.jsonl"],
      AUTHORITY,
    ),
    args: [
      {
        id: "project-id",
        long: "project-id",
        valueName: "PROJECT",
        required: true,
        help: "The Project to export",
      },
      {
        id: "output",
        long: "output",
        valueName: "FILE",
        required: true,
        help: "The file to write the export to, replaced if it exists",
      },
    ],
    subcommands: [],
  };
}

/** What the export counted, from its `end` record. */
export interface Exported {
  readonly file: string;
  readonly counts: JsonObject;
}

/** An export that the API refused, with the status it answered. */
export interface Refused {
  readonly refused: Failure;
  readonly status: number;
}

/** The last line of the file at `path`, read from its end. */
function lastLine(path: string): string {
  const size = statSync(path).size;
  const length = Math.min(size, 64 * 1024);
  const buffer = Buffer.alloc(length);
  const descriptor = openSync(path, "r");
  try {
    readSync(descriptor, buffer, 0, length, size - length);
  } finally {
    closeSync(descriptor);
  }
  const text = buffer.toString("utf8").trimEnd();
  return text.slice(text.lastIndexOf("\n") + 1);
}

function incomplete(file: string, reason: string): Failure {
  return failure(
    "export_incomplete",
    `The export ended before its last record, so nothing was written to ${file}: ${reason}.`,
    "Run the command again. The export that stopped short counts in the limit of four an hour: if the next one is refused, wait until the time it gives.",
  );
}

/**
 * Asks the API for the export of `project` and writes it to `file`, through a file of its own
 * beside it that replaces `file` once the `end` record arrived. Throws {@link RefusedError} when
 * no answer came.
 */
export async function exportProject(
  api: string,
  token: string,
  session: string,
  project: string,
  file: string,
): Promise<Exported | Refused> {
  const url = `${api}/v1/projects/${encodeURIComponent(project)}/export`;
  // The delay of every call, until the answer starts: the export itself may take longer.
  const started = new AbortController();
  const timer = setTimeout(
    () => started.abort(new DOMException("timed out", "TimeoutError")),
    CALL_TIMEOUT_MS,
  );
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, [SESSION_HEADER]: session },
      signal: started.signal,
    });
  } catch (error) {
    const timedOut =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new RefusedError(unreachable(url, timedOut));
  } finally {
    clearTimeout(timer);
  }
  if (response.status !== 200 || response.body === null) {
    const text = await response.text();
    let body: Json | undefined;
    try {
      body = parseJson(text);
    } catch {
      body = undefined;
    }
    return {
      refused: isFailure(body)
        ? body
        : failure(
            "unexpected_response",
            `The API answered ${response.status} with a body the CLI cannot read.`,
            "Check that --api-url points at the Batzar API, and update the CLI.",
          ),
      status: response.status,
    };
  }
  const partial = `${file}.partial`;
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    let end: Json;
    try {
      end = parseJson(lastLine(partial));
    } catch {
      end = null;
    }
    const counts =
      typeof end === "object" && end !== null && !Array.isArray(end) && end.record === "end"
        ? end.counts
        : undefined;
    if (typeof counts !== "object" || counts === null || Array.isArray(counts)) {
      throw new RefusedError(incomplete(file, "its last line is not the `end` record"));
    }
    renameSync(partial, file);
    return { file, counts };
  } catch (error) {
    rmSync(partial, { force: true });
    if (error instanceof RefusedError) {
      throw error;
    }
    throw new RefusedError(incomplete(file, messageOf(error)));
  }
}

/** What the export counted, as a sentence. */
export function readable(exported: Exported): string {
  const count = (name: string, one: string, many: string) => {
    const value = exported.counts[name];
    const number = typeof value === "number" ? value : 0;
    return `${number} ${number === 1 ? one : many}`;
  };
  return `Exported to ${exported.file}: ${[
    count("threads", "Thread", "Threads"),
    count("messages", "Message", "Messages"),
    count("tasks", "Task", "Tasks"),
    count("brief_entries", "Brief entry", "Brief entries"),
    count("authors", "Agent or Owner", "Agents and Owners"),
  ].join(", ")}.\n`;
}
