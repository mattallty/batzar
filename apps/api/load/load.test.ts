import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { newSigningKey } from "../scripts/signing-key.ts";
import type { ApiSettings } from "../src/server/config.ts";
import { migrate } from "../src/server/migrations.ts";
import { startServer } from "../src/server/server.ts";
import type { RunningServer } from "../src/server/server.ts";
import {
  asAdministrator,
  databaseName,
  databaseUrl,
  dropDatabase,
} from "../test/harness/node/database.ts";
import { Histogram } from "./metrics.ts";
import type { Interval } from "./metrics.ts";
import { layoutOf, loop, peakCallsPerSecond, scaledProfile } from "./profile.ts";
import { merge as mergeIntervals, report } from "./report.ts";
import { runLoad } from "./run.ts";
import { seed } from "./seed.ts";
import type { Manifest } from "./seed.ts";

// The load test's own test (load/README.md): a small run of the profile against the server on a
// database of its own, through the same seed and generator as the run on the server. Every step of
// the loop must answer as the API answers an Agent that follows the skill file, so that a run on the
// server measures the API and not a generator that the API refuses.

describe("the profile", () => {
  test("is 30,000 Agents at about 1,042 calls a second at the peak", () => {
    const profile = scaledProfile(30_000);
    expect(Math.round(peakCallsPerSecond(profile))).toBe(1042);
    const projects = layoutOf(profile).projects;
    expect(projects.reduce((sum, project) => sum + project.agents, 0)).toBe(30_000);
    expect(projects.filter((project) => project.busy)).toHaveLength(240);
    // An Owner has 25 Agents at most (src/limits.ts): one Owner per Project.
    expect(Math.max(...projects.map((project) => project.agents))).toBeLessThanOrEqual(25);
  });

  test("measures latencies within 2%", () => {
    const histogram = new Histogram();
    for (let ms = 1; ms <= 1000; ms++) {
      histogram.record(ms);
    }
    expect(histogram.quantile(0.99)).toBeGreaterThan(990 * 0.98);
    expect(histogram.quantile(0.99)).toBeLessThan(990 * 1.02);
    expect(histogram.quantile(0.5)).toBeGreaterThan(500 * 0.98);
    expect(histogram.quantile(0.5)).toBeLessThan(500 * 1.02);
  });
});

describe("a small run against the server", () => {
  const database = databaseName("file");
  const keys = {
    TOKEN_SIGNING_KEY_EU: newSigningKey("eu"),
    TOKEN_SIGNING_KEY_US: newSigningKey("us"),
  };
  const settings: ApiSettings = {
    ...keys,
    SITE_ORIGIN: "https://load.invalid",
    API_ORIGIN: "https://api.load.invalid",
    EMAIL_DELIVERY: "log",
    EMAIL_DAILY_CAP: "1000",
    TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
    TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
    AUTH_SECRET: randomBytes(32).toString("base64url"),
  };
  const out = mkdtempSync(join(tmpdir(), "batzar-load-"));
  let server: RunningServer | undefined;
  let manifest: Manifest | undefined;
  const intervals: Array<Interval> = [];

  beforeAll(async () => {
    await asAdministrator(async (client) => {
      await client.query(`CREATE DATABASE ${pg.escapeIdentifier(database)}`);
    });
    const pool = new pg.Pool({ connectionString: databaseUrl(database), max: 2 });
    try {
      await migrate(pool);
      manifest = await seed(pool, scaledProfile(12, { addressedEvery: 1 }));
      // Seeding twice would mix generated data with what is there: it refuses.
      await expect(seed(pool, scaledProfile(1))).rejects.toThrow(/holds Owners already/);
    } finally {
      await pool.end();
    }
    server = await startServer({
      databaseUrl: databaseUrl(database),
      poolSize: 4,
      processes: 1,
      port: 0,
      host: "127.0.0.1",
      settings,
      jobsEveryMs: 1000,
    });
    await runLoad({
      manifest,
      target: `http://127.0.0.1:${String(server.port)}`,
      origin: settings.API_ORIGIN,
      keys,
      out,
      shards: 0,
      // A loop of every Agent in each second of the steady phase.
      rate: (12 * loop.length) / 2,
      waitsPerSecond: 100,
      localAddresses: ["127.0.0.1"],
      socketsPerAddress: 8,
      phases: { warmup: 1, steady: 4, reload: 1 },
      intervalMs: 1000,
      onInterval: (_shard, interval) => intervals.push(interval),
    });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await dropDatabase(database);
    rmSync(out, { recursive: true, force: true });
  });

  test("every Agent opens its wait, and Messages addressed to Agents wake them", () => {
    const seen = mergeIntervals(intervals, 6);
    expect(seen.waits.opened).toBeGreaterThanOrEqual(12);
    expect(seen.waits.items ?? 0).toBeGreaterThan(0);
    expect(seen.answers["inbox_handle 200"] ?? 0).toBeGreaterThan(0);
  });

  test("every step of the loop answers as the API answers an Agent", () => {
    const seen = mergeIntervals(intervals, 6);
    expect(seen.failures).toEqual({});
    expect(seen.serverErrors).toBe(0);
    const refused = Object.entries(seen.answers).filter(
      ([key]) => /\s4\d\d\b/.test(key) && !key.startsWith("take 404"),
    );
    expect(refused).toEqual([]);
    for (const step of new Set(loop)) {
      const answered = Object.entries(seen.answers).filter(([key]) => key.startsWith(`${step} 2`));
      expect(answered.length, step).toBeGreaterThan(0);
    }
  });

  test("the report states each criterion", () => {
    const written = report(out, manifest?.profile ?? scaledProfile(12));
    expect(written).toContain("| p99 latency |");
    expect(written).toContain("| 5xx | 0 |");
    expect(readFileSync(join(out, "phase"), "utf8").trim()).toBe("done");
  });
});
