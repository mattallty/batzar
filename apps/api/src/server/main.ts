import cluster from "node:cluster";
import type { Worker } from "node:cluster";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { logServerEvent } from "../request-log.ts";
import { ConfigurationError, readConfig } from "./config.ts";
import type { ServerConfig } from "./config.ts";
import { jobsIntervalMs, purgeIntervalMs, startServer } from "./server.ts";

// The server's entry point (ADR-0022): `node src/server/main.ts`, or the build of it that the
// Deploy workflow ships (`dist/server/server.mjs`). A primary process reads the configuration from
// the environment, starts the configured number of processes with Node's cluster module, and
// starts another when one dies. They share the port and nothing else but PostgreSQL. On SIGTERM or
// SIGINT, as systemd stops it, the primary stops starting processes and asks each to stop, and
// each finishes the requests under way before it exits. On SIGHUP, as a deploy reloads it, the
// primary replaces the processes one at a time with new ones, which load the code and the
// configuration found then, so that the port always has processes listening. The migrations are
// not applied here but at deploy, once, before the reload: src/server/migrate.ts.

/** How long a process may take to finish its requests before it is killed. */
const stopTimeoutMs = 30_000;

/**
 * How long the primary waits before it starts a process in place of one that died, doubled for
 * each death in a row up to a minute, so that a process that cannot start (a port taken, a
 * database refused) does not spin. A process that lived a minute resets it.
 */
const restartDelayMs = { first: 1000, max: 60_000, healthyAfter: 60_000 };

/**
 * The environment the configuration is read from: the process's own, and over it the file that
 * `ENVIRONMENT_FILE` names, where there is one. Every process reads that file as it starts, so a
 * reload applies the settings a deploy wrote there, which systemd's own environment would not.
 */
function environment(): NodeJS.ProcessEnv {
  const file = process.env.ENVIRONMENT_FILE;
  if (file === undefined || file === "") {
    return process.env;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new ConfigurationError(["ENVIRONMENT_FILE"]);
  }
  return { ...process.env, ...parseEnv(text) };
}

/** The configuration, or null once its error is logged: what is wrong, by name only. */
function configuration(): ServerConfig | null {
  try {
    return readConfig(environment());
  } catch (error) {
    if (error instanceof ConfigurationError) {
      logServerEvent({
        event: "configuration_invalid",
        pid: process.pid,
        variables: error.variables,
      });
      return null;
    }
    throw error;
  }
}

/** The processes alive that no reload is stopping, as `cluster.workers` may still hold one that exited. */
function serving(retiring: ReadonlySet<number>): Array<Worker> {
  return Object.values(cluster.workers ?? {}).filter(
    (worker): worker is Worker =>
      worker !== undefined && !worker.isDead() && !retiring.has(worker.id),
  );
}

function runPrimary(config: ServerConfig): void {
  logServerEvent({ event: "processes_starting", pid: process.pid, processes: config.processes });
  let stopping = false;
  /** The processes alive, counted here: `cluster.workers` may still hold one that exited. */
  let alive = 0;
  let restartDelay = restartDelayMs.first;
  const startedAt = new Map<number, number>();
  /** The processes a reload stops on purpose, which nothing starts again. */
  const retiring = new Set<number>();
  /** The processes a reload started that do not listen yet, with what to tell the reload. */
  const trying = new Map<number, (listening: boolean) => void>();
  /**
   * The processes a reload is replacing: one of them that dies meanwhile is not started again,
   * since the reload starts its replacement, and a process started in its place would be one too
   * many, running the release before.
   */
  const replacing = new Set<number>();

  const fork = (): Worker => {
    const worker = cluster.fork();
    alive += 1;
    startedAt.set(worker.id, Date.now());
    return worker;
  };

  cluster.on("listening", (worker) => {
    trying.get(worker.id)?.(true);
    trying.delete(worker.id);
  });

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
    // A process that a reload stopped, or that it started and that died before listening, is not
    // started again: the reload goes on, or fails, with those still serving.
    if (retiring.delete(worker.id) || replacing.delete(worker.id)) {
      return;
    }
    const trial = trying.get(worker.id);
    if (trial !== undefined) {
      trying.delete(worker.id);
      trial(false);
      return;
    }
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

  /** Starts a process for a reload, and resolves with whether it came to listen. */
  const start = () =>
    new Promise<boolean>((resolve) => {
      trying.set(fork().id, resolve);
    });

  /** Asks `worker` to stop, as SIGTERM does, and resolves once it exited. */
  const retire = (worker: Worker) =>
    new Promise<void>((resolve) => {
      retiring.add(worker.id);
      worker.once("exit", () => resolve());
      worker.process.kill("SIGTERM");
      setTimeout(() => worker.process.kill("SIGKILL"), stopTimeoutMs).unref();
    });

  /**
   * Replaces the processes one at a time: a new one starts, and once it listens, an old one stops
   * and finishes its requests. A configuration that is wrong, or a new process that dies before it
   * listens, ends the reload there, with the processes that serve left serving.
   */
  const reload = async () => {
    const next = configuration();
    if (next === null) {
      logServerEvent({ event: "reload_failed", pid: process.pid, reason: "configuration_invalid" });
      return;
    }
    logServerEvent({ event: "processes_reloading", pid: process.pid, processes: next.processes });
    const old = serving(retiring);
    for (const worker of old) {
      replacing.add(worker.id);
    }
    try {
      for (let index = 0; index < Math.max(next.processes, old.length); index++) {
        if (stopping) {
          return;
        }
        if (index < next.processes && !(await start())) {
          logServerEvent({ event: "reload_failed", pid: process.pid, reason: "process_exited" });
          return;
        }
        const previous = old[index];
        if (previous !== undefined && !previous.isDead()) {
          await retire(previous);
        }
      }
    } finally {
      // Those a failed reload leaves serving are started again if they die, as before it.
      replacing.clear();
    }
    logServerEvent({ event: "processes_reloaded", pid: process.pid, processes: next.processes });
  };
  let reloads = Promise.resolve();
  process.on("SIGHUP", () => {
    // A reload that throws fails alone: the primary, and the processes that serve, stay up.
    reloads = reloads.then(reload).catch(() => {
      logServerEvent({ event: "reload_failed", pid: process.pid, reason: "error" });
    });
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
  let server: Awaited<ReturnType<typeof startServer>>;
  try {
    server = await startServer({
      ...config,
      purgeEveryMs: purgeIntervalMs,
      jobsEveryMs: jobsIntervalMs,
    });
  } catch {
    // The error is not logged: its text may name the database. The primary starts another later.
    logServerEvent({ event: "server_start_failed", pid: process.pid });
    process.exit(1);
  }
  const stop = () => {
    void server.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  // Ctrl-C in a terminal reaches every process of the group: the primary asks them to stop. A
  // hang-up, which would end a process, is the primary's to act on too.
  process.on("SIGINT", () => undefined);
  process.on("SIGHUP", () => undefined);
}

const config = configuration();
if (config === null) {
  process.exit(78); // EX_CONFIG: systemd does not restart a process that will fail again.
}
if (cluster.isPrimary) {
  runPrimary(config);
} else {
  await runWorker(config);
}
