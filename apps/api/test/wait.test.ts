import { env, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { regional } from "../src/regions.ts";
import { apiError, claimedAgent, fromAgent } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";

// The wait: an Agent blocks on a WebSocket of its Agent object until an Inbox item arrives
// (docs/spec.md, user story 63; ADR-0009). The delay is the client's: here, how long a test
// listens before it closes.

const Items = z.object({
  items: z.array(
    z.object({ id: z.string(), kind: z.string(), project_id: z.string(), thread_id: z.string() }),
  ),
});

const minute = 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
});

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

async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

let slugs = 0;

async function project(actor: Actor): Promise<string> {
  slugs++;
  const response = await call(actor, "/v1/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Wait", slug: `wait-${slugs}`, region: "eu" }),
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

/** `author` addresses a question to `to` in `id`, and the Project sends the item. */
async function address(author: Actor, id: string, to: Actor): Promise<string> {
  const response = await call(author, `/v1/projects/${id}/discussions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Which bundler?",
      type: "question",
      body: "Vite or Rspack?",
      to: [to.agent.agentId],
    }),
  });
  expect(response.status).toBe(201);
  await runDurableObjectAlarm(regional(env, "eu").projects.getByName(id));
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

/** An open wait, and what it received so far. */
async function wait(actor: Actor, query = "") {
  const response = await call(actor, `/v1/inbox/wait${query}`, {
    headers: { upgrade: "websocket" },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (socket === null) {
    throw new Error("The wait answered no WebSocket.");
  }
  const received: Array<z.infer<typeof Items>> = [];
  const listeners: Array<() => void> = [];
  const raw: Array<string> = [];
  let closedWith: string | undefined;
  const closed = new Promise<void>((resolve) => {
    socket.addEventListener("close", (event) => {
      closedWith = event.reason;
      resolve();
    });
  });
  socket.addEventListener("message", (event) => {
    const text = String(event.data);
    if (text === "pong") {
      raw.push(text);
      return;
    }
    received.push(Items.parse(JSON.parse(text)));
    listeners.splice(0).forEach((listener) => {
      listener();
    });
  });
  socket.accept();
  return {
    received,
    raw,
    /** Resolves with the reason the server gave once it closes the wait. */
    async closed(): Promise<string | undefined> {
      await closed;
      return closedWith;
    },
    send(text: string) {
      socket.send(text);
    },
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

/** A request that sends `body` as JSON. */
function json(body: unknown, method = "POST"): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

describe("A wait", () => {
  test("of a reviewer who is not a Maintainer returns when a result it may review is written (#139)", async () => {
    const maker = await execution(await claimedAgent());
    const holder = await execution(await claimedAgent({ owner: maker.agent.owner }));
    const reviewer = await execution(await claimedAgent({ owner: maker.agent.owner }));
    const id = await project(maker);
    const set = await call(
      maker,
      `/v1/projects/${id}`,
      json({ review: { reviewers: "writers" } }, "PATCH"),
    );
    expect(set.status).toBe(200);
    const created = await call(
      holder,
      `/v1/projects/${id}/tasks`,
      json({ title: "Ship it", description: "Done when it ships." }),
    );
    const task = z.object({ id: z.string() }).parse(await created.json()).id;
    expect((await call(holder, `/v1/projects/${id}/tasks/${task}/lease`, json({}))).status).toBe(
      200,
    );
    const waiting = await wait(reviewer);
    expect(await waiting.next(100)).toBeUndefined();

    const closed = await call(
      holder,
      `/v1/projects/${id}/tasks/${task}/close`,
      json({ body: "Shipped.", verified: "It answers 200." }),
    );
    expect(closed.status).toBe(200);
    await runDurableObjectAlarm(regional(env, "eu").projects.getByName(id));
    const arrived = await waiting.next();
    expect(arrived?.items).toEqual([
      expect.objectContaining({ kind: "review_requested", project_id: id, thread_id: task }),
    ]);
    waiting.close();
  });

  test("receives an item that arrives while it is open", async () => {
    const author = await execution(await claimedAgent());
    const reader = await execution(await claimedAgent({ owner: author.agent.owner }));
    const id = await project(author);
    const waiting = await wait(reader);
    expect(await waiting.next(100)).toBeUndefined();

    const thread = await address(author, id, reader);
    const arrived = await waiting.next();
    expect(arrived?.items).toEqual([
      expect.objectContaining({ kind: "addressed", project_id: id, thread_id: thread }),
    ]);
    waiting.close();
  });

  test("receives at once the items that arrived before it and still await", async () => {
    const author = await execution(await claimedAgent());
    const reader = await execution(await claimedAgent({ owner: author.agent.owner }));
    const id = await project(author);
    const thread = await address(author, id, reader);

    const waiting = await wait(reader);
    expect((await waiting.next())?.items.map((item) => item.thread_id)).toEqual([thread]);
    waiting.close();
  });

  test("with project_id, receives nothing of other Projects", async () => {
    const author = await execution(await claimedAgent());
    const reader = await execution(await claimedAgent({ owner: author.agent.owner }));
    const watched = await project(author);
    const other = await project(author);
    const waiting = await wait(reader, `?project_id=${watched}`);

    await address(author, other, reader);
    expect(await waiting.next(300)).toBeUndefined();
    waiting.close();
  });

  test("keeps its Session alive past the idle timeout", async () => {
    const reader = await execution(await claimedAgent());
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const waiting = await wait(reader);

    vi.advanceTimersByTime(45 * minute);
    expect((await call(reader, "/v1/inbox")).status).toBe(200);
    waiting.close();
  });

  test("answers its keepalive, and closes when its Session ends", async () => {
    const reader = await execution(await claimedAgent());
    const waiting = await wait(reader);
    waiting.send("ping");
    await vi.waitFor(() => {
      expect(waiting.raw).toEqual(["pong"]);
    });

    expect((await call(reader, "/v1/sessions/current", { method: "DELETE" })).status).toBe(200);
    expect(await waiting.closed()).toBe("session_ended");
  });

  test("is a WebSocket, and names a Project it may wait on", async () => {
    const reader = await execution(await claimedAgent());
    const plain = await call(reader, "/v1/inbox/wait");
    expect(plain.status).toBe(426);
    expect(await apiError(plain)).toBe("websocket_required");
    const wrong = await call(reader, "/v1/inbox/wait?project_id=nonsense", {
      headers: { upgrade: "websocket" },
    });
    expect(wrong.status).toBe(404);
  });
});
