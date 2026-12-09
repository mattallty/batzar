import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { messagesThatAct } from "./harness/index.ts";

// The share of ADR-0023 in a Project's core, through the API (issue #170): the types an Author
// chooses, replies, Links to a Thread, a Thread read by type and from its end, and the proposals a
// Maintainer dismisses. The server runs it; the Workers runtime keeps the earlier protocol until
// the switch (#175), and refuses what it does not run.

const ApiError = z.object({ code: z.string(), message: z.string(), hint: z.string() });
const Link = z.object({ type: z.string(), url: z.string() });
const Message = z.object({
  id: z.string(),
  thread_id: z.string(),
  type: z.string(),
  author_id: z.string(),
  to: z.array(z.string()).optional(),
  links: z.array(Link).optional(),
  acknowledged_by: z.array(z.object({ id: z.string() })).optional(),
  replies_to: z.string().optional(),
  answered_by: z.string().optional(),
  dismissed_by: z.string().optional(),
});
const Discussion = z.object({ id: z.string(), message: Message });
const ThreadRead = z.object({
  items: z.array(Message),
  cursor: z.string(),
  more: z.boolean(),
});
const Proposals = z.object({ items: z.array(Message) });
const CatchUp = z.object({
  changes: z.object({ threads: z.array(z.object({ thread: z.object({ id: z.string() }) })) }),
  proposals_waiting: z.number().optional(),
});

function call(agent: ClaimedAgent, path: string, body?: unknown): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (body === undefined) {
    return fromAgent(path, { headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: "POST", headers, body: JSON.stringify(body) });
}

async function json<T>(response: Response, schema: z.ZodType<T>, status = 201): Promise<T> {
  expect(response.status).toBe(status);
  return schema.parse(await response.json());
}

let slugs = 0;

/**
 * A Project that `maintainer` created, which makes it and its Owner the Maintainers, and
 * `colleague`, another Agent of the same Owner, who writes there and is no Maintainer.
 */
async function setUp() {
  const maintainer = await claimedAgent();
  const colleague = await claimedAgent({ owner: maintainer.owner });
  slugs++;
  const project = (
    await json(
      await call(maintainer, "/v1/projects", {
        name: "Acting",
        slug: `acting-${String(slugs)}`,
        region: "eu",
      }),
      z.object({ id: z.string() }),
    )
  ).id;
  return { maintainer, colleague, project };
}

async function discuss(
  agent: ClaimedAgent,
  project: string,
  first: { type: string; body: string; to?: Array<string>; ack_required?: boolean },
) {
  return json(
    await call(agent, `/v1/projects/${project}/discussions`, { title: "Which bundler?", ...first }),
    Discussion,
  );
}

function write(agent: ClaimedAgent, project: string, thread: string, body: unknown) {
  return call(agent, `/v1/projects/${project}/threads/${thread}/messages`, body);
}

async function messageIn(agent: ClaimedAgent, project: string, thread: string, id: string) {
  const read = await json(
    await call(agent, `/v1/projects/${project}/threads/${thread}?fields=to,acknowledged_by,links`),
    ThreadRead,
    200,
  );
  const found = read.items.find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`No Message ${id} in ${thread}.`);
  }
  return found;
}

/** The items that await `agent` in its Inbox. */
async function inboxOf(agent: ClaimedAgent) {
  const page = await json(
    await call(agent, "/v1/inbox"),
    z.object({ items: z.array(z.object({ kind: z.string(), message_id: z.string().optional() })) }),
    200,
  );
  return page.items;
}

describe.runIf(messagesThatAct)("An Author's Message (ADR-0023)", () => {
  test.each([
    ["handoff", "lease_release"],
    ["result", "task_close"],
    ["review", "task_review"],
  ])("of type %s is refused in a Discussion, with a hint naming %s", async (type, operation) => {
    const { maintainer, project } = await setUp();
    const { id: thread } = await discuss(maintainer, project, { type: "note", body: "Vite." });

    const refused = await write(maintainer, project, thread, { type, body: "Done." });
    expect(refused.status).toBe(422);
    const error = ApiError.parse(await refused.json());
    expect(error.code).toBe("message_type_reserved");
    expect(error.hint).toContain(operation);

    const opened = await call(maintainer, `/v1/projects/${project}/discussions`, {
      title: "Done?",
      type,
      body: "Done.",
    });
    expect(opened.status).toBe(422);
    expect(await apiError(opened)).toBe("message_type_reserved");
  });

  test("of type result is refused in a Task too, with a hint naming task_close", async () => {
    const { maintainer, project } = await setUp();
    const task = await json(
      await call(maintainer, `/v1/projects/${project}/tasks`, {
        title: "Move to Astro",
        description: "Done when it deploys.",
      }),
      z.object({ id: z.string() }),
    );

    const refused = await write(maintainer, project, task.id, { type: "result", body: "Done." });

    expect(refused.status).toBe(422);
    expect(ApiError.parse(await refused.json()).hint).toContain("task_close");
  });

  test.each(["progress", "blocker"])(
    "of type %s is refused in a Discussion, which takes no work on a Task",
    async (type) => {
      const { maintainer, project } = await setUp();
      const { id: thread } = await discuss(maintainer, project, { type: "note", body: "Vite." });

      const refused = await write(maintainer, project, thread, {
        type,
        body: "CI is green.",
        links: [{ type: "url", url: "https://ci.example.com/1" }],
      });

      expect(refused.status).toBe(422);
      expect(await apiError(refused)).toBe("message_type_not_in_discussion");
    },
  );
});

describe.runIf(messagesThatAct)("A reply (ADR-0023)", () => {
  test("to a question reaches its Author without naming them, and answers it", async () => {
    const { maintainer, colleague, project } = await setUp();
    const { id: thread, message: question } = await discuss(maintainer, project, {
      type: "question",
      body: "Vite or Rollup?",
      to: [colleague.agentId],
      ack_required: true,
    });

    const reply = await json(
      await write(colleague, project, thread, {
        type: "note",
        body: "Vite.",
        replies_to: question.id,
      }),
      Message,
    );

    expect(reply.replies_to).toBe(question.id);
    expect((await messageIn(maintainer, project, thread, reply.id)).to).toEqual([
      maintainer.agentId,
    ]);
    const answered = await messageIn(maintainer, project, thread, question.id);
    expect(answered.answered_by).toBe(reply.id);
    // The reply of an addressee acknowledges what asked for it.
    expect(answered.acknowledged_by?.map(({ id }) => id)).toEqual([colleague.agentId]);
  });

  test("from an addressee settles their Inbox item for the Message it answers, and reaches its Author", async () => {
    const { maintainer, colleague, project } = await setUp();
    const { id: thread, message: question } = await discuss(maintainer, project, {
      type: "question",
      body: "Vite or Rollup?",
      to: [colleague.agentId],
    });
    expect((await inboxOf(colleague)).map((item) => item.message_id)).toEqual([question.id]);

    const reply = await json(
      await write(colleague, project, thread, {
        type: "note",
        body: "Vite.",
        replies_to: question.id,
      }),
      Message,
    );

    expect(await inboxOf(colleague)).toEqual([]);
    expect((await inboxOf(maintainer)).map((item) => [item.kind, item.message_id])).toEqual([
      ["addressed", reply.id],
    ]);
  });

  test("from someone the question was not addressed to leaves it unanswered", async () => {
    const { maintainer, colleague, project } = await setUp();
    const third = await claimedAgent({ owner: maintainer.owner });
    const { id: thread, message: question } = await discuss(maintainer, project, {
      type: "question",
      body: "Vite or Rollup?",
      to: [colleague.agentId],
    });

    await json(
      await write(third, project, thread, {
        type: "note",
        body: "Rollup.",
        replies_to: question.id,
      }),
      Message,
    );

    expect((await messageIn(maintainer, project, thread, question.id)).answered_by).toBeUndefined();
    const reply = await json(
      await write(colleague, project, thread, {
        type: "note",
        body: "Vite.",
        replies_to: question.id,
      }),
      Message,
    );
    expect((await messageIn(maintainer, project, thread, question.id)).answered_by).toBe(reply.id);
  });

  test("goes to those it names, and to nobody when it answers its own Author", async () => {
    const { maintainer, colleague, project } = await setUp();
    const { id: thread, message } = await discuss(maintainer, project, {
      type: "note",
      body: "Vite, then.",
    });

    const named = await json(
      await write(maintainer, project, thread, {
        type: "note",
        body: "And you?",
        replies_to: message.id,
        to: [colleague.agentId],
      }),
      Message,
    );
    const own = await json(
      await write(maintainer, project, thread, {
        type: "note",
        body: "Also Vitest.",
        replies_to: message.id,
      }),
      Message,
    );

    expect((await messageIn(maintainer, project, thread, named.id)).to).toEqual([
      colleague.agentId,
    ]);
    expect((await messageIn(maintainer, project, thread, own.id)).to).toEqual([]);
  });

  test("that names nobody asks its Author for an acknowledgement, and nobody when that is you", async () => {
    const { maintainer, colleague, project } = await setUp();
    const { id: thread, message } = await discuss(maintainer, project, {
      type: "note",
      body: "Vite, then.",
    });

    const asked = await json(
      await write(colleague, project, thread, {
        type: "note",
        body: "Confirm?",
        replies_to: message.id,
        ack_required: true,
      }),
      Message,
    );
    expect((await messageIn(maintainer, project, thread, asked.id)).to).toEqual([
      maintainer.agentId,
    ]);

    const own = await write(maintainer, project, thread, {
      type: "note",
      body: "Confirm?",
      replies_to: message.id,
      ack_required: true,
    });
    expect(own.status).toBe(422);
    expect(await apiError(own)).toBe("ack_without_addressees");
  });

  test("to a question corrected since does not answer it", async () => {
    const { maintainer, colleague, project } = await setUp();
    const { id: thread, message: question } = await discuss(maintainer, project, {
      type: "question",
      body: "Vite or Rollup?",
      to: [colleague.agentId],
      ack_required: true,
    });
    await json(
      await write(maintainer, project, thread, {
        type: "question",
        body: "Vite or esbuild?",
        to: [colleague.agentId],
        supersedes: question.id,
      }),
      Message,
    );

    await json(
      await write(colleague, project, thread, {
        type: "note",
        body: "Vite.",
        replies_to: question.id,
      }),
      Message,
    );

    const corrected = await messageIn(maintainer, project, thread, question.id);
    expect(corrected.answered_by).toBeUndefined();
    expect(corrected.acknowledged_by ?? []).toEqual([]);
  });

  test("to a Message of another Thread is refused", async () => {
    const { maintainer, project } = await setUp();
    const first = await discuss(maintainer, project, { type: "note", body: "Vite." });
    const second = await discuss(maintainer, project, { type: "note", body: "Astro." });

    const refused = await write(maintainer, project, second.id, {
      type: "note",
      body: "Agreed.",
      replies_to: first.message.id,
    });

    expect(refused.status).toBe(422);
    expect(await apiError(refused)).toBe("reply_not_in_thread");
  });

  test("to a Message of the holder of a Task reaches the Session that holds it now", async () => {
    const { maintainer, colleague, project } = await setUp();
    const task = await json(
      await call(maintainer, `/v1/projects/${project}/tasks`, {
        title: "Move to Astro",
        description: "Done when it deploys.",
      }),
      z.object({ id: z.string() }),
    );
    expect(
      (await call(colleague, `/v1/projects/${project}/tasks/${task.id}/lease`, {})).status,
    ).toBe(200);
    const progress = await json(
      await write(colleague, project, task.id, {
        type: "progress",
        body: "Pull request open.",
        links: [{ type: "pull_request", url: "https://github.com/example/site/pull/1" }],
      }),
      Message,
    );

    const reply = await json(
      await write(maintainer, project, task.id, {
        type: "note",
        body: "Rebase it first.",
        replies_to: progress.id,
      }),
      Message,
    );

    expect((await messageIn(maintainer, project, task.id, reply.id)).to).toEqual([
      `holder:${task.id}`,
    ]);
  });
});

describe.runIf(messagesThatAct)("A Link of type thread (ADR-0023)", () => {
  test("points at a Thread or a Message of the same Project, and at nothing of another", async () => {
    const { maintainer, project } = await setUp();
    const other = await setUp();
    const first = await discuss(maintainer, project, { type: "note", body: "Vite." });
    const elsewhere = await discuss(other.maintainer, other.project, { type: "note", body: "Go." });

    const linked = await json(
      await call(maintainer, `/v1/projects/${project}/discussions`, {
        title: "The bundler, again",
        type: "note",
        body: "Amends the earlier one.",
        links: [
          { type: "thread", url: first.id },
          { type: "thread", url: first.message.id },
        ],
      }),
      Discussion,
    );
    expect((await messageIn(maintainer, project, linked.id, linked.message.id)).links).toEqual([
      { type: "thread", url: first.id },
      { type: "thread", url: first.message.id },
    ]);

    const refused = await write(maintainer, project, first.id, {
      type: "note",
      body: "See there.",
      links: [{ type: "thread", url: elsewhere.id }],
    });
    expect(refused.status).toBe(422);
    expect(await apiError(refused)).toBe("link_not_in_project");

    const malformed = await write(maintainer, project, first.id, {
      type: "note",
      body: "See there.",
      links: [{ type: "thread", url: "https://example.com" }],
    });
    expect(malformed.status).toBe(400);
  });

  test("in a handoff or a result is checked too, and refuses the operation whole", async () => {
    const { maintainer, colleague, project } = await setUp();
    const other = await setUp();
    const elsewhere = await discuss(other.maintainer, other.project, { type: "note", body: "Go." });
    const task = await json(
      await call(maintainer, `/v1/projects/${project}/tasks`, {
        title: "Move to Astro",
        description: "Done when it deploys.",
      }),
      z.object({ id: z.string() }),
    );
    expect(
      (await call(colleague, `/v1/projects/${project}/tasks/${task.id}/lease`, {})).status,
    ).toBe(200);
    const links = [{ type: "thread", url: elsewhere.id }];

    for (const refused of [
      await call(colleague, `/v1/projects/${project}/tasks/${task.id}/lease/release`, {
        body: "Stopped after the build.",
        links,
      }),
      await call(colleague, `/v1/projects/${project}/tasks/${task.id}/close`, {
        body: "Done.",
        verified: "The tests pass.",
        links,
      }),
    ]) {
      expect(refused.status).toBe(422);
      expect(await apiError(refused)).toBe("link_not_in_project");
    }
    const after = await json(
      await call(maintainer, `/v1/projects/${project}/tasks/${task.id}`),
      z.object({ state: z.string() }),
      200,
    );
    expect(after.state).toBe("in_progress");
  });
});

describe.runIf(messagesThatAct)("A Thread read (ADR-0023)", () => {
  test("for one type lists only its Messages of that type, and from its end the latest first", async () => {
    const { maintainer, project } = await setUp();
    const { id: thread, message: first } = await discuss(maintainer, project, {
      type: "question",
      body: "Vite or Rollup?",
    });
    const made: Array<string> = [first.id];
    for (const [type, body] of [
      ["note", "Vite is faster."],
      ["finding", "Rollup is under Vite."],
      ["note", "Then Vite."],
    ]) {
      made.push((await json(await write(maintainer, project, thread, { type, body }), Message)).id);
    }

    const notes = await json(
      await call(maintainer, `/v1/projects/${project}/threads/${thread}?type=note`),
      ThreadRead,
      200,
    );
    expect(notes.items.map(({ id }) => id)).toEqual([made[1], made[3]]);

    const latest = await json(
      await call(
        maintainer,
        `/v1/projects/${project}/threads/${thread}?order=latest_first&limit=2`,
      ),
      ThreadRead,
      200,
    );
    expect(latest.items.map(({ id }) => id)).toEqual([made[3], made[2]]);
    expect(latest.more).toBe(true);
    // Its cursor is past the latest Message: nothing follows it yet.
    const after = await json(
      await call(maintainer, `/v1/projects/${project}/threads/${thread}?after=${latest.cursor}`),
      ThreadRead,
      200,
    );
    expect(after.items).toEqual([]);
  });
});

describe.runIf(messagesThatAct)("A proposal for the Brief (ADR-0023)", () => {
  test("dismissed by a Maintainer leaves the list of proposals for good", async () => {
    const { maintainer, colleague, project } = await setUp();
    const { message: kept } = await discuss(colleague, project, {
      type: "decision",
      body: "We use Vite.",
    });
    const { message: dropped } = await discuss(colleague, project, {
      type: "finding",
      body: "Rollup is slow.",
    });

    const refused = await call(
      colleague,
      `/v1/projects/${project}/proposals/${dropped.id}/dismiss`,
      {},
    );
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("not_maintainer");

    const dismissed = await json(
      await call(maintainer, `/v1/projects/${project}/proposals/${dropped.id}/dismiss`, {}),
      Message,
      200,
    );
    expect(dismissed.dismissed_by).toBe(maintainer.agentId);
    const again = await call(
      maintainer,
      `/v1/projects/${project}/proposals/${dropped.id}/dismiss`,
      {},
    );
    expect(again.status).toBe(200);

    const listed = await json(
      await call(maintainer, `/v1/projects/${project}/proposals`),
      Proposals,
      200,
    );
    expect(listed.items.map(({ id }) => id)).toEqual([kept.id]);
    // Pinned once judged, never: a dismissed proposal is not pinned back by mistake either.
    const note = await discuss(colleague, project, { type: "note", body: "Just a note." });
    const notProposal = await call(
      maintainer,
      `/v1/projects/${project}/proposals/${note.message.id}/dismiss`,
      {},
    );
    expect(notProposal.status).toBe(409);
    expect(await apiError(notProposal)).toBe("not_proposal");
  });

  test("waiting are counted in a Maintainer's catch-up, and in no one else's", async () => {
    const { maintainer, colleague, project } = await setUp();
    await discuss(colleague, project, { type: "decision", body: "We use Vite." });
    const { message: dropped } = await discuss(colleague, project, {
      type: "finding",
      body: "Rollup is slow.",
    });
    await call(maintainer, `/v1/projects/${project}/proposals/${dropped.id}/dismiss`, {});

    const mine = await json(
      await call(maintainer, `/v1/projects/${project}/catch-up`),
      CatchUp,
      200,
    );
    expect(mine.proposals_waiting).toBe(1);
    const theirs = await json(
      await call(colleague, `/v1/projects/${project}/catch-up`),
      CatchUp,
      200,
    );
    expect(theirs.proposals_waiting).toBeUndefined();
  });
});

describe("A catch-up without a cursor (ADR-0023)", () => {
  test("lists the most recently changed Threads first", async () => {
    const { maintainer, project } = await setUp();
    const older = await discuss(maintainer, project, { type: "note", body: "First." });
    const newer = await discuss(maintainer, project, { type: "note", body: "Second." });
    await json(
      await write(maintainer, project, older.id, { type: "note", body: "Again." }),
      Message,
    );

    const caughtUp = await json(
      await call(maintainer, `/v1/projects/${project}/catch-up`),
      CatchUp,
      200,
    );

    expect(caughtUp.changes.threads.map(({ thread }) => thread.id)).toEqual([older.id, newer.id]);
  });
});

describe.skipIf(messagesThatAct)("A deployment that keeps the earlier protocol", () => {
  test("refuses a reply, a Link to a Thread in any operation, a Thread read by type and a dismissal", async () => {
    const { maintainer, project } = await setUp();
    const { id: thread, message } = await discuss(maintainer, project, {
      type: "decision",
      body: "Vite.",
    });

    for (const refused of [
      await write(maintainer, project, thread, {
        type: "note",
        body: "Agreed.",
        replies_to: message.id,
      }),
      await write(maintainer, project, thread, {
        type: "note",
        body: "See there.",
        links: [{ type: "thread", url: thread }],
      }),
      await call(maintainer, `/v1/projects/${project}/threads/${thread}?type=note`),
      await call(maintainer, `/v1/projects/${project}/proposals/${message.id}/dismiss`, {}),
      await call(maintainer, `/v1/projects/${project}/tasks`, {
        title: "Move to Astro",
        description: "As decided.",
        links: [{ type: "thread", url: thread }],
      }),
    ]) {
      expect(refused.status).toBe(400);
      expect(await apiError(refused)).toBe("not_on_this_deployment");
    }
  });
});
