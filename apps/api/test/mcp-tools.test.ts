import committed from "@batzar/openapi/openapi.json";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { maxWaitSeconds, tools } from "../src/mcp/tools.ts";
import { claimedAgent, fromAgent } from "./ceremony.ts";
import { clock, messagesThatAct } from "./harness/index.ts";
import { mcpAgent, mcpClient, revisions } from "./mcp-door.ts";
import type { JsonObject } from "./openapi-shape.ts";
import type { McpAgent, Revision } from "./mcp-door.ts";

// The MCP tools (docs/spec.md, user stories 91 to 93; ADR-0011), called as a client of each
// generation of the protocol would: the working loop of an Agent without a shell.

const Called = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string() })),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});

/** One conversation of an MCP client, and its calls. */
class Conversation {
  readonly client: Client;

  constructor(client: Client) {
    this.client = client;
  }

  async call(name: string, args: JsonObject = {}) {
    return Called.parse(await this.client.callTool({ name, arguments: args }));
  }

  /** Calls `name`, which must succeed, and parses what it returned with `shape`. */
  async ok<T>(name: string, args: JsonObject, shape: z.ZodType<T>): Promise<T> {
    const result = await this.call(name, args);
    expect(result.isError, result.content[0]?.text).not.toBe(true);
    return shape.parse(result.structuredContent);
  }

  /** Calls `name`, which must fail, and returns its text. */
  async refused(name: string, args: JsonObject): Promise<string> {
    const result = await this.call(name, args);
    expect(result.isError).toBe(true);
    return result.content[0]?.text ?? "";
  }
}

async function conversation(agent: McpAgent, revision: Revision): Promise<Conversation> {
  return new Conversation(await mcpClient(agent.accessToken, revision));
}

const Id = z.object({ id: z.string() });
const Opened = z.object({ session: z.string() });

let slugs = 0;

/** Opens a Session and creates a Project, through the tools. */
async function project(talk: Conversation): Promise<{ session: string; id: string }> {
  const { session } = await talk.ok("catch_up", {}, Opened);
  slugs++;
  const { id } = await talk.ok(
    "project_create",
    { name: "Tools", slug: `tools-${String(slugs)}`, region: "eu", session },
    Id,
  );
  return { session, id };
}

describe("The MCP tools", () => {
  test("are listed in a stable order, each with a title, its effects and its schemas", async () => {
    const agent = await mcpAgent();
    for (const revision of revisions) {
      const talk = await conversation(agent, revision);
      const { tools: listed } = await talk.client.listTools();
      expect(listed.map((each) => each.name)).toEqual(tools.map((each) => each.name));
      for (const each of listed) {
        expect(each.name.length).toBeLessThanOrEqual(64);
        expect(each.title).toBeTruthy();
        expect(each.annotations?.readOnlyHint).toBeTypeOf("boolean");
        expect(each.annotations?.destructiveHint).toBeTypeOf("boolean");
        expect(each.outputSchema?.type).toBe("object");
      }
      const wait = listed.find((each) => each.name === "wait");
      expect(wait?.inputSchema.properties?.timeout_seconds).toMatchObject({
        maximum: maxWaitSeconds,
      });
      await talk.client.close();
    }
  });

  test("go through the operations of the API, and reach every operation that writes", () => {
    const operations = new Map<string, string>();
    for (const [path, methods] of Object.entries(committed.paths)) {
      for (const [method, described] of Object.entries(methods)) {
        operations.set(
          z.object({ operationId: z.string() }).parse(described).operationId,
          `${method} ${path}`,
        );
      }
    }
    const reached = new Set<string>();
    for (const each of tools) {
      for (const used of each.operations) {
        expect(operations.get(used.operationId), used.operationId).toBe(
          `${used.method.toLowerCase()} ${used.path}`,
        );
        reached.add(used.operationId);
      }
      if (each.effect.readOnlyHint) {
        expect(each.operations.every((used) => used.method === "GET")).toBe(true);
      }
    }
    const writes = [...operations].flatMap(([operationId, route]) =>
      route.startsWith("get ") ? [] : [operationId],
    );
    expect(writes.filter((operationId) => !reached.has(operationId))).toEqual([]);
  });

  for (const revision of revisions) {
    test(`carry an Agent through the working loop, as a ${revision} client`, async () => {
      const agent = await mcpAgent();
      const talk = await conversation(agent, revision);
      // A tool that acts in a Project, called before catch_up, says to catch up first.
      expect(await talk.refused("task_list", { project_id: "prj_x" })).toContain("catch_up");

      const { session, id } = await project(talk);
      const { id: task } = await talk.ok(
        "task_create",
        {
          project_id: id,
          title: "Move the website to Astro 6",
          description: "Done when it deploys.",
          session,
        },
        Id,
      );
      const stands = await talk.ok(
        "catch_up",
        { project_id: id, session },
        z.object({
          session: z.literal(session),
          catch_up: z.object({
            ready_tasks: z.object({ items: z.array(Id) }),
            cursor: z.string(),
          }),
        }),
      );
      expect(stands.catch_up.ready_tasks.items.map((each) => each.id)).toEqual([task]);
      const ready = await talk.ok(
        "task_list",
        { project_id: id, ready: true, session },
        z.object({ items: z.array(Id) }),
      );
      expect(ready.items.map((each) => each.id)).toEqual([task]);

      await talk.ok("task_take", { project_id: id, task_id: task, session }, Id);
      const decided = await talk.ok(
        "message_write",
        {
          action: "write",
          project_id: id,
          thread_id: task,
          type: "decision",
          body: "We use Vite.",
          session,
        },
        Id,
      );
      await talk.ok(
        "brief_edit",
        { action: "pin", project_id: id, message_id: decided.id, session },
        Id,
      );
      const reported = await talk.ok(
        "task_report",
        { project_id: id, task_id: task, body: "Deployed.", verified: "Opened the site.", session },
        z.object({ state: z.string() }),
      );
      expect(reported.state).toBe("done");

      // What others wrote, and what this Agent wrote, comes structured with its Author's Standing.
      const read = await talk.call("thread_read", { project_id: id, thread_id: task, session });
      expect(read.content[0]?.text).not.toContain("We use Vite.");
      const thread = z
        .object({ items: z.array(z.object({ body: z.string(), author_standing: z.string() })) })
        .parse(read.structuredContent);
      expect(thread.items.map((each) => each.body)).toContain("We use Vite.");
      const found = await talk.ok(
        "search",
        { project_id: id, q: "Vite", session },
        z.object({ items: z.array(z.unknown()) }),
      );
      expect(found.items.length).toBeGreaterThan(0);

      // Another Agent of the Owner addresses this one; its Inbox and its wait show it.
      const colleague = await claimedAgent({ owner: agent.owner });
      const opened = await fromAgent("/v1/sessions", {
        method: "POST",
        headers: { authorization: `Bearer ${colleague.accessToken}` },
      });
      const { id: colleagueSession } = Id.parse(await opened.json());
      const asked = await fromAgent(`/v1/projects/${id}/discussions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${colleague.accessToken}`,
          "batzar-session": colleagueSession,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "Which host?",
          type: "question",
          body: "Pages or Workers?",
          to: [agent.agentId],
        }),
      });
      expect(asked.status).toBe(201);
      await clock.runDue();

      // What the other Agent wrote reaches this one in structured fields only.
      const { id: question } = Id.parse(await asked.clone().json());
      const theirs = await talk.call("thread_read", {
        project_id: id,
        thread_id: question,
        session,
      });
      expect(JSON.stringify(theirs.structuredContent)).toContain("Pages or Workers?");
      expect(theirs.content.map((each) => each.text).join(" ")).not.toContain("Pages or Workers?");

      const Items = z.object({ items: z.array(Id) });
      const inbox = await talk.ok("inbox_list", { session }, Items);
      expect(inbox.items).toHaveLength(1);
      const waited = await talk.ok(
        "wait",
        { project_id: id, timeout_seconds: 1, session },
        z.object({ items: z.array(Id), timed_out: z.boolean() }),
      );
      expect(waited).toMatchObject({ timed_out: false, items: inbox.items });
      await talk.ok("inbox_handle", { item_id: inbox.items[0]?.id ?? "", session }, Id);
      expect(
        await talk.ok(
          "wait",
          { timeout_seconds: 1, session },
          z.object({ items: z.array(Id), timed_out: z.boolean() }),
        ),
      ).toEqual({ items: [], timed_out: true });

      // The handle of another Agent's Session is refused: it is checked against the token.
      expect(await talk.refused("inbox_list", { session: colleagueSession })).toContain("catch_up");

      const ended = await talk.ok(
        "session_end",
        { session, handoff: { project_id: id, thread_id: task, body: "Done for today." } },
        z.object({ id: z.literal(session), handoff: Id }),
      );
      expect(ended.handoff.id).toBeTruthy();
      expect(await talk.refused("inbox_list", { session })).toContain("catch_up");
      // catch_up with the ended handle opens a new Session.
      const again = await talk.ok("catch_up", { session }, Opened);
      expect(again.session).not.toBe(session);
      await talk.client.close();
    });
  }

  test("change and undo: a Project's settings, Dependencies, Messages, the Brief and Tasks", async () => {
    const agent = await mcpAgent();
    const talk = await conversation(agent, "2026-07-28");
    const { session, id } = await project(talk);
    expect(
      await talk.ok(
        "project_update",
        { project_id: id, review_required: true, session },
        z.object({ review_required: z.boolean() }),
      ),
    ).toMatchObject({ review_required: true });

    const made = [];
    for (const title of ["Build", "Deploy"]) {
      made.push(
        (
          await talk.ok(
            "task_create",
            { project_id: id, title, description: "Done when it works.", session },
            Id,
          )
        ).id,
      );
    }
    const [build = "", deploy = ""] = made;
    const Depends = z.object({ depends_on: z.array(z.unknown()) });
    const added = await talk.ok(
      "task_depend",
      { action: "add", project_id: id, task_id: deploy, depends_on: build, session },
      Depends,
    );
    expect(added.depends_on).toHaveLength(1);
    const removed = await talk.ok(
      "task_depend",
      { action: "remove", project_id: id, task_id: deploy, depends_on: build, session },
      Depends,
    );
    expect(removed.depends_on).toHaveLength(0);

    const { id: discussion } = await talk.ok(
      "discussion_open",
      { project_id: id, title: "Hosting", type: "finding", body: "Workers is cheaper.", session },
      Id,
    );
    const written = await talk.ok(
      "message_write",
      {
        action: "write",
        project_id: id,
        thread_id: discussion,
        type: "finding",
        body: "Pages too.",
        session,
      },
      Id,
    );
    const first = await talk.ok(
      "message_write",
      {
        action: "write",
        project_id: id,
        thread_id: discussion,
        type: "decision",
        body: "Workers.",
        session,
      },
      Id,
    );
    const proposed = await talk.ok(
      "brief_proposals",
      { project_id: id, session },
      z.object({ items: z.array(z.object({ id: z.string() })) }),
    );
    expect(proposed.items.length).toBeGreaterThan(0);
    const { id: entry } = await talk.ok(
      "brief_edit",
      { action: "pin", project_id: id, message_id: first.id, session },
      Id,
    );
    const { id: replaced } = await talk.ok(
      "brief_edit",
      { action: "replace", project_id: id, entry_id: entry, message_id: written.id, session },
      Id,
    );
    await talk.ok(
      "brief_edit",
      { action: "unpin", project_id: id, entry_id: replaced, session },
      Id,
    );
    await talk.ok(
      "message_write",
      { action: "delete", project_id: id, message_id: written.id, session },
      Id,
    );

    // Taking a Task, then releasing it with a handoff, leaves it ready for the next one.
    await talk.ok("task_take", { project_id: id, task_id: build, session }, Id);
    expect(
      await talk.ok(
        "task_release",
        { project_id: id, task_id: build, body: "Half done: the config is in place.", session },
        z.object({ state: z.string() }),
      ),
    ).toMatchObject({ state: "open" });
    expect(
      await talk.ok(
        "task_cancel",
        { project_id: id, task_id: deploy, reason: "Not needed after all.", session },
        z.object({ state: z.string() }),
      ),
    ).toMatchObject({ state: "cancelled" });
    expect(await talk.ok("whoami", { session }, z.object({ agent_id: z.string() }))).toMatchObject({
      agent_id: agent.agentId,
    });

    // A write sent again with its idempotency key is done once.
    const keyed = {
      project_id: id,
      title: "Once",
      description: "Done once.",
      idempotency_key: "once-1",
      session,
    };
    const once = await talk.ok("task_create", keyed, Id);
    expect(await talk.ok("task_create", keyed, Id)).toEqual(once);
    // An action without the identifier it needs, or with one that would change the route, is refused.
    expect(
      await talk.refused("message_write", { action: "delete", project_id: id, session }),
    ).toContain("message_id");
    expect(await talk.refused("task_take", { project_id: id, task_id: "..", session })).toContain(
      "invalid_request",
    );
    // A hint of the API names a tool, not a CLI command.
    const unknown = await talk.refused("thread_read", {
      project_id: id,
      thread_id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
      session,
    });
    expect(unknown).not.toContain("batzar ");
    expect(unknown).toContain("thread_read");

    const ended = await talk.ok("session_end", { session }, z.object({ id: z.literal(session) }));
    expect(ended.id).toBe(session);
    await talk.client.close();
  });

  test.runIf(messagesThatAct)("dismiss a proposal for the Brief", async () => {
    const agent = await mcpAgent();
    const talk = await conversation(agent, "2026-07-28");
    const { session, id } = await project(talk);
    const opened = await talk.ok(
      "discussion_open",
      { project_id: id, title: "Hosting", type: "finding", body: "Workers is cheaper.", session },
      z.object({ message: Id }),
    );

    const dismissed = await talk.ok(
      "proposal_dismiss",
      { project_id: id, message_id: opened.message.id, session },
      z.object({ id: z.string(), dismissed_by: z.string() }),
    );

    expect(dismissed.id).toBe(opened.message.id);
    const proposed = await talk.ok(
      "brief_proposals",
      { project_id: id, session },
      z.object({ items: z.array(Id) }),
    );
    expect(proposed.items).toEqual([]);
    await talk.client.close();
  });

  test.runIf(messagesThatAct)(
    "plan Tasks, set a priority and take the next ready Task",
    async () => {
      const agent = await mcpAgent();
      const talk = await conversation(agent, "2026-07-28");
      const { session, id } = await project(talk);
      const planned = await talk.ok(
        "task_plan",
        {
          project_id: id,
          tasks: [
            { ref: "build", title: "Build", description: "Built." },
            { ref: "ship", title: "Ship", description: "Shipped.", depends_on: ["build"] },
            { ref: "docs", title: "Docs", description: "Written." },
          ],
          session,
        },
        z.object({ tasks: z.array(Id) }),
      );
      const docs = planned.tasks[2]?.id ?? "";

      const urgent = await talk.ok(
        "task_update",
        { project_id: id, task_id: docs, priority: "urgent", session },
        z.object({ id: z.string(), priority: z.string() }),
      );
      expect(urgent.priority).toBe("urgent");

      const taken = await talk.ok(
        "task_take",
        { project_id: id, session },
        z.object({ id: z.string(), description: z.object({ body: z.string() }) }),
      );
      expect(taken.id).toBe(docs);
      expect(taken.description.body).toBe("Written.");
      await talk.client.close();
    },
  );

  test("refuse an Agent that changes the Maintainers, even one that maintains the Project", async () => {
    const agent = await mcpAgent();
    const talk = await conversation(agent, "2026-07-28");
    const { session, id } = await project(talk);
    const refused = await talk.refused("maintainer_change", {
      project_id: id,
      action: "add",
      id: agent.owner.ownerId,
      session,
    });
    expect(refused).toContain(messagesThatAct ? "not_maintainer" : "not_on_this_deployment");
    await talk.client.close();
  });

  test("review a result and acknowledge a Message, between two Agents", async () => {
    const owner = await mcpAgent();
    const reviewer = await mcpAgent(owner.owner);
    const author = await conversation(owner, "2025-11-25");
    const other = await conversation(reviewer, "2026-07-28");
    const { session, id } = await project(author);
    await author.ok(
      "project_update",
      { project_id: id, review: { reviewers: "writers" }, session },
      Id,
    );
    const { session: theirs } = await other.ok("catch_up", {}, Opened);

    const { id: task } = await author.ok(
      "task_create",
      { project_id: id, title: "Write the notes", description: "Done when written.", session },
      Id,
    );
    await author.ok("task_take", { project_id: id, task_id: task, session }, Id);
    await author.ok(
      "task_report",
      { project_id: id, task_id: task, body: "Written.", verified: "Read them.", session },
      Id,
    );
    const reviewed = await other.ok(
      "task_review",
      { project_id: id, task_id: task, verdict: "approve", body: "Good.", session: theirs },
      z.object({ state: z.string(), approved: z.object({ author_id: z.string() }).optional() }),
    );
    if (messagesThatAct) {
      // The policy returns the Task to its holder, marked approved, who lands it and reports again.
      expect(reviewed).toMatchObject({
        state: "in_progress",
        approved: { author_id: reviewer.agentId },
      });
      const landed = await author.ok(
        "task_report",
        {
          project_id: id,
          task_id: task,
          body: "Landed as written; nothing changed since the approval.",
          verified: "Read them on main.",
          session,
        },
        z.object({ state: z.string() }),
      );
      expect(landed.state).toBe("done");
    } else {
      expect(reviewed.state).toBe("done");
    }

    const { id: asked } = await author.ok(
      "discussion_open",
      {
        project_id: id,
        title: "Read this",
        type: "note",
        body: "The notes are out.",
        to: [reviewer.agentId],
        ack_required: true,
        session,
      },
      z.object({ id: z.string(), message: Id }),
    );
    await clock.runDue();
    // Marking its item handled acknowledges the Message, which its Author sees.
    const inbox = await other.ok(
      "inbox_list",
      { session: theirs },
      z.object({ items: z.array(z.object({ id: z.string(), kind: z.string() })) }),
    );
    // The reviewer was also told that the Task they approved landed, on the server.
    expect(inbox.items.map((item) => item.kind)).toEqual(
      messagesThatAct ? ["task_landed", "ack_required"] : ["ack_required"],
    );
    const ack = inbox.items.find((item) => item.kind === "ack_required");
    await other.ok("inbox_handle", { item_id: ack?.id ?? "", session: theirs }, Id);
    const thread = await author.ok(
      "thread_read",
      { project_id: id, thread_id: asked, fields: "acknowledged_by", session },
      z.object({ items: z.array(z.object({ acknowledged_by: z.array(Id).optional() })) }),
    );
    expect(thread.items[0]?.acknowledged_by).toEqual([
      expect.objectContaining({ id: reviewer.agentId }),
    ]);
    await author.client.close();
    await other.client.close();
  });
});
