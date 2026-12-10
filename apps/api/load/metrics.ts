/**
 * What a load run counts: latencies in histograms of logarithmic buckets, about 2% wide, which merge
 * across the generator's shards and across intervals; and counts by name.
 */

/** The growth of a bucket over the one below it. */
const growth = 1.02;
const logGrowth = Math.log(growth);

/** Latencies in milliseconds, from 10 µs up. */
export class Histogram {
  /** Calls by bucket: the bucket `i` holds latencies up to `growth ** i` hundredths of a millisecond. */
  readonly buckets = new Map<number, number>();
  count = 0;
  max = 0;

  record(ms: number): void {
    const index = Math.max(0, Math.ceil(Math.log(Math.max(ms, 0.01) * 100) / logGrowth));
    this.buckets.set(index, (this.buckets.get(index) ?? 0) + 1);
    this.count += 1;
    this.max = Math.max(this.max, ms);
  }

  merge(other: HistogramData): void {
    for (const [index, count] of other.buckets) {
      this.buckets.set(index, (this.buckets.get(index) ?? 0) + count);
    }
    this.count += other.count;
    this.max = Math.max(this.max, other.max);
  }

  /** The latency under which a share `q` of the calls answered, in milliseconds; 0 without calls. */
  quantile(q: number): number {
    if (this.count === 0) {
      return 0;
    }
    const rank = Math.ceil(q * this.count);
    let seen = 0;
    for (const index of [...this.buckets.keys()].toSorted((a, b) => a - b)) {
      seen += this.buckets.get(index) ?? 0;
      if (seen >= rank) {
        return Math.min(this.max, growth ** index / 100);
      }
    }
    return this.max;
  }

  toJSON(): HistogramData {
    return { buckets: [...this.buckets], count: this.count, max: this.max };
  }

  static from(data: HistogramData): Histogram {
    const histogram = new Histogram();
    histogram.merge(data);
    return histogram;
  }
}

/** A histogram as JSON, between the shards and in the files of a run. */
export interface HistogramData {
  readonly buckets: ReadonlyArray<readonly [number, number]>;
  readonly count: number;
  readonly max: number;
}

/** Counts by name. */
export type Counts = Record<string, number>;

export function add(counts: Counts, name: string, by = 1): void {
  counts[name] = (counts[name] ?? 0) + by;
}

export function addAll(counts: Counts, other: Readonly<Counts>): void {
  for (const [name, value] of Object.entries(other)) {
    add(counts, name, value);
  }
}

/**
 * What a shard of the generator saw in one interval: the latency of every call and by route, the
 * answers by route and status, the failures by kind (a connection refused or reset, a timeout), and
 * what the waits did.
 */
export interface Interval {
  /** When the interval ended, in milliseconds since the epoch. */
  readonly at: number;
  readonly phase: Phase;
  readonly latency: HistogramData;
  readonly routes: Record<string, HistogramData>;
  /** Answers by `route status`, such as `take 200`, with the error's code, such as `take 404 no_ready_task`. */
  readonly answers: Counts;
  /** Calls that got no answer, by `route how`, such as `task_get GET reused ECONNRESET`. */
  readonly failures: Counts;
  /** What the waits did: `opened`, `closed <code>`, `error <code>`, `items`, `pings`, `pongs`. */
  readonly waits: Counts;
  /** Waits open at the end of the interval. */
  readonly waitsOpen: number;
  /** Steps that found their Agent still busy with its last call, and were skipped. */
  readonly skipped: number;
  /** Calls the shard could not start in time, more than a second behind its rate. */
  readonly behind: number;
  /** The worst delay of the shard's event loop in the interval, in milliseconds. */
  readonly loopDelayMs: number;
}

/** The phases of a run: preparing, warming up, the 30 minutes measured, and the reloads after. */
export type Phase = "prepare" | "warmup" | "steady" | "reload";

/** Builds the intervals of one shard. */
export class Recorder {
  #latency = new Histogram();
  #routes = new Map<string, Histogram>();
  #answers: Counts = {};
  #failures: Counts = {};
  #waits: Counts = {};
  #skipped = 0;
  #behind = 0;

  /** A call answered: an error's code, where the API gave one, is counted with its status. */
  answered(route: string, status: number, ms: number, code?: string): void {
    this.#latency.record(ms);
    let histogram = this.#routes.get(route);
    if (histogram === undefined) {
      histogram = new Histogram();
      this.#routes.set(route, histogram);
    }
    histogram.record(ms);
    add(this.#answers, `${route} ${String(status)}${code === undefined ? "" : ` ${code}`}`);
  }

  failed(route: string, kind: string): void {
    add(this.#failures, `${route} ${kind}`);
  }

  wait(event: string): void {
    add(this.#waits, event);
  }

  skipped(): void {
    this.#skipped += 1;
  }

  behind(calls: number): void {
    this.#behind += calls;
  }

  /** The interval ended now: what it saw, and a fresh one starts. */
  close(phase: Phase, waitsOpen: number, loopDelayMs: number): Interval {
    const interval: Interval = {
      at: Date.now(),
      phase,
      latency: this.#latency.toJSON(),
      routes: Object.fromEntries([...this.#routes].map(([route, h]) => [route, h.toJSON()])),
      answers: this.#answers,
      failures: this.#failures,
      waits: this.#waits,
      waitsOpen,
      skipped: this.#skipped,
      behind: this.#behind,
      loopDelayMs,
    };
    this.#latency = new Histogram();
    this.#routes = new Map();
    this.#answers = {};
    this.#failures = {};
    this.#waits = {};
    this.#skipped = 0;
    this.#behind = 0;
    return interval;
  }
}
