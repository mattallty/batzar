import cluster from "node:cluster";
import type { Worker } from "node:cluster";
import { realpathSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { logServerEvent } from "../request-log.ts";
import { loadConfig } from "./config.ts";
import type { ServerConfig } from "./config.ts";

// The primary process of the server (ADR-0022), which src/server/main.ts runs: it starts the
// configured number of processes with Node's cluster module, and starts another when one dies.
// They share the port and nothing else but PostgreSQL. On SIGTERM or SIGINT, as systemd stops it,
// the primary stops starting processes and asks each to stop, and each finishes the requests under
// way before it exits.
//
// On SIGHUP, as a deploy reloads it, the primary hands over to the primary of the release that the
// entry point now names: it loads that release's copy of this module, stops acting itself, and the
// new code adopts the processes that serve, then replaces them one at a time with new ones, which
// load the code and the configuration found then, so that the port always has processes listening
// (issue #261). The new release thus reads its settings with its own schema, and runs its own
// primary, without a restart, which would drop calls. This module has no effect on import, as a
// primary of an earlier release imports it: `takeOver` is its contract with those, which a later
// release keeps.

/** How long a process may take to finish its requests before it is killed. */
const stopTimeoutMs = 30_000;

/**
 * How long the primary waits before it starts a process in place of one that died, doubled for
 * each death in a row up to a minute, so that a process that cannot start (a port taken, a
 * database refused) does not spin. A process that lived a minute resets it.
 */
const restartDelayMs = { first: 1000, max: 60_000, healthyAfter: 60_000 };

/**
 * What a primary hands to the next, with the cluster. Fields may be added, never removed or
 * changed: a primary of a later release reads what an earlier one gives.
 */
export interface Handover {
  /** How many processes the primary kept: the next keeps as many where its reload fails. */
  readonly processes: number;
}

/** What a release's primary module offers the primary of an earlier release. */
interface PrimaryModule {
  /**
   * Takes over the cluster from the primary that called it, which no longer acts: adopts the
   * processes alive, and reloads them with the settings found now.
   */
  takeOver(handover: Handover): void;
}

/** The processes alive that no reload is stopping, as `cluster.workers` may still hold one that exited. */
function serving(retiring: ReadonlySet<number>): Array<Worker> {
  return Object.values(cluster.workers ?? {}).filter(
    (worker): worker is Worker =>
      worker !== undefined && !worker.isDead() && !retiring.has(worker.id),
  );
}

/**
 * The primary module of the release that the entry point names now, through `current` on the
 * server, or null for a release from before #261, which has none: it is beside the entry point,
 * `primary.mjs` beside `server.mjs` in a build, `primary.ts` beside `main.ts` in the source.
 */
async function nextPrimary(): Promise<PrimaryModule | null> {
  const entry = process.argv[1];
  if (entry === undefined) {
    return null;
  }
  let file: string;
  try {
    file = realpathSync(join(dirname(entry), `primary${extname(entry)}`));
  } catch {
    return null;
  }
  // The release's own path, through no link: a new release is a new module, the same one the same.
  const loaded: unknown = await import(pathToFileURL(file).href);
  return isPrimaryModule(loaded) ? loaded : null;
}

function isPrimaryModule(value: unknown): value is PrimaryModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "takeOver" in value &&
    typeof value.takeOver === "function"
  );
}

/** Starts the primary and its processes, as the server starts. */
export function startPrimary(config: ServerConfig): void {
  logServerEvent({ event: "processes_starting", pid: process.pid, processes: config.processes });
  const primary = supervise(config.processes);
  for (let index = 0; index < config.processes; index++) {
    primary.fork();
  }
}

/**
 * Takes over the cluster from the primary of an earlier release, which called it and no longer
 * acts: adopts the processes alive, and reloads them with the settings found now, read by this
 * release. Its signature is the contract with the primaries of the releases before.
 */
export function takeOver(handover: Handover): void {
  const primary = supervise(handover.processes);
  logServerEvent({ event: "primary_handed_over", pid: process.pid });
  primary.reload();
}

/**
 * Watches the processes of the cluster, those alive now included, and acts on the signals of
 * systemd, until it stops or hands over. It keeps `target` processes: those its last reload
 * started, or the number it was given.
 */
function supervise(target: number) {
  let stopping = false;
  /** Set once this primary handed over to another, which acts in its place. */
  let handedOver = false;
  /** The processes alive, counted here: `cluster.workers` may still hold one that exited. */
  let alive = 0;
  let restartDelay = restartDelayMs.first;
  const startedAt = new Map<number, number>();
  for (const worker of serving(new Set())) {
    alive += 1;
    startedAt.set(worker.id, Date.now());
  }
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
  /** The processes to start in place of those that died, which a handover leaves to the next. */
  const restarts = new Set<NodeJS.Timeout>();

  /**
   * Starts processes up to `target`, after a reload that failed: those that died before it, whose
   * start a handover cancelled, are started here.
   */
  const topUp = () => {
    for (let count = serving(retiring).length; count < target && !stopping; count++) {
      fork();
    }
  };

  const fork = (): Worker => {
    const worker = cluster.fork();
    alive += 1;
    startedAt.set(worker.id, Date.now());
    return worker;
  };

  const listening = (worker: Worker) => {
    trying.get(worker.id)?.(true);
    trying.delete(worker.id);
  };

  const exited = (worker: Worker, code: number, signal: string) => {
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
    const restart = setTimeout(() => {
      restarts.delete(restart);
      if (!stopping) {
        fork();
      }
    }, delay);
    restarts.add(restart);
  };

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
  const replace = async () => {
    const next = loadConfig();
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
    target = next.processes;
    logServerEvent({ event: "processes_reloaded", pid: process.pid, processes: next.processes });
  };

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

  const attach = (on: boolean) => {
    const method = on ? "on" : "off";
    cluster[method]("listening", listening);
    cluster[method]("exit", exited);
    process[method]("SIGHUP", hangUp);
    process[method]("SIGTERM", stop);
    process[method]("SIGINT", stop);
  };

  /**
   * Leaves the cluster to the primary of the release named now, once it is loaded: this one no
   * longer acts on a signal or a process that exits, and starts none. The next one starts those
   * that died, after its reload. False where the release has none. Where the next one throws as it
   * takes over, this one acts again.
   */
  const handOver = async (): Promise<boolean> => {
    const next = await nextPrimary();
    if (next === null) {
      return false;
    }
    // SIGTERM may have come while it loaded: this primary stops, and the cluster with it.
    if (stopping) {
      return true;
    }
    handedOver = true;
    attach(false);
    for (const restart of restarts) {
      clearTimeout(restart);
    }
    try {
      next.takeOver({ processes: target });
    } catch (error) {
      handedOver = false;
      attach(true);
      topUp();
      throw error;
    }
    return true;
  };

  let reloads = Promise.resolve();
  /**
   * Runs `task` after the reloads before it. One that throws fails alone: the primary, and the
   * processes that serve, stay up.
   */
  const queue = (task: () => Promise<void>) => {
    reloads = reloads
      .then(async () => {
        if (!stopping) {
          await task();
        }
      })
      .catch(() => {
        logServerEvent({ event: "reload_failed", pid: process.pid, reason: "error" });
      });
  };
  /**
   * Reloads through the next primary, or by itself for a release from before #261. A hang-up that
   * came while it handed over goes on to the next primary, which reloads again.
   */
  const hangUp = () =>
    queue(async () => {
      if (handedOver) {
        process.emit("SIGHUP", "SIGHUP");
      } else if (!(await handOver())) {
        await replace();
      }
    });
  attach(true);

  return {
    fork,
    reload: () =>
      queue(async () => {
        if (!handedOver) {
          await replace();
          topUp();
        }
      }),
  };
}
