import { appendFileSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import pg from "pg";

/**
 * What the server does during a load run, read every few seconds on the server itself (Linux): the
 * CPU of the cores that serve, and of each systemd unit of the run; the memory of each process of the
 * API with the waits it holds; and, from PostgreSQL, its connections, its locks, its database of the
 * run and how far the archive of the write-ahead log is behind, as the server's `archive` check
 * measures it: the age of the oldest segment waiting for pgBackRest.
 */

export interface SamplerOptions {
  /** A connection to PostgreSQL as a role that may read the archive's status (pg_monitor). */
  readonly databaseUrl: string;
  /** The database of the run. */
  readonly database: string;
  /** The primary process of the API of the run, whose children serve. */
  readonly apiPid: number;
  /** The port the API of the run listens on, to count the connections each process holds. */
  readonly port: number;
  /** The cgroups of the units to measure, by name, such as `api`, `postgresql`, `generator`. */
  readonly cgroups: Readonly<Record<string, string>>;
  /** The cores the generator leaves to the API and PostgreSQL. */
  readonly servingCpus: ReadonlyArray<number>;
  readonly out: string;
  readonly everyMs: number;
}

/** One sample, a line of `samples.jsonl`. */
export interface Sample {
  readonly at: number;
  /** The busy share of the serving cores since the last sample, from 0 to 1. */
  readonly servingCpu: number;
  /** The busy share of every core. */
  readonly allCpu: number;
  /** The cores of the machine. */
  readonly cpus: number;
  /** Cores each unit used since the last sample, and its memory now, in bytes. */
  readonly units: Record<string, { readonly cores: number; readonly memory: number }>;
  /** Each process of the API: its resident memory in bytes and the connections it holds. */
  readonly processes: ReadonlyArray<{
    readonly pid: number;
    readonly rss: number;
    readonly connections: number;
  }>;
  readonly memoryAvailable: number;
  readonly memoryTotal: number;
  readonly postgres: Record<string, number | string | null>;
}

export async function sample(options: SamplerOptions, until: () => boolean): Promise<void> {
  const client = new pg.Client({ connectionString: options.databaseUrl });
  await client.connect();
  let cpus = readCpus();
  let units = readUnits(options.cgroups);
  let last = Date.now();
  try {
    while (!until()) {
      await sleep(options.everyMs);
      const now = Date.now();
      const nextCpus = readCpus();
      const nextUnits = readUnits(options.cgroups);
      const seconds = (now - last) / 1000;
      const line: Sample = {
        at: now,
        servingCpu: busy(cpus, nextCpus, options.servingCpus),
        allCpu: busy(cpus, nextCpus, [...nextCpus.keys()]),
        cpus: nextCpus.size,
        units: Object.fromEntries(
          Object.entries(nextUnits).map(([name, unit]) => [
            name,
            {
              cores: (unit.usageUsec - (units[name]?.usageUsec ?? unit.usageUsec)) / 1e6 / seconds,
              memory: unit.memory,
            },
          ]),
        ),
        processes: apiProcesses(options.apiPid, options.port),
        ...memory(),
        postgres: await postgres(client, options.database),
      };
      appendFileSync(options.out, `${JSON.stringify(line)}\n`);
      cpus = nextCpus;
      units = nextUnits;
      last = now;
    }
  } finally {
    await client.end();
  }
}

/** Busy and total jiffies of each core, from /proc/stat. */
function readCpus(): Map<number, { busy: number; total: number }> {
  const cpus = new Map<number, { busy: number; total: number }>();
  for (const line of readFileSync("/proc/stat", "utf8").split("\n")) {
    const match = /^cpu(\d+)\s+(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const fields = (match[2] ?? "").split(/\s+/).map(Number);
    // user nice system idle iowait irq softirq steal: idle and iowait are not busy.
    const total = fields.slice(0, 8).reduce((sum, value) => sum + value, 0);
    const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
    cpus.set(Number(match[1]), { busy: total - idle, total });
  }
  return cpus;
}

function busy(
  before: Map<number, { busy: number; total: number }>,
  after: Map<number, { busy: number; total: number }>,
  cores: ReadonlyArray<number>,
): number {
  let used = 0;
  let total = 0;
  for (const core of cores) {
    const was = before.get(core);
    const is = after.get(core);
    if (was !== undefined && is !== undefined) {
      used += is.busy - was.busy;
      total += is.total - was.total;
    }
  }
  return total === 0 ? 0 : used / total;
}

function readUnits(
  cgroups: Readonly<Record<string, string>>,
): Record<string, { usageUsec: number; memory: number }> {
  return Object.fromEntries(
    Object.entries(cgroups).map(([name, path]) => {
      const base = `/sys/fs/cgroup${path}`;
      const stat = readOr(`${base}/cpu.stat`);
      const usage = Number(/^usage_usec (\d+)$/m.exec(stat)?.[1] ?? 0);
      return [name, { usageUsec: usage, memory: Number(readOr(`${base}/memory.current`) || 0) }];
    }),
  );
}

/** The processes of the API of the run: the children of its primary. */
function apiProcesses(
  primary: number,
  port: number,
): Array<{ pid: number; rss: number; connections: number }> {
  const established = establishedSockets(port);
  const children: Array<{ pid: number; rss: number; connections: number }> = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const stat = readOr(`/proc/${entry}/stat`);
    // The parent's pid is the fourth field, after the command in parentheses.
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (parent !== primary) {
      continue;
    }
    const rss = Number(/^VmRSS:\s+(\d+) kB$/m.exec(readOr(`/proc/${entry}/status`))?.[1] ?? 0);
    let connections = 0;
    try {
      for (const fd of readdirSync(`/proc/${entry}/fd`)) {
        const target = readlinkOr(`/proc/${entry}/fd/${fd}`);
        const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
        if (inode !== undefined && established.has(inode)) {
          connections += 1;
        }
      }
    } catch {
      // The process ended meanwhile.
    }
    children.push({ pid: Number(entry), rss: rss * 1024, connections });
  }
  return children;
}

/** The inodes of the sockets connected to `port` on this machine, from /proc/net/tcp and tcp6. */
function establishedSockets(port: number): Set<string> {
  const inodes = new Set<string>();
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of readOr(file).split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      // local_address rem_address st … inode: established (01) on the port the API listens on.
      if (fields[1]?.endsWith(`:${hex}`) && fields[3] === "01" && fields[9] !== undefined) {
        inodes.add(fields[9]);
      }
    }
  }
  return inodes;
}

function memory() {
  const info = readOr("/proc/meminfo");
  const kb = (name: string) =>
    Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(info)?.[1] ?? 0) * 1024;
  return { memoryAvailable: kb("MemAvailable"), memoryTotal: kb("MemTotal") };
}

async function postgres(
  client: pg.Client,
  database: string,
): Promise<Record<string, number | string | null>> {
  const { rows } = await client.query<Record<string, number | string | null>>(
    `SELECT
       (SELECT count(*)::integer FROM pg_stat_activity WHERE backend_type = 'client backend') AS connections,
       (SELECT count(*)::integer FROM pg_stat_activity WHERE datname = $1) AS run_connections,
       (SELECT count(*)::integer FROM pg_stat_activity WHERE datname = $1 AND application_name = 'batzar_waits') AS listening,
       (SELECT count(*)::integer FROM pg_stat_activity WHERE datname = $1 AND state = 'active') AS active,
       (SELECT count(*)::integer FROM pg_stat_activity WHERE wait_event_type = 'Lock') AS waiting_on_locks,
       current_setting('max_connections')::integer AS max_connections,
       (SELECT (extract(epoch FROM min(modification)) * 1000)::bigint FROM pg_ls_archive_statusdir() WHERE name LIKE '%.ready') AS oldest_ready_at,
       (SELECT count(*)::integer FROM pg_ls_archive_statusdir() WHERE name LIKE '%.ready') AS ready_segments,
       a.last_archived_wal, a.failed_count::integer AS archive_failures,
       (SELECT wal_bytes::bigint FROM pg_stat_wal) AS wal_bytes,
       d.xact_commit::bigint AS commits, d.xact_rollback::bigint AS rollbacks, d.deadlocks::bigint AS deadlocks,
       d.blks_hit::bigint AS blocks_hit, d.blks_read::bigint AS blocks_read,
       pg_database_size($1)::bigint AS database_bytes
     FROM pg_stat_archiver a, pg_stat_database d WHERE d.datname = $1`,
    [database],
  );
  return Object.fromEntries(
    Object.entries(rows[0] ?? {}).map(([name, value]) => [
      name,
      typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value,
    ]),
  );
}

function readOr(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function readlinkOr(path: string): string {
  try {
    return readlinkSync(path);
  } catch {
    return "";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
