import { execFileSync } from "node:child_process";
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
    for (const script of ["ready", "ready:ci"]) {
      expect(plannedTasks(script)).toEqual(
        expect.arrayContaining(["test", "apps/api#test", "apps/web#test", "apps/cli#test"]),
      );
    }
  });
});
