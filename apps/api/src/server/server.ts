import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Pool } from "pg";
import { createApi } from "../app.ts";
import { logServerEvent } from "../request-log.ts";
import { serverBindings } from "./bindings.ts";
import type { ServerConfig } from "./config.ts";
import { serverStores } from "./stores.ts";

/** One process of the server, serving the API: what the harness starts, and each process of main.ts. */
export interface RunningServer {
  /** The port it listens on, which the configuration chose, or the system when it asked for 0. */
  readonly port: number;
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

/** Starts one process of the server: its pool of connections to PostgreSQL, and the API on HTTP. */
export async function startServer(
  config: Pick<ServerConfig, "databaseUrl" | "poolSize" | "port" | "host" | "settings">,
): Promise<RunningServer> {
  const pool = new Pool({ connectionString: config.databaseUrl, max: config.poolSize });
  // An idle connection that PostgreSQL drops is replaced by the pool on the next query; the log
  // says it happened, without the error, whose text may quote a query.
  pool.on("error", () => {
    logServerEvent({ event: "database_connection_lost", pid: process.pid });
  });
  const api = createApi();
  const env = serverBindings(config.settings, serverStores(pool));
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

  let stopped: Promise<void> | undefined;
  return {
    port,
    stop() {
      stopped ??= (async () => {
        logServerEvent({ event: "server_stopping", pid: process.pid });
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
