import { vi } from "vite-plus/test";

// The log of the API, which both backends run in the process of the tests: what it writes to the
// console, line by line.

const logSpies: Array<{ mockRestore(): void }> = [];

/** The lines the API writes to its log from now until the test ends. */
export function captureLog(): ReadonlyArray<string> {
  const lines: Array<string> = [];
  const record = (...args: Array<unknown>) => {
    lines.push(args.map(String).join(" "));
  };
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    logSpies.push(vi.spyOn(console, level).mockImplementation(record));
  }
  return lines;
}

/** Gives the console back, as the test ends. */
export function releaseLog(): void {
  logSpies.splice(0).forEach((spy) => {
    spy.mockRestore();
  });
}
