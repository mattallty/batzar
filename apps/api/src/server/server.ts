import { STATUS_CODES, createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "node:net";
import type { Duplex } from "node:stream";
import { getRequestListener } from "@hono/node-server";
import { Pool } from "pg";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { localSocketHeader, socketOf } from "../local-socket.ts";
import type { AcceptedSocket } from "../local-socket.ts";
import { createApi } from "../app.ts";
import { websocketRequired } from "../errors.ts";
import { purgeExpiredRegistrations } from "../identity/purge.ts";
import { sendInboxEmails } from "../inbox/email.ts";
import { purgeExpiredSignIns } from "../owners/purge.ts";
import { purgeWaitlist, sendAdmissionEmails } from "../owners/waitlist.ts";
import { logServerEvent } from "../request-log.ts";
import { serverBindings } from "./bindings.ts";
import { runDueJobs } from "./jobs.ts";
import { projectJobs } from "./projects.ts";
import type { ServerConfig } from "./config.ts";
import { serverStores } from "./stores.ts";
import { Waits } from "./waits.ts";

/** One process of the server, serving the API: what the harness starts, and each process of main.ts. */
export interface RunningServer {
  /** The port it listens on, which the configuration chose, or the system when it asked for 0. */
  readonly port: number;
  /**
   * Deletes what has expired, every `purgeIntervalMs`: the registrations, sign-in codes, sessions
   * and counts past their time.
   */
  purge(): Promise<void>;
  /**
   * Runs the jobs due on the clock (src/server/jobs.ts): the warnings and lapses of Leases, and the
   * erasure of deleted Projects. Every process runs them at an interval; the harness runs them as
   * its clock moves. First, the waits it holds keep their Sessions alive (src/server/waits.ts).
   */
  runJobs(): Promise<void>;
  /**
   * Stops it: it takes no new connection, finishes the requests under way and what they left to
   * do after answering, then closes its connections to PostgreSQL. A connection it holds is never
   * closed under a request a caller may be sending: it answers the requests that still arrive,
   * each with `Connection: close`, and a connection left idle closes as any does, once the time
   * that the server announced for it in `Keep-Alive` has passed, or sooner if its caller closes it.
   */
  stop(): Promise<void>;
}

/** The bytes read past the head of an upgrade request, as Node.js gives them. */
type UpgradeHead = Parameters<WebSocketServer["handleUpgrade"]>[2];

/** What a request may leave the server to do after its answer, as Hono's `executionCtx` names it. */
class AfterAnswers {
  readonly props = {};
  readonly #pending = new Set<Promise<unknown>>();

  waitUntil(promise: Promise<unknown>): void {
    const settled = promise.catch(() => undefined).finally(() => this.#pending.delete(settled));
    this.#pending.add(settled);
  }

  passThroughOnException(): void {}

  /** Waits for everything that requests left to do, including what that work leaves in turn. */
  async drain(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.all(this.#pending);
    }
  }
}

/** How often each process deletes what has expired. */
export const purgeIntervalMs = 15 * 60 * 1000;

/**
 * How often each process runs the jobs that came due: a Lease is warned of and lapses within this
 * much of its time.
 */
export const jobsIntervalMs = 5 * 1000;

/**
 * Starts one process of the server: its pool of connections to PostgreSQL, and the API on HTTP.
 * With `purgeEveryMs`, it deletes what has expired at that interval, which every process does:
 * the deletions are idempotent. With `jobsEveryMs`, it runs the jobs due at that interval, which
 * every process does too, each claiming its own. The harness leaves both out, and runs them as its
 * clock moves. `listenAgainAfterMs` is the first delay before the waits listen again once their
 * connection drops, 1 s unless a test holds it longer.
 */
export async function startServer(
  config: Pick<
    ServerConfig,
    "databaseUrl" | "poolSize" | "processes" | "port" | "host" | "settings"
  > & {
    readonly purgeEveryMs?: number;
    readonly jobsEveryMs?: number;
    readonly listenAgainAfterMs?: number;
  },
): Promise<RunningServer> {
  // The API acts as a role that owns no table, so that the policies of row-level security hold
  // for it (ADR-0022): the one the deployment logs in as, or that a superuser takes, as in tests.
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.poolSize,
    options: "-c role=batzar_api",
  });
  // An idle connection that PostgreSQL drops is replaced by the pool on the next query; the log
  // says it happened, without the error, whose text may quote a query.
  pool.on("error", () => {
    logServerEvent({ event: "database_connection_lost", pid: process.pid });
  });
  // A process that cannot reach its database does not listen, so that a reload that starts it
  // stops there, with the processes before it still serving (src/server/main.ts).
  try {
    await pool.query("SELECT 1");
  } catch (error) {
    await pool.end();
    throw error;
  }
  const waits = new Waits(pool, config.databaseUrl, config.listenAgainAfterMs);
  await waits.start();
  const api = createApi();
  const env = serverBindings(config.settings, serverStores(pool, waits), config.processes);
  const after = new AfterAnswers();
  const listener = getRequestListener(
    async (request) => {
      const response = await api.fetch(request, env, after);
      // A wait asked without `Connection: upgrade` reaches the request listener, not `upgrade`:
      // its end is closed, and the client told to open a WebSocket.
      if (response.headers.has(localSocketHeader)) {
        socketOf(response)?.close(1002, "websocket_required");
        return Response.json(websocketRequired(), { status: 426 });
      }
      return response;
    },
    { overrideGlobalObjects: false },
  );
  /** Whether it stops, from when it no longer takes connections. */
  let stopping = false;
  /** The answers under way, which close their connection if it stops before they are sent. */
  const answering = new Set<ServerResponse>();
  const server = createServer((incoming, outgoing) => {
    incoming.url = addressOf(incoming);
    if (stopping) {
      outgoing.setHeader("connection", "close");
    } else {
      answering.add(outgoing);
      outgoing.once("close", () => answering.delete(outgoing));
    }
    void listener(incoming, outgoing);
  });
  // The upgrade of a wait to a WebSocket (ADR-0009): the API answers it as any request, and an
  // answer that names a local socket (src/local-socket.ts) is upgraded, its socket joined to it.
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (incoming: IncomingMessage, stream: Duplex, head: UpgradeHead) => {
    void upgrade(incoming, stream, head);
  });
  const upgrade = async (incoming: IncomingMessage, stream: Duplex, head: UpgradeHead) => {
    stream.on("error", () => undefined);
    let response: Response;
    try {
      response = await api.fetch(requestOf(incoming), env, after);
    } catch {
      response = new Response(null, { status: 500 });
    }
    const local = response.status === 200 ? socketOf(response) : null;
    if (local === null) {
      await refuse(stream, response);
      return;
    }
    // `ws` answers some upgrades itself, and drops those whose client left, without calling
    // back: the end claimed is then closed, which ends its wait.
    let joined = false;
    stream.once("close", () => {
      if (!joined) {
        local.close(1001, "upgrade_failed");
      }
    });
    if (stream.destroyed) {
      local.close(1001, "upgrade_failed");
      return;
    }
    sockets.handleUpgrade(incoming, stream, head, (socket) => {
      joined = true;
      join(socket, local);
    });
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The server listens on no port.");
  }
  const { port } = address;
  logServerEvent({ event: "server_listening", pid: process.pid, port });

  const purge = async () => {
    const now = Date.now();
    await Promise.all([
      purgeExpiredRegistrations(env, now),
      purgeExpiredSignIns(env, now),
      purgeWaitlist(env, now),
    ]);
  };
  const purges =
    config.purgeEveryMs === undefined
      ? undefined
      : setInterval(() => {
          after.waitUntil(
            purge().catch(() => {
              logServerEvent({ event: "purge_failed", pid: process.pid });
            }),
          );
        }, config.purgeEveryMs).unref();

  const jobs = projectJobs();
  const runProjectJobs = async (now: number) => {
    // The waits keep their Sessions alive whether the jobs fail or not, and the reverse.
    const [kept, ran] = await Promise.allSettled([
      waits.keepAlive(now),
      runDueJobs(pool, now, jobs),
    ]);
    for (const settled of [kept, ran]) {
      if (settled.status === "rejected") {
        throw settled.reason;
      }
    }
  };
  /**
   * Sends the emails that are due: the Inbox emails (#103) and those of the Admissions whose email
   * waited for the budget (#280), each whether the other failed or not, each failure logged apart.
   * It throws the first failure, once both have run.
   */
  const sendDueEmails = async (now: number) => {
    const [inbox, admissions] = await Promise.allSettled([
      sendInboxEmails(env, now),
      sendAdmissionEmails(env, now),
    ]);
    if (inbox.status === "rejected") {
      logServerEvent({ event: "inbox_emails_failed", pid: process.pid });
    }
    if (admissions.status === "rejected") {
      logServerEvent({ event: "admission_emails_failed", pid: process.pid });
    }
    for (const settled of [inbox, admissions]) {
      if (settled.status === "rejected") {
        throw settled.reason;
      }
    }
  };
  /**
   * Runs the jobs, then sends the emails that are due, which the jobs may have made due, whether
   * they failed or not: what the tests run when the clock moves.
   */
  const runJobs = async () => {
    const now = Date.now();
    const [ran] = await Promise.allSettled([runProjectJobs(now)]);
    await sendDueEmails(now);
    if (ran.status === "rejected") {
      throw ran.reason;
    }
  };
  // One run of each at a time in a process: a run that lasts longer than the interval skips the
  // next. The Inbox emails run apart, so that a slow Email Service never holds up the Leases.
  // A run that fails is logged with `failed`, unless it logs its own failures (`undefined`).
  const runner = (run: () => Promise<void>, failed: "jobs_failed" | undefined) => {
    let running: Promise<void> | undefined;
    return () => {
      if (running !== undefined) {
        return;
      }
      running = run()
        .catch(() => {
          if (failed !== undefined) {
            logServerEvent({ event: failed, pid: process.pid });
          }
        })
        .finally(() => {
          running = undefined;
        });
      after.waitUntil(running);
    };
  };
  const projectRun = runner(() => runProjectJobs(Date.now()), "jobs_failed");
  const emailRun = runner(() => sendDueEmails(Date.now()), undefined);
  const jobRuns =
    config.jobsEveryMs === undefined
      ? undefined
      : setInterval(() => {
          projectRun();
          emailRun();
        }, config.jobsEveryMs).unref();

  let stopped: Promise<void> | undefined;
  return {
    port,
    purge,
    runJobs,
    stop() {
      stopped ??= (async () => {
        logServerEvent({ event: "server_stopping", pid: process.pid });
        clearInterval(purges);
        clearInterval(jobRuns);
        stopping = true;
        for (const outgoing of answering) {
          if (!outgoing.headersSent) {
            outgoing.setHeader("connection", "close");
          }
        }
        // Only the listening socket closes here, not the connections it took, as Node's own
        // `server.close()` would close those that carry no request yet (issue #236): one just
        // taken whose request has not arrived, or one kept alive on which a caller is sending its
        // next. Each was then reset under a request sent to the API, during every reload.
        const closed = new Promise<void>((resolve) => {
          Server.prototype.close.call(server, () => {
            resolve();
          });
        });
        // A connection opened that sends nothing would hold it to Node's `headersTimeout`, a
        // minute. Those still idle close once Node has closed every connection kept alive, each
        // when its own time ran out after its last answer: counted from the answers under way, so
        // that none is closed under a request its caller was told it could still send.
        const answered = Promise.all(
          [...answering].map(
            (outgoing) =>
              new Promise<void>((resolve) => {
                outgoing.once("close", () => resolve());
              }),
          ),
        );
        let lapse: NodeJS.Timeout | undefined;
        void answered.then(() => {
          lapse = setTimeout(
            () => server.closeIdleConnections(),
            server.keepAliveTimeout + server.keepAliveTimeoutBuffer,
          );
        });
        // An upgrade under way is refused from here; a wait it opened is closed as it opens. The
        // waits close: each client opens its wait again on another process.
        sockets.close();
        await waits.stop();
        await closed;
        await answered;
        clearTimeout(lapse);
        // `close` of the HTTP server, past the end of its connections, now stops only the timer
        // that Node checks them with, which the listening socket's own close leaves running.
        server.close(() => undefined);
        await after.drain();
        await pool.end();
        logServerEvent({ event: "server_stopped", pid: process.pid });
      })();
      return stopped;
    },
  };
}

/**
 * The address a request was sent to. Behind Cloudflare Tunnel, the only way to the server, a
 * request arrives over HTTP with the address the caller used in `Host` and its scheme in
 * `X-Forwarded-Proto`: the API sees the address the caller used.
 */
function addressOf(incoming: IncomingMessage): string | undefined {
  if (incoming.headers["x-forwarded-proto"] === "https" && incoming.url?.startsWith("/")) {
    return `https://${incoming.headers.host ?? ""}${incoming.url}`;
  }
  return incoming.url;
}

/** The request of an upgrade, as the API reads it: a `GET`, with no body. */
function requestOf(incoming: IncomingMessage): Request {
  const address = addressOf(incoming) ?? "/";
  const url = address.startsWith("/")
    ? `http://${incoming.headers.host ?? "localhost"}${address}`
    : address;
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const each of Array.isArray(value) ? value : [value ?? ""]) {
      headers.append(name, each);
    }
  }
  return new Request(url, { method: incoming.method ?? "GET", headers });
}

/** Writes the API's answer to an upgrade it refused on `stream`, as HTTP, then closes it. */
async function refuse(stream: Duplex, response: Response): Promise<void> {
  const body = new Uint8Array(await response.arrayBuffer());
  const lines = [`HTTP/1.1 ${String(response.status)} ${STATUS_CODES[response.status] ?? ""}`];
  response.headers.forEach((value, name) => {
    if (name !== "content-length" && name !== "connection" && name !== "transfer-encoding") {
      lines.push(`${name}: ${value}`);
    }
  });
  lines.push(`content-length: ${String(body.byteLength)}`, "connection: close", "", "");
  const head = new TextEncoder().encode(lines.join("\r\n"));
  const whole = new Uint8Array(head.byteLength + body.byteLength);
  whole.set(head);
  whole.set(body, head.byteLength);
  stream.end(whole);
}

/** The close codes a WebSocket may send: the others are kept for the protocol itself. */
function sendable(code: number): number {
  return code === 1000 ||
    (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999)
    ? code
    : 1000;
}

/**
 * Joins the WebSocket of a client to the local socket the API gave it: what one receives, the
 * other sends, and either one closing closes the other.
 */
export function join(socket: WebSocket, local: AcceptedSocket): void {
  let open = true;
  local.addEventListener("message", ({ data }) => {
    if (open) {
      socket.send(String(data));
    }
  });
  local.addEventListener("close", ({ code, reason }) => {
    if (open) {
      open = false;
      socket.close(sendable(code), reason);
    }
  });
  local.accept();
  socket.on("message", (data, binary) => {
    if (open && !binary) {
      local.send(data.toString());
    }
  });
  socket.on("close", (code, reason) => {
    if (open) {
      open = false;
      local.close(sendable(code), reason.toString());
    }
  });
  socket.on("error", () => undefined);
}
