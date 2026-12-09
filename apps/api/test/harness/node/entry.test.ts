import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, test } from "vite-plus/test";
import { z } from "zod";
import { copyDatabase, databaseName, databaseUrl, dropDatabase } from "./database.ts";
import { setting } from "../index.ts";

// The server's entry point (src/server/main.ts), as systemd runs it: `node src/server/main.ts`,
// configured by its environment, in several processes, logging identifiers only, and stopping
// cleanly on SIGTERM.

const main = join(import.meta.dirname, "../../../src/server/main.ts");

let database: string;

beforeAll(async () => {
  database = databaseName("file");
  await copyDatabase(inject("templateDatabase"), database);
});

afterAll(async () => {
  await dropDatabase(database);
});

/** Every line the server may log: identifiers, counts, codes and names, never content. */
const LogLine = z.discriminatedUnion("event", [
  z.strictObject({
    event: z.literal("processes_starting"),
    pid: z.number(),
    processes: z.number(),
  }),
  z.strictObject({ event: z.literal("server_listening"), pid: z.number(), port: z.number() }),
  z.strictObject({ event: z.literal("server_stopping"), pid: z.number() }),
  z.strictObject({ event: z.literal("server_stopped"), pid: z.number() }),
  z.strictObject({
    event: z.literal("process_exited"),
    pid: z.number(),
    code: z.number().nullable(),
    signal: z.string().nullable(),
  }),
  z.strictObject({
    event: z.literal("configuration_invalid"),
    pid: z.number(),
    variables: z.array(z.string()),
  }),
  z.strictObject({
    event: z.literal("request"),
    request_id: z.string(),
    method: z.string(),
    route: z.string(),
    status: z.number(),
  }),
]);

type LogLine = z.infer<typeof LogLine>;

/** The server, started as systemd would, and what it wrote on its standard output. */
interface Started {
  readonly child: ChildProcess;
  readonly lines: Array<LogLine>;
  readonly stderr: Array<string>;
  /** Resolves once a line matches `predicate`. */
  until(predicate: (line: LogLine) => boolean): Promise<LogLine>;
  /** Resolves with the exit code once the server exits. */
  readonly exited: Promise<number | null>;
}

function start(environment: NodeJS.ProcessEnv): Started {
  const child = spawn(process.execPath, [main], {
    env: { PATH: process.env.PATH ?? "", ...environment },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: Array<LogLine> = [];
  const stderr: Array<string> = [];
  const waiting: Array<{ predicate: (line: LogLine) => boolean; resolve: (l: LogLine) => void }> =
    [];
  let buffer = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    const complete = buffer.split("\n");
    buffer = complete.pop() ?? "";
    for (const text of complete.filter((each) => each !== "")) {
      const line = LogLine.parse(JSON.parse(text));
      lines.push(line);
      for (const waiter of waiting.filter((each) => each.predicate(line))) {
        waiting.splice(waiting.indexOf(waiter), 1);
        waiter.resolve(line);
      }
    }
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk));
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", resolve);
  });
  return {
    child,
    lines,
    stderr,
    exited,
    until: (predicate) => {
      const found = lines.find(predicate);
      return found === undefined
        ? new Promise((resolve) => {
            waiting.push({ predicate, resolve });
          })
        : Promise.resolve(found);
    },
  };
}

function configured() {
  return {
    DATABASE_URL: databaseUrl(database),
    PROCESSES: "2",
    PORT: "0",
    SITE_ORIGIN: "https://batzar.test",
    API_ORIGIN: "https://api.batzar.test",
    EMAIL_DELIVERY: "log",
    EMAIL_DAILY_CAP: "1000",
    TURNSTILE_SITE_KEY: setting("TURNSTILE_SITE_KEY") ?? "",
    TURNSTILE_SECRET_KEY: setting("TURNSTILE_SECRET_KEY") ?? "",
    TOKEN_SIGNING_KEY_EU: setting("TOKEN_SIGNING_KEY_EU") ?? "",
    TOKEN_SIGNING_KEY_US: setting("TOKEN_SIGNING_KEY_US") ?? "",
    AUTH_SECRET: "an AUTH_SECRET of the entry point's test, long enough",
  };
}

describe("the server's entry point", () => {
  test("serves the API from its processes, and stops cleanly on SIGTERM", async () => {
    const server = start(configured());

    const listening = () => server.lines.filter((line) => line.event === "server_listening");
    await server.until(() => listening().length === 2);
    const { port } = z.object({ port: z.number() }).parse(listening()[0]);
    const response = await fetch(`http://127.0.0.1:${port}/v1/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok" });
    await server.until((line) => line.event === "request");

    server.child.kill("SIGTERM");

    expect(await server.exited).toBe(0);
    expect(server.stderr.join("")).toBe("");
    const events = server.lines.map((line) => line.event);
    expect(events.filter((event) => event === "server_listening")).toHaveLength(2);
    expect(events.filter((event) => event === "server_stopped")).toHaveLength(3);
    expect(server.lines.filter((line) => line.event === "process_exited")).toEqual([
      expect.objectContaining({ code: 0, signal: null }),
      expect.objectContaining({ code: 0, signal: null }),
    ]);
    expect(server.lines.at(-1)).toMatchObject({ event: "server_stopped", pid: server.child.pid });
  });

  test("refuses to start without its configuration, naming what is missing and nothing else", async () => {
    const { AUTH_SECRET: _secret, DATABASE_URL: _database, ...rest } = configured();
    const server = start({ ...rest, TOKEN_SIGNING_KEY_EU: "" });

    expect(await server.exited).toBe(78);
    expect(server.lines).toEqual([
      {
        event: "configuration_invalid",
        pid: server.child.pid,
        variables: ["AUTH_SECRET", "DATABASE_URL", "TOKEN_SIGNING_KEY_EU"],
      },
    ]);
    expect(JSON.stringify(server.lines)).not.toContain(rest.TOKEN_SIGNING_KEY_US);
  });

  test("refuses to send email without the account and token of Email Service's REST API", async () => {
    const server = start({ ...configured(), EMAIL_DELIVERY: "send" });

    expect(await server.exited).toBe(78);
    expect(server.lines).toEqual([
      {
        event: "configuration_invalid",
        pid: server.child.pid,
        variables: ["EMAIL_ACCOUNT_ID", "EMAIL_API_TOKEN"],
      },
    ]);
  });
});
