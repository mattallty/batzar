import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Shard } from "./generator.ts";
import type { ShardConfig } from "./generator.ts";
import type { Interval, Phase } from "./metrics.ts";
import { peakCallsPerSecond } from "./profile.ts";
import type { Manifest } from "./seed.ts";

/**
 * A load run: the generator's shards, each a process of its own with a share of the Projects and of
 * the rate, prepared together, then run through the phases while the run writes what they saw. The
 * files of a run, in its directory:
 *
 * - `intervals.jsonl`, one line per shard and interval;
 * - `phases.jsonl`, when each phase began;
 * - `phase`, the phase under way, which the script that runs it on the server reads.
 */

export interface RunOptions {
  readonly manifest: Manifest;
  readonly target: string;
  readonly origin: string;
  readonly keys: ShardConfig["keys"];
  /** Where the run writes its files. */
  readonly out: string;
  /** Shard processes; 0 runs a single shard in this process, as the tests do. */
  readonly shards: number;
  /** The calls a second, every shard together: the profile's peak unless given. */
  readonly rate?: number | undefined;
  readonly waitsPerSecond: number;
  readonly localAddresses: ReadonlyArray<string>;
  readonly socketsPerAddress: number;
  /** How long each phase lasts after the preparation, in seconds. */
  readonly phases: { readonly warmup: number; readonly steady: number; readonly reload: number };
  readonly intervalMs: number;
  /** Called with every interval as it arrives, besides the file. */
  readonly onInterval?: (shard: number, interval: Interval) => void;
}

/** What the parent tells a shard process. */
type ToShard =
  | { readonly type: "config"; readonly config: ShardConfig; readonly waitsPerSecond: number }
  | { readonly type: "start" }
  | { readonly type: "phase"; readonly phase: Phase }
  | { readonly type: "stop" };

/** What a shard process tells the parent. */
type FromShard =
  | { readonly type: "prepared"; readonly agents: number }
  | { readonly type: "interval"; readonly interval: Interval }
  | { readonly type: "stopped" };

/** Runs the load of `options` to its end. */
export async function runLoad(options: RunOptions): Promise<void> {
  mkdirSync(options.out, { recursive: true });
  const intervals = join(options.out, "intervals.jsonl");
  writeFileSync(intervals, "");
  const record = (shard: number, interval: Interval) => {
    appendFileSync(intervals, `${JSON.stringify({ shard, ...interval })}\n`);
    options.onInterval?.(shard, interval);
  };
  const phase = (name: Phase | "done") => {
    writeFileSync(join(options.out, "phase"), `${name}\n`);
    appendFileSync(
      join(options.out, "phases.jsonl"),
      `${JSON.stringify({ phase: name, at: Date.now() })}\n`,
    );
  };
  phase("prepare");
  const configs = shardConfigs(options);
  const shards =
    options.shards === 0
      ? configs.map((config, index) => inProcess(config, options, (i) => record(index, i)))
      : configs.map((config, index) => inChild(config, options, (i) => record(index, i)));
  await Promise.all(shards.map((shard) => shard.prepared));
  phase("warmup");
  for (const shard of shards) {
    shard.send({ type: "start" });
  }
  await sleep(options.phases.warmup * 1000);
  for (const next of ["steady", "reload"] as const) {
    phase(next);
    for (const shard of shards) {
      shard.send({ type: "phase", phase: next });
    }
    await sleep(options.phases[next] * 1000);
  }
  for (const shard of shards) {
    shard.send({ type: "stop" });
  }
  await Promise.all(shards.map((shard) => shard.stopped));
  phase("done");
}

/** The Projects of the run dealt to the shards in turn, each with its share of the rate. */
function shardConfigs(options: RunOptions): Array<ShardConfig> {
  const { manifest } = options;
  const count = Math.max(1, options.shards);
  const rate = options.rate ?? peakCallsPerSecond(manifest.profile);
  const agents = manifest.projects.reduce((sum, project) => sum + project.agents.length, 0);
  const dealt = Array.from({ length: count }, (_, shard) =>
    manifest.projects.filter((_project, index) => index % count === shard),
  );
  let firstAgent = 0;
  return dealt.map((projects) => {
    const mine = projects.reduce((sum, project) => sum + project.agents.length, 0);
    const config: ShardConfig = {
      target: options.target,
      origin: options.origin,
      keys: options.keys,
      profile: manifest.profile,
      projects,
      rate: agents === 0 ? 0 : (rate * mine) / agents,
      localAddresses: options.localAddresses,
      socketsPerAddress: options.socketsPerAddress,
      firstAgent,
    };
    firstAgent += mine;
    return config;
  });
}

interface ShardHandle {
  readonly prepared: Promise<void>;
  readonly stopped: Promise<void>;
  send(message: ToShard): void;
}

/** A shard in this process. */
function inProcess(
  config: ShardConfig,
  options: RunOptions,
  record: (interval: Interval) => void,
): ShardHandle {
  const shard = new Shard(config);
  const waitsPerSecond = options.waitsPerSecond / Math.max(1, options.shards);
  let ticker: NodeJS.Timeout | undefined;
  const stopped = Promise.withResolvers<void>();
  return {
    prepared: shard.prepare(waitsPerSecond),
    stopped: stopped.promise,
    send(message) {
      switch (message.type) {
        case "start":
          shard.start("warmup");
          ticker = setInterval(() => record(shard.interval()), options.intervalMs);
          break;
        case "phase":
          record(shard.interval());
          shard.enter(message.phase);
          break;
        case "stop":
          clearInterval(ticker);
          shard.stop();
          record(shard.interval());
          stopped.resolve();
          break;
        case "config":
          break;
      }
    },
  };
}

/** A shard in a process of its own, running `shardProcess` below. */
function inChild(
  config: ShardConfig,
  options: RunOptions,
  record: (interval: Interval) => void,
): ShardHandle {
  const child: ChildProcess = fork(
    process.argv[1] ?? "",
    ["shard", "--interval", String(options.intervalMs / 1000)],
    {
      execArgv: process.execArgv,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  const prepared = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const handle: ShardHandle = {
    prepared: prepared.promise,
    stopped: stopped.promise,
    send(message) {
      child.send(message);
    },
  };
  child.on("message", (message: FromShard) => {
    switch (message.type) {
      case "prepared":
        prepared.resolve();
        break;
      case "interval":
        record(message.interval);
        break;
      case "stopped":
        stopped.resolve();
        child.disconnect();
        break;
    }
  });
  child.on("exit", () => {
    prepared.resolve();
    stopped.resolve();
  });
  handle.send({
    type: "config",
    config,
    waitsPerSecond: options.waitsPerSecond / Math.max(1, options.shards),
  });
  return handle;
}

/** The body of a shard process: `load.mjs shard`, which the run forks. */
export function shardProcess(intervalMs: number): void {
  let shard: Shard | undefined;
  let ticker: NodeJS.Timeout | undefined;
  process.on("message", (message: ToShard) => {
    switch (message.type) {
      case "config":
        shard = new Shard(message.config);
        void shard.prepare(message.waitsPerSecond).then(() => {
          send({ type: "prepared", agents: shard?.agents ?? 0 });
        });
        break;
      case "start":
        shard?.start("warmup");
        ticker = setInterval(() => {
          if (shard !== undefined) {
            send({ type: "interval", interval: shard.interval() });
          }
        }, intervalMs);
        break;
      case "phase":
        if (shard !== undefined) {
          send({ type: "interval", interval: shard.interval() });
          shard.enter(message.phase);
        }
        break;
      case "stop":
        clearInterval(ticker);
        if (shard !== undefined) {
          shard.stop();
          send({ type: "interval", interval: shard.interval() });
        }
        send({ type: "stopped" });
        break;
    }
  });
}

/** Tells the parent of a shard process. */
function send(message: FromShard): void {
  process.send?.(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
