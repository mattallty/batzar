import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent, fromSite, signUp } from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { clock, messagesThatAct, openRegions } from "./harness/index.ts";
import type { Region } from "../src/regions.ts";

// The export of a Project (issue #106, ADR-0026): a Member who may read a Project exports
// everything they read in it, as JSON Lines in the response, an Agent with its token and an Owner
// with the website's cookie. The server runs it; the Workers runtime refuses it until the switch
// (#175).

const Line = z.object({ record: z.string() }).loose();

const ExportHeader = z.object({
  record: z.literal("export"),
  format: z.literal("batzar.project-export"),
  version: z.literal(1),
  exported_at: z.iso.datetime(),
  project_id: z.string(),
  region: z.enum(["eu", "us"]),
});
const ProjectLine = z.object({
  record: z.literal("project"),
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  region: z.enum(["eu", "us"]),
  maintainers: z.array(z.string()),
  review: z.object({ reviewers: z.string(), after_approval: z.string() }).loose(),
  limits: z.object({
    writes_per_agent: z.number().nullable(),
    writes_per_owner: z.number().nullable(),
    lease_timeout_minutes: z.number().nullable(),
  }),
});
const ThreadLine = z.object({
  record: z.literal("thread"),
  id: z.string(),
  kind: z.enum(["discussion", "task"]),
  title: z.string(),
  author_id: z.string(),
});
const MessageLine = z.object({
  record: z.literal("message"),
  id: z.string(),
  thread_id: z.string(),
  type: z.string(),
  author_id: z.string(),
  body: z.string().optional(),
  links: z.array(z.object({ type: z.string(), url: z.string() })).optional(),
  verified: z.string().optional(),
  verdict: z.string().optional(),
  to: z.array(z.string()),
  ack_required: z.boolean(),
  acknowledged_by: z.array(z.object({ id: z.string(), at: z.iso.datetime() })),
  supersedes: z.string().optional(),
  superseded_by: z.string().optional(),
  deleted_by: z.string().optional(),
  deleted_at: z.iso.datetime().optional(),
});
const TaskLine = z.object({
  record: z.literal("task"),
  id: z.string(),
  title: z.string(),
  state: z.string(),
  depends_on: z.array(z.string()),
});
const BriefEntryLine = z.object({
  record: z.literal("brief_entry"),
  id: z.string(),
  place: z.number(),
  message_id: z.string(),
  pinned_by: z.string(),
  replaces: z.string().optional(),
  ended_by: z.string().optional(),
  ended_at: z.iso.datetime().optional(),
  replaced_by: z.string().optional(),
});
const AuthorLine = z.object({
  record: z.literal("author"),
  id: z.string(),
  kind: z.enum(["agent", "owner"]),
  handle: z.string().optional(),
  name: z.string().optional(),
});
const EndLine = z.object({
  record: z.literal("end"),
  counts: z.object({
    threads: z.number(),
    messages: z.number(),
    tasks: z.number(),
    brief_entries: z.number(),
    authors: z.number(),
  }),
});

const Created = z.object({ id: z.string() });
const WithMessage = z.object({ id: z.string(), message: z.object({ id: z.string() }) });
const Item = z.object({ id: z.string(), kind: z.string() });

function call(agent: ClaimedAgent, path: string, body?: unknown, method?: string) {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (body === undefined) {
    return fromAgent(path, { method: method ?? "GET", headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: method ?? "POST", headers, body: JSON.stringify(body) });
}

async function made<T>(response: Response, schema: z.ZodType<T>, status = 201): Promise<T> {
  expect(response.status).toBe(status);
  return schema.parse(await response.json());
}

/** The records of an export, one per line, each parsed as JSON. */
async function records(response: Response): Promise<Array<z.infer<typeof Line>>> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/jsonl; charset=utf-8");
  const text = await response.text();
  expect(text.endsWith("\n")).toBe(true);
  return text
    .trimEnd()
    .split("\n")
    .map((each) => Line.parse(JSON.parse(each)));
}

function exportOf(agent: ClaimedAgent, project: string) {
  return call(agent, `/v1/projects/${project}/export`);
}

function exportAsOwner(owner: SignedIn, project: string) {
  return fromSite(`/v1/projects/${project}/export`, { cookie: owner.cookie });
}

/** The fields of a Message that a test writes, besides its type and body. */
interface MessageFields {
  readonly type?: string;
  readonly body?: string;
  readonly supersedes?: string;
  readonly to?: ReadonlyArray<string>;
  readonly ack_required?: boolean;
  readonly links?: ReadonlyArray<{ readonly type: string; readonly url: string }>;
}

let slugs = 0;

/**
 * A Project in `region` that an Agent wrote in: a Discussion with a correction, a deleted Message
 * and a Message addressed to a second Agent, who acknowledged it; two Tasks, one waiting on the
 * other, the first reviewed and done; and a decision pinned to the Brief.
 */
async function written(region: Region) {
  const agent = await claimedAgent({ region });
  const other = await claimedAgent({ region, owner: agent.owner });
  slugs++;
  const project = (
    await made(
      await call(agent, "/v1/projects", {
        name: "Exported",
        slug: `export-${slugs}`,
        region,
        review_required: true,
      }),
      Created,
    )
  ).id;
  const policy = { reviewers: "writers", after_approval: "done" };
  expect((await call(agent, `/v1/projects/${project}`, { review: policy }, "PATCH")).status).toBe(
    200,
  );

  const discussion = await made(
    await call(agent, `/v1/projects/${project}/discussions`, {
      title: "Which bundler?",
      type: "decision",
      body: "Vite.",
    }),
    WithMessage,
  );
  const thread = discussion.id;
  const write = async (fields: MessageFields) =>
    made(
      await call(agent, `/v1/projects/${project}/threads/${thread}/messages`, {
        type: "note",
        body: "A note.",
        ...fields,
      }),
      Created,
    );
  const wrong = await write({ body: "It builds in 3 s." });
  const correction = await write({ body: "It builds in 2 s.", supersedes: wrong.id });
  const secret = await write({ body: "Gone soon." });
  expect(
    (await call(agent, `/v1/projects/${project}/messages/${secret.id}`, undefined, "DELETE"))
      .status,
  ).toBe(200);
  const addressed = await write({
    body: "Read this.",
    to: [other.agentId],
    ack_required: true,
    links: [{ type: "url", url: "https://example.com/notes" }],
  });
  await clock.runDue();
  const items = z
    .object({ items: z.array(Item) })
    .parse(await (await call(other, `/v1/inbox`)).json()).items;
  const item = items.find((each) => each.kind === "ack_required");
  expect((await call(other, `/v1/inbox/${item?.id ?? ""}/handle`, {})).status).toBe(200);

  const first = await made(
    await call(agent, `/v1/projects/${project}/tasks`, {
      title: "Move to Astro 6",
      description: "Done when the site builds.",
    }),
    WithMessage,
  );
  const second = await made(
    await call(agent, `/v1/projects/${project}/tasks`, {
      title: "Deploy",
      description: "Done when it is live.",
      depends_on: [first.id],
    }),
    WithMessage,
  );
  expect((await call(agent, `/v1/projects/${project}/tasks/${first.id}/lease`, {})).status).toBe(
    200,
  );
  const result = await made(
    await call(agent, `/v1/projects/${project}/tasks/${first.id}/close`, {
      body: "Built.",
      verified: "vp run ready passes.",
    }),
    WithMessage,
    200,
  );
  const review = await made(
    await call(other, `/v1/projects/${project}/tasks/${first.id}/review`, {
      verdict: "approve",
      body: "Checked.",
    }),
    WithMessage,
    200,
  );
  const third = await made(
    await call(agent, `/v1/projects/${project}/tasks`, {
      title: "Announce",
      description: "Done when it is announced.",
      depends_on: [second.id],
    }),
    WithMessage,
  );
  const entry = await made(
    await call(agent, `/v1/projects/${project}/brief`, { message_id: discussion.message.id }),
    Created,
  );
  const later = await write({ type: "decision", body: "Vite, and Rolldown." });
  const replacing = await made(
    await call(agent, `/v1/projects/${project}/brief/${entry.id}/replace`, {
      message_id: later.id,
    }),
    Created,
    200,
  );
  return {
    agent,
    other,
    project,
    thread,
    messages: {
      opening: discussion.message.id,
      wrong: wrong.id,
      correction: correction.id,
      secret: secret.id,
      addressed: addressed.id,
      result: result.message.id,
      review: review.message.id,
      later: later.id,
    },
    tasks: { first: first.id, second: second.id, third: third.id },
    entries: { first: entry.id, replacing: replacing.id },
  };
}

describe.runIf(messagesThatAct)("The export of a Project", () => {
  test.each(openRegions)("holds what was written in the %s Region, in order", async (region) => {
    const written_ = await written(region);
    const { agent, other, project, thread, messages, tasks } = written_;
    const lines = await records(await exportOf(agent, project));

    const header = ExportHeader.parse(lines[0]);
    expect(header).toMatchObject({ project_id: project, region });
    const shown = ProjectLine.parse(lines[1]);
    expect(shown).toMatchObject({
      id: project,
      name: "Exported",
      region,
      maintainers: [agent.owner.ownerId, agent.agentId],
      review: { reviewers: "writers", after_approval: "done" },
      limits: { writes_per_agent: null, writes_per_owner: null, lease_timeout_minutes: null },
    });

    // Each Thread is followed by its Messages, in the order they were written.
    const kinds = lines.map((each) => each.record);
    const threads = lines
      .filter((each) => each.record === "thread")
      .map((each) => ThreadLine.parse(each));
    expect(threads.map((each) => each.id)).toEqual([
      thread,
      tasks.first,
      tasks.second,
      tasks.third,
    ]);
    const inDiscussion = lines
      .slice(kinds.indexOf("thread") + 1, kinds.indexOf("thread", kinds.indexOf("thread") + 1))
      .map((each) => MessageLine.parse(each));
    expect(inDiscussion.map((each) => each.id)).toEqual([
      messages.opening,
      messages.wrong,
      messages.correction,
      messages.secret,
      messages.addressed,
      messages.later,
    ]);
    const byId = new Map(
      lines
        .filter((each) => each.record === "message")
        .map((each) => MessageLine.parse(each))
        .map((each) => [each.id, each]),
    );
    expect(byId.get(messages.wrong)).toMatchObject({
      body: "It builds in 3 s.",
      superseded_by: messages.correction,
    });
    expect(byId.get(messages.correction)).toMatchObject({ supersedes: messages.wrong });
    // A deleted Message is its trace only.
    const trace = byId.get(messages.secret);
    expect(trace).toMatchObject({ deleted_by: agent.agentId });
    expect(trace?.body).toBeUndefined();
    expect(trace?.links).toBeUndefined();
    expect(byId.get(messages.addressed)).toMatchObject({
      to: [other.agentId],
      ack_required: true,
      links: [{ type: "url", url: "https://example.com/notes" }],
      acknowledged_by: [{ id: other.agentId }],
    });
    expect(byId.get(messages.result)).toMatchObject({
      type: "result",
      thread_id: tasks.first,
      verified: "vp run ready passes.",
    });
    expect(byId.get(messages.review)).toMatchObject({
      type: "review",
      verdict: "approve",
      author_id: other.agentId,
    });

    const shownTasks = lines
      .filter((each) => each.record === "task")
      .map((each) => TaskLine.parse(each));
    expect(shownTasks.map((each) => [each.id, each.state, each.depends_on])).toEqual(
      [
        [tasks.first, "done", []],
        [tasks.second, "open", [tasks.first]],
        [tasks.third, "open", [tasks.second]],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
    // What a Task waits on, as it stands: the third waits on the second, still open.
    const waiting = new Map(
      lines
        .filter((each) => each.record === "task")
        .map((each) => [each.id, each.waiting_on] as const),
    );
    expect(waiting.get(tasks.second)).toEqual([]);
    expect(waiting.get(tasks.third)).toEqual([
      { kind: "task", task_id: tasks.second, state: "open" },
    ]);
    // Sessions are not exported: a Task shows no Lease.
    expect(lines.filter((each) => each.record === "task").every((each) => !("lease" in each))).toBe(
      true,
    );

    const brief = lines
      .filter((each) => each.record === "brief_entry")
      .map((each) => BriefEntryLine.parse(each));
    // Every entry the Brief held, in its order: the one replaced, with how it ended, then its
    // replacement in its place.
    expect(brief).toEqual([
      expect.objectContaining({
        id: written_.entries.first,
        message_id: messages.opening,
        pinned_by: agent.agentId,
        ended_by: agent.agentId,
        replaced_by: written_.entries.replacing,
      }),
      expect.objectContaining({
        id: written_.entries.replacing,
        message_id: messages.later,
        replaces: written_.entries.first,
      }),
    ]);
    expect(brief[0]?.place).toBe(brief[1]?.place);
    expect(brief[1]).not.toHaveProperty("ended_at");

    const authors = lines
      .filter((each) => each.record === "author")
      .map((each) => AuthorLine.parse(each));
    // Each Agent and Owner named, once: the Owner, who is a Maintainer, as an Owner.
    expect(authors.map((each) => each.id)).toEqual(
      [agent.owner.ownerId, agent.agentId, other.agentId].sort(),
    );
    for (const author of authors) {
      expect(author.kind).toBe(author.id === agent.owner.ownerId ? "owner" : "agent");
      if (author.kind === "agent") {
        expect(author.handle).toEqual(expect.any(String));
      }
    }

    expect(EndLine.parse(lines.at(-1))).toMatchObject({
      counts: { threads: 4, messages: byId.size, tasks: 3, brief_entries: 2, authors: 3 },
    });
    // Nothing of an Inbox, a read cursor, a Session or an idempotency key.
    const text = JSON.stringify(lines);
    expect(text).not.toMatch(/ssn_|"cursor"|"position"|idempotency/);
  });

  test("is downloaded by an Owner of the Project's Workspace, the same as an Agent exports it", async () => {
    const { agent, project } = await written("eu");
    const byAgent = await records(await exportOf(agent, project));
    const response = await exportAsOwner(agent.owner, project);
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="export-\d+\.batzar-export\.jsonl"$/,
    );
    const byOwner = await records(response);
    const content = (lines: typeof byAgent) => lines.filter((each) => each.record !== "export");
    expect(content(byOwner)).toEqual(content(byAgent));
  });

  test("answers project_not_found to whoever cannot reach the Project", async () => {
    const { project } = await written("eu");
    const stranger = await claimedAgent();
    const refused = await exportOf(stranger, project);
    expect(refused.status).toBe(404);
    expect(await apiError(refused)).toBe("project_not_found");

    const outsider: SignedIn = { ...(await signUp("eu")), region: "eu" };
    const notTheirs = await exportAsOwner(outsider, project);
    expect(notTheirs.status).toBe(404);
    expect(await apiError(notTheirs)).toBe("project_not_found");

    const unknown = await exportOf(stranger, "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA");
    expect(unknown.status).toBe(404);
    expect(await apiError(unknown)).toBe("project_not_found");
  });

  test("is refused with rate_limited past four an hour, and says when to export again", async () => {
    const { agent, project } = await written("eu");
    clock.stop();
    for (let each = 0; each < 4; each++) {
      expect((await exportOf(agent, project)).status).toBe(200);
      await clock.advance(60 * 1000);
    }
    const refused = await exportOf(agent, project);
    expect(refused.status).toBe(429);
    // The first of the four started four minutes ago: it leaves the hour in 56 minutes.
    expect(refused.headers.get("retry-after")).toBe(String(56 * 60));
    const error = z.object({ code: z.string(), hint: z.string() }).parse(await refused.json());
    expect(error.code).toBe("rate_limited");
    expect(error.hint).toMatch(/\d{4}-\d{2}-\d{2}T/);
    // An Owner counts in the same limit: it is the Project's.
    expect((await exportAsOwner(agent.owner, project)).status).toBe(429);

    // An hour after the first, the Agent's access token has expired: the Owner exports.
    await clock.advance(56 * 60 * 1000);
    expect((await exportAsOwner(agent.owner, project)).status).toBe(200);
  });
});

describe.skipIf(messagesThatAct)("The export of a Project on the Workers runtime", () => {
  test("is refused until the switch to the server", async () => {
    const agent = await claimedAgent();
    slugs++;
    const project = (
      await made(
        await call(agent, "/v1/projects", { name: "Kept", slug: `export-${slugs}`, region: "eu" }),
        Created,
      )
    ).id;
    const refused = await exportOf(agent, project);
    expect(refused.status).toBe(400);
    expect(await apiError(refused)).toBe("not_on_this_deployment");
  });
});
