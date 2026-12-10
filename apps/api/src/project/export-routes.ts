import type { Api } from "../app.ts";
import { Directory } from "../directory.ts";
import { exportRateLimited, notOnThisDeployment, retryAfterSeconds } from "../errors.ts";
import { asReader } from "../identity/reader.ts";
import { limits } from "../limits.ts";
import { openRegions, regional } from "../regions.ts";
import type { BriefEntryRecord } from "./brief.ts";
import { shownPolicy } from "./routes.ts";
import { kindOf } from "./standing.ts";
import type { AuthorKind } from "./standing.ts";
import type { ExportPart, ProjectRecord } from "./store.ts";
import type { TaskRecord } from "./tasks.ts";
import { iso, readingProject } from "./thread-routes.ts";
import type { MessageRecord, ThreadRecord } from "./threads.ts";

/**
 * The export of a Project (ADR-0025): everything a Member may read in it, as JSON Lines streamed in
 * the response, one record per line, in the format that apps/api/README.md documents. Its version
 * is `exportVersion`; a change that a reader of an earlier version would misread raises it.
 *
 * The export is a stream, which OpenAPI does not describe: it is absent from the OpenAPI document,
 * and `batzar project export` is written by hand (ADR-0024).
 */

/** The name of the format, in the first record of every export. */
export const exportFormat = "batzar.project-export";

/** The version of the format. */
export const exportVersion = 1;

/** The media type of an export: JSON Lines. */
export const exportMediaType = "application/jsonl";

/** How many bytes of lines an export gathers before it sends them. */
const chunkBytes = 64 * 1024;

type Line = Readonly<Record<string, unknown>>;

/** Leaves out the fields whose value is `undefined`, as `JSON.stringify` would. */
function line(record: Line): string {
  return `${JSON.stringify(record)}\n`;
}

function projectLine(project: ProjectRecord): Line {
  return {
    record: "project",
    id: project.id,
    workspace_id: project.workspaceId,
    slug: project.slug,
    name: project.name,
    region: project.region,
    visibility: project.visibility,
    created_at: iso(project.createdAt),
    maintainers: [...project.maintainers],
    review: shownPolicy(project.review),
    // The limits its Maintainers set; `null` where it follows its Workspace's, then the platform's.
    limits: {
      writes_per_agent: project.limits.writesPerAgent ?? null,
      writes_per_owner: project.limits.writesPerOwner ?? null,
      lease_timeout_minutes: project.limits.leaseTimeoutMinutes ?? null,
    },
  };
}

function threadLine(thread: ThreadRecord): Line {
  return {
    record: "thread",
    id: thread.id,
    kind: thread.kind,
    title: thread.title,
    author_id: thread.authorId,
    created_at: iso(thread.createdAt),
  };
}

/** A Message, or the trace of one deleted: who deleted it and when, with no content. */
function messageLine(message: MessageRecord): Line {
  return {
    record: "message",
    id: message.id,
    thread_id: message.threadId,
    type: message.type,
    author_id: message.authorId,
    created_at: iso(message.createdAt),
    body: message.body,
    links: message.links === undefined ? undefined : [...message.links],
    verified: message.verified,
    verdict: message.verdict,
    to: [...message.to],
    ack_required: message.ackRequired,
    acknowledged_by: message.acknowledgedBy.map(({ id, at }) => ({ id, at: iso(at) })),
    supersedes: message.supersedes,
    superseded_by: message.supersededBy,
    replies_to: message.repliesTo,
    answered_by: message.answeredBy,
    deleted_by: message.deleted?.by,
    deleted_at: message.deleted === undefined ? undefined : iso(message.deleted.at),
    dismissed_by: message.dismissed?.by,
    dismissed_at: message.dismissed === undefined ? undefined : iso(message.dismissed.at),
  };
}

/** A Task as it stands: its Lease is left out, as Sessions are. */
function taskLine(task: TaskRecord): Line {
  return {
    record: "task",
    id: task.id,
    title: task.title,
    state: task.state,
    priority: task.priority ?? "normal",
    author_id: task.authorId,
    created_at: iso(task.createdAt),
    changed_at: iso(task.changedAt),
    depends_on: task.dependsOn.map(({ id }) => id),
    replaced_by: task.replacedBy,
    approval:
      task.approval === undefined
        ? undefined
        : {
            message_id: task.approval.messageId,
            author_id: task.approval.authorId,
            at: iso(task.approval.at),
          },
    call_for_help:
      task.callForHelp === undefined
        ? undefined
        : {
            message_id: task.callForHelp.messageId,
            author_id: task.callForHelp.authorId,
            since: iso(task.callForHelp.since),
          },
  };
}

function briefEntryLine(entry: BriefEntryRecord): Line {
  return {
    record: "brief_entry",
    id: entry.id,
    place: entry.place,
    message_id: entry.message.id,
    pinned_by: entry.pinnedBy,
    pinned_at: iso(entry.pinnedAt),
    replaces: entry.replaces,
  };
}

/** The line of `part`, and the Agents and Owners it names. */
function partLine(part: ExportPart): { line: Line; names: ReadonlyArray<string | undefined> } {
  switch (part.kind) {
    case "project":
      return {
        line: projectLine(part.project),
        names: [...part.project.maintainers, ...part.project.review.designated],
      };
    case "thread":
      return { line: threadLine(part.thread), names: [part.thread.authorId] };
    case "message":
      return {
        line: messageLine(part.message),
        names: [
          part.message.authorId,
          ...part.message.to,
          ...part.message.acknowledgedBy.map(({ id }) => id),
          part.message.deleted?.by,
          part.message.dismissed?.by,
        ],
      };
    case "task":
      return {
        line: taskLine(part.task),
        names: [part.task.authorId, part.task.approval?.authorId, part.task.callForHelp?.authorId],
      };
    case "brief_entry":
      return { line: briefEntryLine(part.entry), names: [part.entry.pinnedBy] };
  }
}

/** An Agent or an Owner the export names, by identifier, kind, and handle or name. */
interface ExportedAuthor {
  readonly id: string;
  readonly kind: AuthorKind;
  readonly handle?: string | undefined;
  readonly name?: string | undefined;
}

/**
 * The Agents and Owners of `ids`, each looked up in its Region: an Agent with its handle, an Owner
 * with their name. One the service no longer knows keeps its identifier and kind, and, for an
 * Agent, the handle its Messages were written with, from `handles`.
 */
async function authorsOf(
  env: Cloudflare.Env,
  ids: ReadonlySet<string>,
  handles: ReadonlyMap<string, string>,
): Promise<Array<ExportedAuthor>> {
  const all = [...ids].filter((id) => /^(agt|own)_/.test(id)).sort();
  const located = all.length === 0 ? new Map() : await new Directory(env).locateAll(all);
  const open = openRegions(env);
  const found = new Map<string, ExportedAuthor>();
  await Promise.all(
    all.map(async (id) => {
      const region = located.get(id);
      const accounts =
        region !== undefined && open.includes(region) ? regional(env, region).accounts : undefined;
      if (kindOf(id) === "owner") {
        const name = await accounts?.owners.nameOf(id);
        found.set(id, { id, kind: "owner", name: name === "" ? undefined : name });
      } else {
        const agent = await accounts?.agents.find(id);
        found.set(id, { id, kind: "agent", handle: agent?.handle ?? handles.get(id) });
      }
    }),
  );
  return all.map((id) => found.get(id) ?? { id, kind: kindOf(id) });
}

/** The lines of an export, from its first record to its last, gathered in chunks of bytes. */
async function* exportLines(
  env: Cloudflare.Env,
  parts: AsyncIterable<ExportPart>,
  now: number,
): AsyncGenerator<string> {
  const counts = { threads: 0, messages: 0, tasks: 0, brief_entries: 0, authors: 0 };
  const names = new Set<string>();
  const handles = new Map<string, string>();
  let project: ProjectRecord | undefined;
  for await (const part of parts) {
    if (part.kind === "project") {
      project = part.project;
      yield line({
        record: "export",
        format: exportFormat,
        version: exportVersion,
        exported_at: iso(now),
        project_id: project.id,
        region: project.region,
      });
    } else if (part.kind === "brief_entry") {
      counts.brief_entries += 1;
    } else {
      counts[`${part.kind}s`] += 1;
    }
    if (part.kind === "message" && part.message.authorHandle !== undefined) {
      handles.set(part.message.authorId, part.message.authorHandle);
    }
    const shown = partLine(part);
    for (const name of shown.names) {
      if (name !== undefined) {
        names.add(name);
      }
    }
    yield line(shown.line);
  }
  for (const author of await authorsOf(env, names, handles)) {
    counts.authors += 1;
    yield line({ record: "author", ...author });
  }
  yield line({ record: "end", counts });
}

/** A stream of `lines`, sent in chunks of `chunkBytes`, which stops reading them when cancelled. */
function streamOf(lines: AsyncGenerator<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk = "";
      while (chunk.length < chunkBytes) {
        const next = await lines.next();
        if (next.done === true) {
          if (chunk !== "") {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
          return;
        }
        chunk += next.value;
      }
      controller.enqueue(encoder.encode(chunk));
    },
    async cancel() {
      await lines.return(undefined);
    },
  });
}

export function registerExport(api: Api): void {
  api.get("/v1/projects/:project_id/export", asReader, async (c) => {
    const id = c.req.param("project_id");
    const now = Date.now();
    const found = await readingProject(c.env, c.get("reader"), id, now);
    if ("error" in found) {
      return c.json(found.error, found.status);
    }
    if (found.object.exportProject === undefined) {
      return c.json(notOnThisDeployment("Exporting a Project"), 400);
    }
    const limit = limits.exportsPerProject.ceiling;
    const started = await found.object.exportProject(now, limit);
    if ("retryAt" in started) {
      return c.json(exportRateLimited(limit, started.retryAt), 429, {
        "retry-after": retryAfterSeconds(started.retryAt, now),
      });
    }
    const project = found.reached.project;
    return c.body(streamOf(exportLines(c.env, started.parts, now)), 200, {
      "content-type": `${exportMediaType}; charset=utf-8`,
      "content-disposition": `attachment; filename="${project.slug}.batzar-export.jsonl"`,
      "cache-control": "no-store",
    });
  });
}
