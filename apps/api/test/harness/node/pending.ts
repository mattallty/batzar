// The API tests that wait for their store to move to the server (ADR-0022, docs/roadmap.md), by
// store. They run in the Workers runtime only, until the slice of their store moves it and
// removes them from here; every other test runs on both. vite.config.ts reads this list, and
// ./global-setup.ts prints it.
//
// A file is listed under the store it tests. Most also need the stores before it, as nearly every
// test signs an Owner in and claims an Agent: a file leaves the list in the first slice after
// which it passes on the server, and the slice of its store at the latest. A test of a file that
// has left the list but needs a store still listed waits for it on its own, with
// `test.skipIf(waitsFor(store))` (test/harness/index.ts); the slice of that store removes the mark.

/** A store that has not moved to PostgreSQL yet: its slice, and the test files that wait for it. */
export interface PendingStore {
  readonly store: string;
  readonly issue: number;
  /** Test files of `test/`, by name. */
  readonly files: ReadonlyArray<string>;
}

export const pendingOnTheServer = {
  email: {
    store: "Email through the REST API of Email Service, which can fail",
    issue: 168,
    files: [],
  },
  sessions: {
    store: "Sessions",
    issue: 169,
    files: ["sessions.test.ts"],
  },
  projects: {
    store: "Projects",
    issue: 170,
    files: [
      "brakes.test.ts",
      "brief.test.ts",
      "catch-up.test.ts",
      "errors.test.ts",
      "owner-brief.test.ts",
      "owner-reads.test.ts",
      "owner-writes.test.ts",
      "project-limits.test.ts",
      "projects.test.ts",
      "request-log.test.ts",
      "search.test.ts",
      "standing.test.ts",
      "threads.test.ts",
    ],
  },
  tasks: {
    store: "Tasks, Leases and jobs",
    issue: 171,
    files: [
      "holder.test.ts",
      "owner-tasks.test.ts",
      "project-deletion.test.ts",
      "review-policy.test.ts",
      "tasks.test.ts",
    ],
  },
  wait: {
    store: "Inboxes and the wait",
    issue: 172,
    files: ["inbox.test.ts", "mcp-tools.test.ts", "owner-inbox.test.ts", "wait.test.ts"],
  },
} as const satisfies Record<string, PendingStore>;

/** A store that a test may wait for. */
export type PendingStoreName = keyof typeof pendingOnTheServer;

/** The stores that have not moved to the server yet. */
export const pendingStores: ReadonlyArray<PendingStoreName> = Object.keys(
  pendingOnTheServer,
).filter((name): name is PendingStoreName => Object.hasOwn(pendingOnTheServer, name));
