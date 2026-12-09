import cluster from "node:cluster";
import { logServerEvent } from "../request-log.ts";
import { ConfigurationError, readConfig } from "./config.ts";
import type { ServerConfig } from "./config.ts";
import { jobsIntervalMs, purgeIntervalMs, startServer } from "./server.ts";

// The server's entry point (ADR-0022): `node src/server/main.ts`. A primary process reads the
// configuration from the environment, starts the configured number of processes with Node's
// cluster module, and starts another when one dies. They share the port and nothing else but
// PostgreSQL. On SIGTERM or SIGINT, as systemd stops it, the primary stops starting processes and
// asks each to stop, and each finishes the requests under way before it exits. The migrations
// are not applied here but at deploy, once: src/server/migrate.ts.

/** How long a process may take to finish its requests before it is killed. */
const stopTimeoutMs = 30_000;

/**
 * How long the primary waits before it starts a process in place of one that died, doubled for
 * each death in a row up to a minute, so that a process that cannot start (a port taken, a
 * database refused) does not spin. A process that lived a minute resets it.
 */
const restartDelayMs = { first: 1000, max: 60_000, healthyAfter: 60_000 };

function configuration(): ServerConfig {
  try {
    return readConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      logServerEvent({
        event: "configuration_invalid",
        pid: process.pid,
        variables: error.variables,
      });
      process.exit(78); // EX_CONFIG: systemd does not restart a process that will fail again.
    }
    throw error;
  }
}

function runPrimary(config: ServerConfig): void {
  logServerEvent({ event: "processes_starting", pid: process.pid, processes: config.processes });
  let stopping = false;
  /** The processes alive, counted here: `cluster.workers` may still hold one that exited. */
  let alive = 0;
  let restartDelay = restartDelayMs.first;
  const startedAt = new Map<number, number>();

  const fork = () => {
    const worker = cluster.fork();
    alive += 1;
    startedAt.set(worker.id, Date.now());
  };

  cluster.on("exit", (worker, code, signal) => {
    alive -= 1;
    logServerEvent({ event: "process_exited", pid: worker.process.pid ?? 0, code, signal });
    if (stopping) {
      if (alive === 0) {
        logServerEvent({ event: "server_stopped", pid: process.pid });
        process.exit(0);
      }
      return;
    }
    const lived = Date.now() - (startedAt.get(worker.id) ?? 0);
    startedAt.delete(worker.id);
    if (lived >= restartDelayMs.healthyAfter) {
      restartDelay = restartDelayMs.first;
    }
    const delay = restartDelay;
    restartDelay = Math.min(restartDelay * 2, restartDelayMs.max);
    setTimeout(() => {
      if (!stopping) {
        fork();
      }
    }, delay);
  });

  const stop = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    logServerEvent({ event: "server_stopping", pid: process.pid });
    if (alive === 0) {
      logServerEvent({ event: "server_stopped", pid: process.pid });
      process.exit(0);
    }
    for (const worker of Object.values(cluster.workers ?? {})) {
      worker?.process.kill("SIGTERM");
    }
    setTimeout(() => {
      for (const worker of Object.values(cluster.workers ?? {})) {
        worker?.process.kill("SIGKILL");
      }
    }, stopTimeoutMs).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  for (let index = 0; index < config.processes; index++) {
    fork();
  }
}

async function runWorker(config: ServerConfig): Promise<void> {
  const server = await startServer({
    ...config,
    purgeEveryMs: purgeIntervalMs,
    jobsEveryMs: jobsIntervalMs,
  });
  const stop = () => {
    void server.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  // Ctrl-C in a terminal reaches every process of the group: the primary asks them to stop.
  process.on("SIGINT", () => undefined);
}

const config = configuration();
if (cluster.isPrimary) {
  runPrimary(config);
} else {
  await runWorker(config);
}
