import { describe, expect, test } from "vite-plus/test";
import type { RateLimit } from "../../../src/env.ts";
import { inMemory } from "../../../src/server/rate-limits.ts";
import { clock } from "../index.ts";

// The coarse limits of the server (ADR-0022), per access token and per network address, counted in
// each process's memory: each process allows its share, for a window of a minute. Their tests
// through the API are in edge-rate-limit.test.ts; these check the share.

async function calls(limiter: RateLimit, key: string, count: number): Promise<Array<boolean>> {
  const answers: Array<boolean> = [];
  for (let index = 0; index < count; index++) {
    answers.push((await limiter.limit({ key })).success);
  }
  return answers;
}

describe("a coarse limit of the server", () => {
  test("allows each of four processes a quarter of the limit, per key", async () => {
    const limiter = inMemory(60, 4);

    expect(await calls(limiter, "v4:192.0.2.1", 16)).toEqual([...Array(15).fill(true), false]);
    expect(await calls(limiter, "v4:192.0.2.2", 1)).toEqual([true]);
  });

  test("starts a new window a minute after the first call of the last one", async () => {
    clock.stop();
    const limiter = inMemory(2, 1);
    expect(await calls(limiter, "token", 3)).toEqual([true, true, false]);

    await clock.advance(59_999);
    expect(await calls(limiter, "token", 1)).toEqual([false]);
    await clock.advance(1);
    expect(await calls(limiter, "token", 3)).toEqual([true, true, false]);
  });
});
