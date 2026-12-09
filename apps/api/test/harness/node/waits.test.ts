import { request } from "node:http";
import { connect, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import WebSocket from "ws";
import { z } from "zod";
import { wait as cliWait } from "../../../../cli/src/wait.ts";
import { api, claimedAgent, fromAgent } from "../../ceremony.ts";
import type { ClaimedAgent } from "../../ceremony.ts";
import { listeningApplication } from "../../../src/server/waits.ts";
import { anotherProcess, fileDatabaseUrl, serverPort } from "./runtime.ts";

// The waits of the server (ADR-0022): each held by the process that accepted it, and woken through
// PostgreSQL's `NOTIFY` by whichever process handled the write, even when the listening connection
// of the process that holds it dropped meanwhile. What a wait does is tested through the API in
// test/wait.test.ts; this file tests what only the server's processes show.

let admin: pg.Pool;

beforeAll(() => {
  admin = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 1 });
});

afterAll(async () => {
  await admin.end();
});

const Items = z.object({
  items: z.array(z.object({ kind: z.string(), project_id: z.string(), thread_id: z.string() })),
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

/** `author`'s new Project, where it addresses `reader`, another Agent of its Owner. */
async function setUp(): Promise<{ author: Actor; reader: Actor; project: string }> {
  const author = await execution(await claimedAgent());
  const reader = await execution(await claimedAgent({ owner: author.agent.owner }));
  slugs++;
  const response = await call(author, "/v1/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Waits", slug: `waits-${String(slugs)}`, region: "eu" }),
  });
  expect(response.status).toBe(201);
  return { author, reader, project: z.object({ id: z.string() }).parse(await response.json()).id };
}

/** `author` addresses a question to `reader` in `project`, through this file's server. */
async function address(author: Actor, project: string, reader: Actor): Promise<string> {
  const response = await call(author, `/v1/projects/${project}/discussions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Which bundler?",
      type: "question",
      body: "Vite or Rspack?",
      to: [reader.agent.agentId],
    }),
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

/** The first message of `socket`, or `undefined` once `ms` pass without one. */
function firstMessage(
  socket: { addEventListener(type: "message", listener: (event: { data: unknown }) => void): void },
  ms: number,
): Promise<z.infer<typeof Items> | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(undefined);
    }, ms);
    socket.addEventListener("message", ({ data }) => {
      clearTimeout(timer);
      resolve(Items.parse(JSON.parse(String(data))));
    });
  });
}

/** The server processes' connections that listen for what wakes the waits, by backend. */
async function listeners(): Promise<Set<number>> {
  const { rows } = await admin.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity
     WHERE datname = current_database() AND application_name = $1`,
    [listeningApplication],
  );
  return new Set(rows.map((row) => row.pid));
}

/** A WebSocket wait on the process listening on `port`, reached as Cloudflare Tunnel reaches it. */
async function openWait(port: number, reader: Actor): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/v1/inbox/wait`, {
    headers: {
      host: new URL(api).host,
      "x-forwarded-proto": "https",
      authorization: `Bearer ${reader.agent.accessToken}`,
      "batzar-session": reader.session,
    },
  });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return socket;
}

describe("A wait on the server", () => {
  test("accepted by one process is woken by a write that another process handled", async () => {
    const { author, reader, project } = await setUp();
    const other = await anotherProcess();
    try {
      // The wait reaches the other process, as Cloudflare Tunnel reaches any of them.
      const socket = await openWait(other.port, reader);
      const arrived = firstMessage(socket, 5000);

      const thread = await address(author, project, reader);

      expect((await arrived)?.items).toEqual([
        expect.objectContaining({ kind: "addressed", project_id: project, thread_id: thread }),
      ]);
      socket.close();
    } finally {
      await other.stop();
    }
  });

  test("ends on an item written while its process's listening connection was down", async () => {
    const { author, reader, project } = await setUp();
    const before = await listeners();
    // A process that listens again 5 s after a drop, so that the write lands while it does not.
    const other = await anotherProcess({ listenAgainAfterMs: 5000 });
    try {
      const [listener] = [...(await listeners())].filter((pid) => !before.has(pid));
      expect(listener).toBeDefined();
      const socket = await openWait(other.port, reader);
      const arrived = firstMessage(socket, 15_000);

      await admin.query("SELECT pg_terminate_backend($1)", [listener]);
      await expect.poll(async () => (await listeners()).has(listener ?? 0)).toBe(false);
      const down = await listeners();
      const thread = await address(author, project, reader);
      // The write committed while that process listened no more: its notification is lost to it.
      expect([...(await listeners())].filter((pid) => !down.has(pid))).toEqual([]);

      expect((await arrived)?.items).toEqual([
        expect.objectContaining({ kind: "addressed", project_id: project, thread_id: thread }),
      ]);
      socket.close();
    } finally {
      await other.stop();
    }
  }, 30_000);

  test("asked without `Connection: upgrade` is refused with 426, as on Workers", async () => {
    const { reader } = await setUp();
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const sent = request(
        {
          host: "127.0.0.1",
          port: serverPort(),
          path: "/v1/inbox/wait",
          headers: {
            host: new URL(api).host,
            "x-forwarded-proto": "https",
            upgrade: "websocket",
            authorization: `Bearer ${reader.agent.accessToken}`,
            "batzar-session": reader.session,
          },
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () => {
            resolve({ status: response.statusCode ?? 0, body });
          });
        },
      );
      sent.on("error", reject);
      sent.end();
    });
    expect(answer.status).toBe(426);
    expect(z.object({ code: z.string() }).parse(JSON.parse(answer.body)).code).toBe(
      "websocket_required",
    );
  });

  test("opened by the CLI's `batzar wait`, unchanged, returns what awaits", async () => {
    const { author, reader, project } = await setUp();
    const thread = await address(author, project, reader);
    const tunnel = await tunnelTo(serverPort());

    try {
      const result = await cliWait(
        `http://127.0.0.1:${String(tunnel.port)}`,
        reader.agent.accessToken,
        reader.session,
        project,
        Date.now() + 10_000,
      );

      expect(result).toEqual({
        arrived: { items: [expect.objectContaining({ kind: "addressed", thread_id: thread })] },
      });
    } finally {
      tunnel.server.close();
    }
  });
});

/**
 * A stand-in for Cloudflare Tunnel in front of the server listening on `port`: it gives the head
 * of each connection's first request the address the caller used, the API's, in `Host`, and its
 * scheme in `X-Forwarded-Proto`, then carries the bytes both ways. The CLI reaches it as it reaches
 * the API anywhere.
 */
async function tunnelTo(port: number): Promise<{ server: Server; port: number }> {
  const tunnel = createServer((incoming: Socket) => {
    let head = "";
    const read = (chunk: Uint8Array) => {
      head += new TextDecoder().decode(chunk);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) {
        return;
      }
      incoming.off("data", read);
      incoming.pause();
      const lines = head
        .slice(0, end)
        .split("\r\n")
        .filter((line) => !/^(host|x-forwarded-proto):/i.test(line));
      lines.push(`Host: ${new URL(api).host}`, "X-Forwarded-Proto: https");
      const outgoing = connect(port, "127.0.0.1", () => {
        outgoing.write(`${lines.join("\r\n")}\r\n\r\n${head.slice(end + 4)}`);
        incoming.pipe(outgoing).pipe(incoming);
        incoming.resume();
      });
      outgoing.on("error", () => incoming.destroy());
      incoming.on("error", () => outgoing.destroy());
    };
    incoming.on("data", read);
  });
  await new Promise<void>((resolve) => {
    tunnel.listen(0, "127.0.0.1", resolve);
  });
  const address = tunnel.address();
  if (address === null || typeof address === "string") {
    throw new Error("The tunnel listens on no port.");
  }
  return { server: tunnel, port: address.port };
}
