import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";

const root = join(import.meta.dirname, "..");

// A run plan maps each task, `package#task`, to its steps; a step that calls `vp run` holds the plan
// it expands to.
const Plan = z.record(
  z.string(),
  z.object({ steps: z.array(z.object({ plan: z.unknown().optional() })) }),
);

function tasksIn(plan: unknown): Array<string> {
  return Object.entries(Plan.parse(plan)).flatMap(([task, { steps }]) => [
    task,
    ...steps.flatMap((step) => (step.plan === undefined ? [] : tasksIn(step.plan))),
  ]);
}

// Every task that `vp run <script>` would run, without running any.
function plannedTasks(script: string): Array<string> {
  const output = execFileSync(
    join(root, "node_modules", ".bin", "vp"),
    ["run", "--dry-run", "--json", script],
    { cwd: root, encoding: "utf8" },
  );
  return tasksIn(z.object({ plan: z.unknown() }).parse(JSON.parse(output)).plan);
}

describe("vp run ready", () => {
  test("runs the tests of every package, the CLI's included", () => {
    expect(plannedTasks("ready")).toEqual(
      expect.arrayContaining(["test", "apps/api#test", "apps/web#test", "apps/cli#test"]),
    );
  });

  test("leaves the CLI's tests out of ready:ci, because the CLI workflow runs them on each system", () => {
    const tasks = plannedTasks("ready:ci");
    expect(tasks).toEqual(expect.arrayContaining(["test", "apps/api#test", "apps/web#test"]));
    expect(tasks).not.toContain("apps/cli#test");
  });
});

// Runs the script that `vp run ready` runs in apps/cli, with only `path` to look for cargo in.
function runCliTests(path: string) {
  return spawnSync(process.execPath, [join(root, "scripts", "cargo-test.ts")], {
    cwd: join(root, "apps", "cli"),
    env: { PATH: path },
    encoding: "utf8",
  });
}

describe("the CLI's tests", () => {
  test("run the command of the CLI workflow and fail as it fails", () => {
    const bin = mkdtempSync(join(tmpdir(), "batzar-cargo-"));
    try {
      writeFileSync(join(bin, "cargo"), '#!/bin/sh\necho "cargo $*" >&2\nexit 3\n', {
        mode: 0o755,
      });
      const run = runCliTests(bin);
      expect(run.stderr).toContain("cargo test --workspace --locked");
      expect(run.status).toBe(3);
    } finally {
      rmSync(bin, { recursive: true });
    }
  });

  test("are skipped with a warning where cargo is not on the PATH", () => {
    const run = runCliTests("");
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("Skipped the CLI's tests: cargo was not found on the PATH.");
  });
});
