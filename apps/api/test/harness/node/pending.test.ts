import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { pendingOnTheServer } from "./pending.ts";

// The list of tests pending on the server names files that exist, each once.

describe("the tests pending on the server", () => {
  test("are files of test/, each listed under one store", async () => {
    const files = await readdir(join(import.meta.dirname, "../.."));
    const listed = Object.values(pendingOnTheServer).flatMap((store) => store.files);

    expect(listed.filter((file) => !files.includes(file))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
  });
});
