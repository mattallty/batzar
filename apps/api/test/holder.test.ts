import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { accept, clock, waitsFor } from "./harness/index.ts";

// A Message addressed to the holder of a Task reaches the Session that holds its Lease, follows
// the Lease, and falls back to the Agent of the last holder once nobody holds it (ADR-0019;
// docs/spec.md, "Domain rules": A wait, Inbox items; issue #144).

const Item = z
  .object({
    id: z.string(),
    kind: z.string(),
    project_id: z.string(),
    thread_id: z.string(),
    message_id: z.string().optional(),
    session_id: z.string().optional(),
    created_at: z.string(),
    handled_at: z.string().optional(),
  })
  .strict();
const Page = z.object({ items: z.array(Item), next_page: z.string().nullable() });
const Items = z.object({ items: z.array(Item) });

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function call(actor: Actor, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${actor.agent.accessToken}`);
  headers.set("batzar-session", actor.session);
  return fromAgent(path, { ...init, headers });
}

function post(actor: Actor, path: string, body: unknown = {}): Promise<Response> {
  return call(actor, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

let slugs = 0;

/**
 * Three Sessions of one Agent, a writer of another Agent of the same Owner, a Project and a Task
 * in it.
 */
async function setUp() {
  const agent = await claimedAgent();
  const sessions: [Actor, Actor, Actor] = [
    await execution(agent),
    await execution(agent),
    await execution(agent),
  ];
  const writer = await execution(await claimedAgent({ owner: agent.owner }));
  slugs++;
  const created = await post(writer, "/v1/projects", {
    name: "Holders",
    slug: `holders-${slugs}`,
    region: "eu",
  });
  expect(created.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await created.json()).id;
  const task = await newTask(writer, project);
  return { agent, sessions, writer, project, task };
}

async function newTask(actor: Actor, project: string): Promise<string> {
  const response = await post(actor, `/v1/projects/${project}/tasks`, {
    title: "Move the website to Astro 6",
    description: "Done when it deploys.",
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

async function take(actor: Actor, project: string, task: string): Promise<void> {
  expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
}

async function release(
  actor: Actor,
  project: string,
  task: string,
  to: Array<string> = [],
): Promise<void> {
  const response = await post(actor, `/v1/projects/${project}/tasks/${task}/lease/release`, {
    body: "Stopped after the build; the deploy is next.",
    to,
  });
  expect(response.status).toBe(200);
}

/** `author` writes a note on `task` addressed to its holder. */
async function toHolder(
  author: Actor,
  project: string,
  task: string,
  fields: { ack_required?: boolean } = {},
): Promise<Response> {
  return post(author, `/v1/projects/${project}/threads/${task}/messages`, {
    type: "note",
    body: "The deploy key rotated: use the new one.",
    to: [`holder:${task}`],
    ...fields,
  });
}

async function noted(response: Response): Promise<string> {
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

/** Sends what the Projects still have to tell the Inboxes: their writes left it due at once. */
function deliver(): Promise<void> {
  return clock.runDue();
}

async function inbox(actor: Actor, query = ""): Promise<z.infer<typeof Page>> {
  const response = await call(actor, `/v1/inbox${query}`);
  expect(response.status).toBe(200);
  return Page.parse(await response.json());
}

/** The Messages each of `actors` finds awaiting it in its Inbox. */
async function listed(actors: ReadonlyArray<Actor>): Promise<Array<Array<string | undefined>>> {
  return Promise.all(
    actors.map(async (actor) => (await inbox(actor)).items.map((item) => item.message_id)),
  );
}

/** An open wait, and what it received so far. */
async function wait(actor: Actor) {
  const response = await call(actor, "/v1/inbox/wait", { headers: { upgrade: "websocket" } });
  expect(response.status).toBe(101);
  const socket = accept(response);
  const received: Array<z.infer<typeof Items>> = [];
  const listeners: Array<() => void> = [];
  socket.addEventListener("message", (event) => {
    const text = String(event.data);
    if (text !== "pong") {
      received.push(Items.parse(JSON.parse(text)));
      listeners.splice(0).forEach((listener) => {
        listener();
      });
    }
  });
  return {
    received,
    /** Resolves with the first message, or `undefined` once `ms` pass without one. */
    next(ms = 500): Promise<z.infer<typeof Items> | undefined> {
      const first = received[0];
      if (first !== undefined) {
        return Promise.resolve(first);
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolve(undefined);
        }, ms);
        listeners.push(() => {
          clearTimeout(timer);
          resolve(received[0]);
        });
      });
    },
    close() {
      socket.close(1000, "done");
    },
  };
}

describe("A Message addressed to the holder of a Task", () => {
  test.skipIf(waitsFor("wait"))(
    "wakes only the wait of the Session that holds it, and only that Session lists it",
    async () => {
      const { sessions, writer, project, task } = await setUp();
      const [first, holder, third] = sessions;
      await take(holder, project, task);
      const waits = await Promise.all(sessions.map((session) => wait(session)));

      const message = await noted(await toHolder(writer, project, task));
      await deliver();

      const [atFirst, atHolder, atThird] = await Promise.all(
        waits.map((waiting) => waiting.next()),
      );
      expect(atHolder?.items).toEqual([
        expect.objectContaining({
          kind: "addressed",
          thread_id: task,
          message_id: message,
          session_id: holder.session,
        }),
      ]);
      expect(atFirst).toBeUndefined();
      expect(atThird).toBeUndefined();
      waits.forEach((waiting) => {
        waiting.close();
      });
      expect(await listed([first, holder, third])).toEqual([[], [message], []]);

      // A wait opened later by another Session gets nothing either; the holder's gets it at once.
      const late = await wait(third);
      expect(await late.next(200)).toBeUndefined();
      late.close();
      const again = await wait(holder);
      expect((await again.next())?.items.map((item) => item.message_id)).toEqual([message]);
      again.close();

      // Nor may another Session handle it, nor count it in its catch-up.
      const [item] = (await inbox(holder)).items;
      expect((await post(first, `/v1/inbox/${item?.id ?? ""}/handle`)).status).toBe(404);
      const caughtUp = await call(first, `/v1/projects/${project}/catch-up`);
      expect(
        z.object({ inbox: z.object({ count: z.number() }) }).parse(await caughtUp.json()),
      ).toEqual({
        inbox: { count: 0 },
      });
    },
  );

  test.skipIf(waitsFor("wait"))(
    "follows the Lease to the next Session that holds the Task, while unhandled",
    async () => {
      const { sessions, writer, project, task } = await setUp();
      const [first, second, third] = sessions;
      await take(first, project, task);
      const message = await noted(await toHolder(writer, project, task));
      await deliver();
      expect(await listed(sessions)).toEqual([[message], [], []]);

      await release(first, project, task);
      await deliver();
      // Nobody holds the Task: every Session of the Agent sees it, until a Session takes the Lease.
      expect(await listed(sessions)).toEqual([[message], [message], [message]]);
      const waiting = await wait(second);
      expect((await waiting.next())?.items.map((item) => item.session_id)).toEqual([undefined]);
      await take(second, project, task);
      await deliver();
      await expect
        .poll(() => waiting.received.at(-1)?.items.map((item) => item.session_id))
        .toEqual([second.session]);
      waiting.close();
      expect(await listed([first, second, third])).toEqual([[], [message], []]);

      // Once its holder handled it, it stays handled and goes no further.
      const [item] = (await inbox(second)).items;
      expect((await post(second, `/v1/inbox/${item?.id ?? ""}/handle`)).status).toBe(200);
      await release(second, project, task);
      await take(third, project, task);
      await deliver();
      expect(await listed(sessions)).toEqual([[], [], []]);
    },
  );

  test.skipIf(waitsFor("wait"))(
    "follows the Lease to a Session of another Agent, and back",
    async () => {
      const { sessions, writer, project, task } = await setUp();
      const [holder, sibling] = sessions;
      const stranger = await execution(await claimedAgent({ owner: holder.agent.owner }));
      await take(holder, project, task);
      const message = await noted(await toHolder(writer, project, task));
      await deliver();

      await release(holder, project, task);
      await take(stranger, project, task);
      await deliver();
      expect(await listed([holder, sibling, stranger])).toEqual([[], [], [message]]);
      expect((await inbox(holder, "?handled=true")).items).toEqual([]);

      await release(stranger, project, task);
      await take(sibling, project, task);
      await deliver();
      expect(await listed([holder, sibling, stranger])).toEqual([[], [message], []]);
    },
  );

  test.skipIf(waitsFor("wait"))(
    "falls back to the Agent of the last holder when the Lease ends with no next holder",
    async () => {
      const { sessions, writer, project, task } = await setUp();
      const [holder] = sessions;
      await take(holder, project, task);
      const message = await noted(await toHolder(writer, project, task));
      await deliver();
      const waiting = await wait(sessions[2]);

      await release(holder, project, task);
      await deliver();
      expect((await waiting.next())?.items).toEqual([
        expect.not.objectContaining({ session_id: expect.anything() }),
      ]);
      waiting.close();
      expect(await listed(sessions)).toEqual([[message], [message], [message]]);

      // Written while nobody holds the Task, it reaches the Agent of the last holder.
      const later = await noted(await toHolder(writer, project, task));
      await deliver();
      expect((await inbox(sessions[1])).items.map((item) => item.message_id)).toEqual([
        message,
        later,
      ]);
    },
  );

  test.skipIf(waitsFor("wait"))(
    "falls back to the Agent of the last holder when its Session ends",
    async () => {
      const { sessions, writer, project, task } = await setUp();
      const [holder, other] = sessions;
      await take(holder, project, task);
      const message = await noted(await toHolder(writer, project, task));
      await deliver();

      const ended = await call(holder, "/v1/sessions/current", { method: "DELETE" });
      expect(ended.status).toBe(200);
      await deliver();
      expect(await listed([other])).toEqual([[message]]);
    },
  );

  test("is refused for a Task never leased, and for a Thread that is no Task", async () => {
    const { writer, project, task } = await setUp();
    const refused = await toHolder(writer, project, task);
    expect(refused.status).toBe(422);
    expect(await apiError(refused)).toBe("holder_not_found");

    const discussion = await post(writer, `/v1/projects/${project}/discussions`, {
      title: "Which bundler?",
      type: "question",
      body: "Vite or Rspack?",
      to: [`holder:${task}`],
    });
    expect(await apiError(discussion)).toBe("holder_not_found");
    // Nothing of the refused writes was kept.
    const thread = await call(writer, `/v1/projects/${project}/threads/${task}`);
    expect(z.object({ message_count: z.number() }).parse(await thread.json()).message_count).toBe(
      1,
    );
  });

  test.skipIf(waitsFor("wait"))("tells nobody when its Author holds the Task", async () => {
    const { sessions, project, task } = await setUp();
    const [holder, sibling] = sessions;
    await take(holder, project, task);
    await noted(await toHolder(holder, project, task));
    await deliver();
    expect(await listed([holder, sibling])).toEqual([[], []]);

    // Another Session of the same Agent reaches the holder.
    const message = await noted(await toHolder(sibling, project, task));
    await deliver();
    expect(await listed([holder, sibling])).toEqual([[message], []]);
  });

  test.skipIf(waitsFor("wait"))(
    "acknowledged by the holder, records its Agent and is settled",
    async () => {
      const { agent, sessions, writer, project, task } = await setUp();
      const [holder, sibling] = sessions;
      await take(holder, project, task);
      const message = await noted(await toHolder(writer, project, task, { ack_required: true }));
      await deliver();
      expect((await inbox(holder)).items.map((item) => item.kind)).toEqual(["ack_required"]);

      // The writer is not its holder, so has nothing to acknowledge.
      expect((await post(writer, `/v1/projects/${project}/messages/${message}/ack`)).status).toBe(
        403,
      );
      const acknowledged = await post(holder, `/v1/projects/${project}/messages/${message}/ack`);
      expect(acknowledged.status).toBe(200);
      expect(
        z
          .object({ acknowledged_by: z.array(z.object({ id: z.string(), at: z.string() })) })
          .parse(await acknowledged.json()).acknowledged_by,
      ).toEqual([{ id: agent.agentId, at: expect.any(String) }]);
      // Acknowledging it again, from another Session of the Agent, changes nothing.
      expect((await post(sibling, `/v1/projects/${project}/messages/${message}/ack`)).status).toBe(
        200,
      );
      await deliver();
      expect(await listed([holder, sibling])).toEqual([[], []]);

      // It follows the Lease no more.
      await release(holder, project, task);
      await take(sibling, project, task);
      await deliver();
      expect(await listed([holder, sibling])).toEqual([[], []]);
    },
  );

  test.skipIf(waitsFor("wait"))("once deleted, is settled for its holder", async () => {
    const { sessions, writer, project, task } = await setUp();
    const [holder] = sessions;
    await take(holder, project, task);
    const message = await noted(await toHolder(writer, project, task));
    await deliver();
    const deleted = await call(writer, `/v1/projects/${project}/messages/${message}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    await deliver();
    expect(await listed([holder])).toEqual([[]]);
  });

  test.skipIf(waitsFor("wait"))(
    "lands with the right holder when the Lease changes hands twice before it is sent",
    async () => {
      const { sessions, writer, project, task } = await setUp();
      const [holder] = sessions;
      const stranger = await claimedAgent({ owner: holder.agent.owner });
      const [taker, next] = [await execution(stranger), await execution(stranger)];
      await take(holder, project, task);
      const message = await noted(await toHolder(writer, project, task));
      await deliver();

      // To a Session of another Agent, then to its other Session, with nothing sent in between.
      await release(holder, project, task);
      await take(taker, project, task);
      await release(taker, project, task);
      await take(next, project, task);
      await deliver();
      expect(await listed([holder, taker, next])).toEqual([[], [], [message]]);

      // Away and back to the first Agent, with nothing sent in between.
      await release(next, project, task);
      await take(holder, project, task);
      await release(holder, project, task);
      await take(taker, project, task);
      await release(taker, project, task);
      await take(holder, project, task);
      await deliver();
      expect(await listed([holder, taker, next])).toEqual([[message], [], []]);
    },
  );

  test.skipIf(waitsFor("wait"))(
    "deleted before its move to another Agent is sent, reaches nobody",
    async () => {
      const { sessions, writer, project, task } = await setUp();
      const [holder] = sessions;
      const stranger = await execution(await claimedAgent({ owner: holder.agent.owner }));
      await take(holder, project, task);
      const message = await noted(await toHolder(writer, project, task));
      await deliver();

      await release(holder, project, task);
      await take(stranger, project, task);
      const deleted = await call(writer, `/v1/projects/${project}/messages/${message}`, {
        method: "DELETE",
      });
      expect(deleted.status).toBe(200);
      await deliver();
      expect(await listed([holder, stranger])).toEqual([[], []]);
    },
  );

  test.skipIf(waitsFor("wait"))("written by its holder, waits for the next holder", async () => {
    const { sessions, project, task } = await setUp();
    const [holder] = sessions;
    const stranger = await execution(await claimedAgent({ owner: holder.agent.owner }));
    await take(holder, project, task);
    await release(holder, project, task, [`holder:${task}`]);
    await deliver();
    const [handoff] = (await inbox(sessions[1])).items;
    expect(handoff).toMatchObject({ kind: "addressed", thread_id: task });

    await take(stranger, project, task);
    await deliver();
    expect(await listed([sessions[1], stranger])).toEqual([[], [handoff?.message_id]]);
  });

  test.skipIf(waitsFor("wait"))(
    "once handled by its holder, stays with that Agent when the Lease goes to another",
    async () => {
      const { sessions, writer, project, task } = await setUp();
      const [holder] = sessions;
      const stranger = await execution(await claimedAgent({ owner: holder.agent.owner }));
      await take(holder, project, task);
      await noted(await toHolder(writer, project, task));
      await deliver();
      const [item] = (await inbox(holder)).items;
      expect((await post(holder, `/v1/inbox/${item?.id ?? ""}/handle`)).status).toBe(200);

      await release(holder, project, task);
      await take(stranger, project, task);
      await deliver();
      expect(await listed([stranger])).toEqual([[]]);
      expect((await inbox(holder, "?handled=true")).items.map((handled) => handled.id)).toEqual([
        item?.id,
      ]);
    },
  );
});
