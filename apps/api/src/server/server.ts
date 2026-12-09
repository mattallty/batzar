import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Pool } from "pg";
import { createApi } from "../app.ts";
import { purgeExpiredRegistrations } from "../identity/purge.ts";
import { purgeExpiredSignIns } from "../owners/purge.ts";
import { logServerEvent } from "../request-log.ts";
import { serverBindings } from "./bindings.ts";
import { runDueJobs } from "./jobs.ts";
import { projectJobs } from "./projects.ts";
import type { ServerConfig } from "./config.ts";
import { serverStores } from "./stores.ts";

/** One process of the server, serving the API: what the harness starts, and each process of main.ts. */
export interface RunningServer {
  /** The port it listens on, which the configuration chose, or the system when it asked for 0. */
  readonly port: number;
  /**
   * Deletes what has expired, as the cron trigger of the Worker does every 15 minutes: the
   * registrations, sign-in codes, sessions and counts past their time.
   */
  purge(): Promise<void>;
  /**
   * Runs the jobs due on the clock (src/server/jobs.ts): the warnings and lapses of Leases, and the
   * erasure of deleted Projects. Every process runs them at an interval; the harness runs them as
   * its clock moves.
   */
  runJobs(): Promise<void>;
  /**
   * Stops it: it takes no new connection, finishes the requests under way and what they left to
   * do after answering, then closes its connections to PostgreSQL.
   */
  stop(): Promise<void>;
}

/** What a request may leave the server to do after its answer, as the Workers runtime allows. */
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

/** How often each process deletes what has expired, as often as the Worker's cron trigger. */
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
 * clock moves.
 */
export async function startServer(
  config: Pick<
    ServerConfig,
    "databaseUrl" | "poolSize" | "processes" | "port" | "host" | "settings"
  > & { readonly purgeEveryMs?: number; readonly jobsEveryMs?: number },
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
  const api = createApi();
  const env = serverBindings(config.settings, serverStores(pool), config.processes);
  const after = new AfterAnswers();
  const listener = getRequestListener((request) => api.fetch(request, env, after), {
    overrideGlobalObjects: false,
  });
  const server = createServer((incoming, outgoing) => {
    // Behind Cloudflare Tunnel, the only way to the server, a request arrives over HTTP with the
    // address the caller used in `Host` and its scheme in `X-Forwarded-Proto`: the API sees the
    // address the caller used, as it did on Workers.
    if (incoming.headers["x-forwarded-proto"] === "https" && incoming.url?.startsWith("/")) {
      incoming.url = `https://${incoming.headers.host ?? ""}${incoming.url}`;
    }
    void listener(incoming, outgoing);
  });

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
    await Promise.all([purgeExpiredRegistrations(env, now), purgeExpiredSignIns(env, now)]);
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
  const runJobs = () => runDueJobs(pool, Date.now(), jobs);
  // One run at a time in a process: a run that lasts longer than the interval skips the next.
  let running: Promise<void> | undefined;
  const jobRuns =
    config.jobsEveryMs === undefined
      ? undefined
      : setInterval(() => {
          if (running !== undefined) {
            return;
          }
          running = runJobs()
            .catch(() => {
              logServerEvent({ event: "jobs_failed", pid: process.pid });
            })
            .finally(() => {
              running = undefined;
            });
          after.waitUntil(running);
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
        const closed = new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
        // Connections kept alive but idle would hold `close` open: they carry no request.
        server.closeIdleConnections();
        await closed;
        await after.drain();
        await pool.end();
        logServerEvent({ event: "server_stopped", pid: process.pid });
      })();
      return stopped;
    },
  };
}
