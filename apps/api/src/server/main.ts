import cluster from "node:cluster";
import { logServerEvent } from "../request-log.ts";
import { loadConfig } from "./config.ts";
import type { ServerConfig } from "./config.ts";
import { startPrimary } from "./primary.ts";
import { jobsIntervalMs, purgeIntervalMs, startServer } from "./server.ts";

// The server's entry point (ADR-0022): `node src/server/main.ts`, or the build of it that the
// Deploy workflow ships (`dist/server/server.mjs`). A primary process reads the configuration from
// the environment and runs the processes that serve the API with Node's cluster module, which
// src/server/primary.ts describes: it replaces them one at a time on SIGHUP, as a deploy reloads
// it, after it handed over to the primary of the new release. Each process loads the code and the
// configuration found as it starts. The migrations are not applied here but at deploy, once,
// before the reload: src/server/migrate.ts.

async function runWorker(config: ServerConfig): Promise<void> {
  let server: Awaited<ReturnType<typeof startServer>>;
  try {
    server = await startServer({
      ...config,
      purgeEveryMs: purgeIntervalMs,
      jobsEveryMs: jobsIntervalMs,
    });
  } catch {
    // The error is not logged: its text may name the database. The primary starts another later.
    logServerEvent({ event: "server_start_failed", pid: process.pid });
    process.exit(1);
  }
  const stop = () => {
    void server.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  // Ctrl-C in a terminal reaches every process of the group: the primary asks them to stop. A
  // hang-up, which would end a process, is the primary's to act on too.
  process.on("SIGINT", () => undefined);
  process.on("SIGHUP", () => undefined);
}

const config = loadConfig();
if (config === null) {
  process.exit(78); // EX_CONFIG: systemd does not restart a process that will fail again.
}
if (cluster.isPrimary) {
  startPrimary(config);
} else {
  await runWorker(config);
}
