import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { addAll, Histogram } from "./metrics.ts";
import type { Counts, Interval, Phase } from "./metrics.ts";
import { peakCallsPerSecond, writingSteps } from "./profile.ts";
import type { Profile } from "./profile.ts";
import type { Sample } from "./sampler.ts";

/**
 * The report of a load run, from the files it left: what the generator saw, phase by phase, what the
 * server did meanwhile, and each criterion of issue #174 met or not.
 */

/** The criteria of the issue, at the peak rate sustained for 30 minutes. */
export const criteria = {
  p99Ms: 500,
  serverErrors: 0,
  serverCpu: 0.7,
  archiveLagMs: 60_000,
} as const;

// The lines of the files of a run, as the generator, the sampler and the script that runs it on the
// server write them.
const histogramLine = z.object({
  buckets: z.array(z.tuple([z.number(), z.number()])),
  count: z.number(),
  max: z.number(),
});
const countsLine = z.record(z.string(), z.number());
const phaseName = z.enum(["prepare", "warmup", "steady", "reload"]);
const intervalLine: z.ZodType<Interval & { readonly shard: number }> = z.object({
  shard: z.number(),
  at: z.number(),
  phase: phaseName,
  latency: histogramLine,
  routes: z.record(z.string(), histogramLine),
  answers: countsLine,
  failures: countsLine,
  waits: countsLine,
  waitsOpen: z.number(),
  skipped: z.number(),
  behind: z.number(),
  loopDelayMs: z.number(),
});
const phaseLine = z.object({ phase: z.union([phaseName, z.literal("done")]), at: z.number() });
const sampleLine: z.ZodType<Sample> = z.object({
  at: z.number(),
  servingCpu: z.number(),
  allCpu: z.number(),
  cpus: z.number(),
  units: z.record(z.string(), z.object({ cores: z.number(), memory: z.number() })),
  processes: z.array(z.object({ pid: z.number(), rss: z.number(), connections: z.number() })),
  memoryAvailable: z.number(),
  memoryTotal: z.number(),
  postgres: z.record(z.string(), z.union([z.number(), z.string(), z.null()])),
});
/** A line the API logged during the run, but a request's: its reloads and processes. */
const eventLine = z.looseObject({ event: z.string(), at: z.number().optional() });
/** What the script that ran it knows of the machine and the settings. */
const machineFile = z.record(z.string(), z.string());

interface RunFiles {
  readonly intervals: ReadonlyArray<Interval & { readonly shard: number }>;
  readonly phases: ReadonlyArray<z.infer<typeof phaseLine>>;
  readonly samples: ReadonlyArray<Sample>;
  readonly events: ReadonlyArray<z.infer<typeof eventLine>>;
  readonly machine: z.infer<typeof machineFile>;
}

function lines<T>(path: string, schema: z.ZodType<T>): Array<T> {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => schema.parse(JSON.parse(line)));
}

export function readRun(directory: string): RunFiles {
  const machine = join(directory, "machine.json");
  return {
    intervals: lines(join(directory, "intervals.jsonl"), intervalLine),
    phases: lines(join(directory, "phases.jsonl"), phaseLine),
    samples: lines(join(directory, "samples.jsonl"), sampleLine),
    events: lines(join(directory, "events.jsonl"), eventLine),
    machine: existsSync(machine)
      ? machineFile.parse(JSON.parse(readFileSync(machine, "utf8")))
      : {},
  };
}

/** Whether `at` falls in `window`. */
function within(window: { start: number; end: number } | undefined, at: number): boolean {
  return window !== undefined && at > window.start && at <= window.end;
}

function mean(values: ReadonlyArray<number>): number {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
}

/** What the generator saw over some intervals, merged across shards. */
export interface Seen {
  readonly seconds: number;
  readonly calls: number;
  readonly latency: Histogram;
  readonly routes: Map<string, Histogram>;
  readonly answers: Counts;
  readonly failures: Counts;
  readonly waits: Counts;
  readonly serverErrors: number;
  readonly skipped: number;
  readonly behind: number;
  readonly loopDelayMs: number;
}

export function merge(intervals: ReadonlyArray<Interval>, seconds: number): Seen {
  const latency = new Histogram();
  const routes = new Map<string, Histogram>();
  const answers: Counts = {};
  const failures: Counts = {};
  const waits: Counts = {};
  let skipped = 0;
  let behind = 0;
  let loopDelayMs = 0;
  for (const interval of intervals) {
    latency.merge(interval.latency);
    for (const [route, data] of Object.entries(interval.routes)) {
      let histogram = routes.get(route);
      if (histogram === undefined) {
        histogram = new Histogram();
        routes.set(route, histogram);
      }
      histogram.merge(data);
    }
    addAll(answers, interval.answers);
    addAll(failures, interval.failures);
    addAll(waits, interval.waits);
    skipped += interval.skipped;
    behind += interval.behind;
    loopDelayMs = Math.max(loopDelayMs, interval.loopDelayMs);
  }
  const serverErrors = Object.entries(answers)
    .filter(([key]) => /\s5\d\d\b/.test(key))
    .reduce((sum, [, count]) => sum + count, 0);
  const failed = Object.values(failures).reduce((sum, count) => sum + count, 0);
  return {
    seconds,
    calls: latency.count + failed,
    latency,
    routes,
    answers,
    failures,
    waits,
    serverErrors,
    skipped,
    behind,
    loopDelayMs,
  };
}

/** When each phase began and ended. */
function windows(files: RunFiles): Map<Phase, { start: number; end: number }> {
  const result = new Map<Phase, { start: number; end: number }>();
  files.phases.forEach((entry, index) => {
    const next = files.phases[index + 1];
    if (entry.phase !== "done" && next !== undefined) {
      result.set(entry.phase, { start: entry.at, end: next.at });
    }
  });
  return result;
}

const ms = (value: number) => `${value < 10 ? value.toFixed(1) : Math.round(value).toString()} ms`;
const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(2)} GiB`;
const mib = (bytes: number) => `${(bytes / 2 ** 20).toFixed(0)} MiB`;
const verdict = (ok: boolean) => (ok ? "met" : "**not met**");

/** The age of the oldest segment waiting for the archive, in milliseconds, at a sample. */
function archiveLag(sample: Sample): number {
  const oldest = sample.postgres.oldest_ready_at;
  return typeof oldest === "number" ? Math.max(0, sample.at - oldest) : 0;
}

/** The report, in Markdown, of the run in `directory`. */
export function report(directory: string, profile: Profile): string {
  const files = readRun(directory);
  const phases = windows(files);
  const out: Array<string> = [];
  const steady = phases.get("steady");
  const seenIn = (phase: Phase) => {
    const window = phases.get(phase);
    return merge(
      files.intervals.filter((interval) => interval.phase === phase),
      window === undefined ? 0 : (window.end - window.start) / 1000,
    );
  };

  out.push("## The machine and the settings", "");
  for (const [name, value] of Object.entries(files.machine)) {
    out.push(`- ${name}: ${String(value)}`);
  }

  out.push(
    "",
    "## The profile",
    "",
    `- ${String(profile.agents)} Agents, ${String(profile.callsPerAgentPerDay)} calls each a day, the peak hour at ${String(profile.peakFactor)} times the mean: **${peakCallsPerSecond(profile).toFixed(0)} calls a second** at the peak, every call counted (waits opened, tokens, items handled).`,
    `- Projects of ${String(profile.projects.agentsPerProject)} Agents of one Owner, and ${percent(profile.projects.busyShare)} of the Agents in busy Projects of ${String(profile.projects.agentsPerBusyProject)}, each taking the next ready Task (ADR-0023); backlogs of ${String(profile.projects.backlog)} and ${String(profile.projects.busyBacklog)} Tasks.`,
    `- Each Agent holds a wait open between two calls (\`batzar wait --timeout 10m\`), with a keepalive every ${String(profile.keepaliveMs / 1000)} s; one Message in ${String(profile.addressedEvery)} is addressed to another Agent of the Project, which wakes its wait.`,
    `- Messages of ${String(profile.messageCharacters)} characters.`,
  );

  const measured = seenIn("steady");
  out.push("", "## At the peak, sustained", "");
  if (steady === undefined || measured.calls === 0) {
    out.push("The run has no steady phase.");
  } else {
    const samples = files.samples.filter((sample) => within(steady, sample.at));
    // The server's CPU, as it would be without the generator: every core's work but the generator's,
    // over every core. The cores the generator leaves to the server show how busy those were.
    const serverCpu = samples.map(
      (sample) =>
        (sample.allCpu * sample.cpus - (sample.units.generator?.cores ?? 0)) / sample.cpus,
    );
    const servingCpu = samples.map((sample) => sample.servingCpu);
    const lag = Math.max(0, ...samples.map(archiveLag));
    const p99 = measured.latency.quantile(0.99);
    const minutes = new Map<number, Array<Interval>>();
    for (const interval of files.intervals.filter((each) => each.phase === "steady")) {
      const minute = Math.floor((interval.at - steady.start) / 60_000);
      minutes.set(minute, [...(minutes.get(minute) ?? []), interval]);
    }
    const worstMinute = Math.max(
      0,
      ...[...minutes.values()].map((each) => merge(each, 60).latency.quantile(0.99)),
    );
    const failures = Object.values(measured.failures).reduce((sum, count) => sum + count, 0);
    const meanCpu = mean(serverCpu);
    const maxCpu = Math.max(0, ...serverCpu);
    out.push(
      `${(measured.seconds / 60).toFixed(1)} minutes, **${(measured.calls / measured.seconds).toFixed(0)} calls a second** on average.`,
      "",
      "| Criterion | Measured | Limit | |",
      "| --- | --- | --- | --- |",
      `| p99 latency | ${ms(p99)} (worst minute ${ms(worstMinute)}) | ${ms(criteria.p99Ms)} | ${verdict(p99 < criteria.p99Ms)} |`,
      `| 5xx | ${String(measured.serverErrors)} | none | ${verdict(measured.serverErrors === 0)} |`,
      `| Calls without an answer | ${String(failures)} | none | ${verdict(failures === 0)} |`,
      `| CPU of the server, the generator's left out | ${percent(meanCpu)} mean, ${percent(maxCpu)} at worst | ${percent(criteria.serverCpu)} | ${verdict(maxCpu < criteria.serverCpu)} |`,
      `| WAL archive behind | ${(lag / 1000).toFixed(0)} s at worst | ${String(criteria.archiveLagMs / 1000)} s | ${verdict(lag <= criteria.archiveLagMs)} |`,
      "",
      `The cores the generator left to the server were ${percent(mean(servingCpu))} busy on average, ${percent(Math.max(0, ...servingCpu))} at worst.`,
      "",
      `Latency over every call: p50 ${ms(measured.latency.quantile(0.5))}, p95 ${ms(measured.latency.quantile(0.95))}, p99 ${ms(p99)}, max ${ms(measured.latency.max)}.`,
      "",
      "| Call | Calls | Share | p50 | p99 | Answers |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    const total = measured.latency.count;
    let writes = 0;
    for (const [route, histogram] of [...measured.routes].toSorted(
      (a, b) => b[1].count - a[1].count,
    )) {
      if (writingSteps.has(route) || route === "inbox_handle") {
        writes += histogram.count;
      }
      const statuses = Object.entries(measured.answers)
        .filter(([key]) => key.startsWith(`${route} `))
        .map(([key, count]) => `${key.slice(route.length + 1)}: ${String(count)}`)
        .join(", ");
      out.push(
        `| \`${route}\` | ${String(histogram.count)} | ${percent(histogram.count / total)} | ${ms(histogram.quantile(0.5))} | ${ms(histogram.quantile(0.99))} | ${statuses} |`,
      );
    }
    out.push(
      "",
      `Writes are ${percent(writes / total)} of the calls.`,
      `Failures: ${JSON.stringify(measured.failures)}. Steps skipped because their Agent was still busy: ${String(measured.skipped)}. Calls the generator could not start in time: ${String(measured.behind)}. The generator's event loop lagged ${ms(measured.loopDelayMs)} at worst.`,
    );
    const units = new Map<string, Array<number>>();
    for (const each of samples) {
      for (const [name, unit] of Object.entries(each.units)) {
        units.set(name, [...(units.get(name) ?? []), unit.cores]);
      }
    }
    out.push("", "Cores used, mean and worst sample:", "");
    for (const [name, cores] of units) {
      out.push(
        `- ${name}: ${mean(cores).toFixed(2)} mean, ${Math.max(...cores).toFixed(2)} at worst`,
      );
    }
    const first = samples[0]?.postgres;
    const last = samples.at(-1)?.postgres;
    const delta = (name: string) => Number(last?.[name] ?? 0) - Number(first?.[name] ?? 0);
    out.push(
      "",
      `PostgreSQL: ${(delta("commits") / measured.seconds).toFixed(0)} commits a second, ${(delta("wal_bytes") / measured.seconds / 2 ** 20).toFixed(2)} MiB of WAL a second, ${String(delta("deadlocks"))} deadlocks, ${String(Math.max(0, ...samples.map((each) => Number(each.postgres.waiting_on_locks ?? 0))))} sessions waiting on a lock at worst, ${String(Math.max(0, ...samples.map((each) => Number(each.postgres.connections ?? 0))))} connections at worst of ${String(first?.max_connections ?? "?")}, of which ${String(Math.max(0, ...samples.map((each) => Number(each.postgres.listening ?? 0))))} only listen for the waits (\`batzar_waits\`); the database of the run grew to ${gib(Number(last?.database_bytes ?? 0))}.`,
    );
  }

  out.push("", "## The waits", "");
  // The waits open at the end of the steady phase: the last interval of each shard.
  const lastOfShard = new Map<number, number>();
  for (const interval of files.intervals.filter((each) => each.phase === "steady")) {
    lastOfShard.set(interval.shard, interval.waitsOpen);
  }
  const waitsOpen = [...lastOfShard.values()].reduce((sum, value) => sum + value, 0);
  out.push(
    `${String(waitsOpen)} waits open at the end of the steady phase. In the meantime the waits saw ${JSON.stringify(seenIn("steady").waits)}.`,
    "",
  );
  const held = files.samples.filter((each) => within(steady, each.at));
  const busiest = held.reduce<Sample | undefined>(
    (best, each) =>
      best === undefined ||
      each.processes.reduce((sum, p) => sum + p.connections, 0) >
        best.processes.reduce((sum, p) => sum + p.connections, 0)
        ? each
        : best,
    undefined,
  );
  const before = files.samples.find((each) => each.processes.length > 0);
  if (busiest === undefined) {
    out.push("No sample during the steady phase.");
  } else {
    const minAvailable = Math.min(...files.samples.map((each) => each.memoryAvailable));
    out.push(
      `At most ${String(busiest.processes.reduce((sum, p) => sum + p.connections, 0))} connections held at once by the API's processes, waits and kept-alive connections together. Memory available on the machine: ${gib(minAvailable)} at least, of ${gib(busiest.memoryTotal)}.`,
      "",
      "| Process | Connections | Resident memory | Before the waits |",
      "| --- | --- | --- | --- |",
    );
    for (const process of busiest.processes) {
      const was = before?.processes.find((each) => each.pid === process.pid);
      out.push(
        `| ${String(process.pid)} | ${String(process.connections)} | ${mib(process.rss)} | ${was === undefined ? "?" : mib(was.rss)} |`,
      );
    }
    const grown = busiest.processes.reduce((sum, p) => {
      const was = before?.processes.find((each) => each.pid === p.pid);
      return was === undefined ? sum : sum + (p.rss - was.rss);
    }, 0);
    const connections = busiest.processes.reduce((sum, p) => sum + p.connections, 0);
    if (connections > 0) {
      out.push(
        "",
        `The processes grew by ${mib(grown)} in all from before the waits: at most ${(grown / Math.max(1, waitsOpen) / 1024).toFixed(1)} KiB per wait, the calls' kept-alive connections (${String(Math.max(0, connections - waitsOpen))}) and the work of the load included. The waits spread over the processes as their connections do.`,
      );
    }
  }

  const reload = phases.get("reload");
  out.push(
    "",
    "## Reloads under load",
    "",
    "The generator calls the API on the loopback, as Cloudflare Tunnel does, but not through the tunnel: a kept-alive connection that a stopping process closes is seen here by Node's HTTP client, not by `cloudflared`, which may send a GET again on its own. A failure counts as `reused` when the call went out on a connection kept alive from an earlier call: that is the race of the #227 review.",
    "",
  );
  if (reload === undefined) {
    out.push("The run has no reload phase.");
  } else {
    const seen = seenIn("reload");
    const reloads = files.events.filter(
      (each) => each.event === "processes_reloading" || each.event === "processes_reloaded",
    );
    out.push(
      `${String(reloads.filter((each) => each.event === "processes_reloaded").length)} reloads of the API during ${(seen.seconds / 60).toFixed(1)} minutes at the same rate. Each replaces the processes one at a time (src/server/main.ts).`,
      "",
      `- Calls that got no answer: ${JSON.stringify(seen.failures)}.`,
      `- 5xx: ${String(seen.serverErrors)}.`,
      `- Waits: ${JSON.stringify(seen.waits)}.`,
      `- Latency: p99 ${ms(seen.latency.quantile(0.99))}, max ${ms(seen.latency.max)}.`,
    );
  }
  return `${out.join("\n")}\n`;
}
