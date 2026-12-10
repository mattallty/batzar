import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, inject, test } from "vite-plus/test";
import { z } from "zod";
import { copyDatabase, databaseName, databaseUrl, dropDatabase } from "./database.ts";
import { setting } from "../index.ts";
import { environmentFile as settingsFile } from "../../../scripts/environment-file.ts";

// The server's entry point (src/server/main.ts), as systemd runs it: `node src/server/main.ts`,
// configured by its environment, in several processes, logging identifiers only, stopping
// cleanly on SIGTERM, and replacing its processes one at a time on SIGHUP, as a deploy reloads it.

const main = join(import.meta.dirname, "../../../src/server/main.ts");

let database: string;
/** Where the tests write the files that ENVIRONMENT_FILE names. */
let directory: string;

beforeAll(async () => {
  database = databaseName("file");
  await copyDatabase(inject("templateDatabase"), database);
  directory = await mkdtemp(join(tmpdir(), "batzar-entry-"));
});

afterAll(async () => {
  await dropDatabase(database);
  await rm(directory, { recursive: true, force: true });
});

/**
 * How long a test that starts the server may take. Each process it starts loads the API from its
 * source, which takes a second, and three on a machine under load; a reload starts them one after
 * another: the test of SIGHUP starts five, three in a row, which took 14 s under load (issue #236).
 */
const processesTimeoutMs = 60_000;

/** Every line the server may log: identifiers, counts, codes and names, never content. */
const LogLine = z.discriminatedUnion("event", [
  z.strictObject({
    event: z.enum(["processes_starting", "processes_reloading", "processes_reloaded"]),
    pid: z.number(),
    processes: z.number(),
  }),
  z.strictObject({
    event: z.literal("reload_failed"),
    pid: z.number(),
    reason: z.enum(["configuration_invalid", "process_exited", "error"]),
  }),
  z.strictObject({ event: z.literal("server_listening"), pid: z.number(), port: z.number() }),
  z.strictObject({ event: z.literal("server_stopping"), pid: z.number() }),
  z.strictObject({ event: z.literal("primary_handed_over"), pid: z.number() }),
  z.strictObject({
    event: z.enum([
      "server_start_failed",
      "database_connection_lost",
      "waits_listening_lost",
      "jobs_failed",
      "purge_failed",
    ]),
    pid: z.number(),
  }),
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

function start(environment: NodeJS.ProcessEnv, entry = main): Started {
  const child = spawn(process.execPath, [entry], {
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
    TOKEN_SIGNING_KEY: setting("TOKEN_SIGNING_KEY") ?? "",
    AUTH_SECRET: "an AUTH_SECRET of the test of the entry point, long enough",
  };
}

/** Writes `environment` to a file as the Deploy workflow writes it, and returns its path. */
async function environmentFile(name: string, environment: Record<string, string>) {
  const file = join(directory, name);
  await writeFile(file, settingsFile(environment));
  return file;
}

/**
 * Starts the server with its settings in a file that ENVIRONMENT_FILE names, written from
 * `settings`, but for SITE_ORIGIN, API_ORIGIN, EMAIL_DELIVERY and EMAIL_DAILY_CAP, which stay in
 * its own environment: the file's values join those.
 */
async function startWithFile(name: string, settings: ReturnType<typeof configured>, entry = main) {
  const { SITE_ORIGIN, API_ORIGIN, EMAIL_DELIVERY, EMAIL_DAILY_CAP } = settings;
  const file = await environmentFile(name, inFile(settings));
  return start(
    {
      SITE_ORIGIN,
      API_ORIGIN,
      EMAIL_DELIVERY,
      EMAIL_DAILY_CAP,
      ENVIRONMENT_FILE: file,
    },
    entry,
  );
}

/** The package of the API, whose source a test copies into releases of its own. */
const api = join(import.meta.dirname, "../../..");

/**
 * Lays out a release in `directory/releases/<name>` as the deploy script does on the server: the
 * API's source, with `change` applied to the text of its configuration (src/server/config.ts),
 * beside its package and dependencies. Without `primary`, it has no primary module, as a release
 * from before #261.
 */
async function release(
  name: string,
  change: (text: string) => string = (text) => text,
  { primary = true } = {},
): Promise<string> {
  const root = join(directory, "releases", name);
  await mkdir(root, { recursive: true });
  await cp(join(api, "src"), join(root, "src"), { recursive: true });
  await cp(join(api, "package.json"), join(root, "package.json"));
  await symlink(join(api, "node_modules"), join(root, "node_modules"));
  const config = join(root, "src/server/config.ts");
  await writeFile(config, change(await readFile(config, "utf8")));
  if (!primary) {
    // Its entry point runs the primary from another module, which a primary does not look for.
    await rename(join(root, "src/server/primary.ts"), join(root, "src/server/supervisor.ts"));
    const main = join(root, "src/server/main.ts");
    const text = await readFile(main, "utf8");
    expect(text).toContain('"./primary.ts"');
    await writeFile(main, text.replace('"./primary.ts"', '"./supervisor.ts"'));
  }
  return root;
}

/** Points `directory/current` at `root`, as the deploy script does, in one step. */
async function point(root: string): Promise<void> {
  const link = join(directory, "current.new");
  await rm(link, { force: true });
  await symlink(root, link);
  await rename(link, join(directory, "current"));
}

/** The settings that startWithFile writes to the file. */
function inFile(settings: ReturnType<typeof configured>) {
  const {
    SITE_ORIGIN: _site,
    API_ORIGIN: _api,
    EMAIL_DELIVERY: _email,
    EMAIL_DAILY_CAP: _cap,
    ...rest
  } = settings;
  return rest;
}

/**
 * The status of `GET /v1/health` on a connection of its own, closed after the answer, as a new
 * caller would open one: an error, such as a refused connection, is its message.
 */
function health(port: number): Promise<number | string> {
  return new Promise((resolve) => {
    const call = request(
      { host: "127.0.0.1", port, path: "/v1/health", agent: false },
      (answer) => {
        answer.resume();
        answer.once("end", () => resolve(answer.statusCode ?? 0));
      },
    );
    call.once("error", (error) => resolve(error.message));
    call.end();
  });
}

/** A connection to the server's port, open. */
function connect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/**
 * Sends `GET /v1/health` on `socket`, asking to keep it alive, and resolves with the status and
 * the `Connection` of the answer once it is read whole; an error, such as a connection closed or
 * reset before the answer, is its message.
 */
function exchange(
  socket: Socket,
): Promise<{ status: number; connection: string | undefined } | string> {
  return new Promise((resolve) => {
    let text = "";
    const done = (result: { status: number; connection: string | undefined } | string) => {
      socket.off("data", read);
      socket.off("error", failed);
      socket.off("end", ended);
      resolve(result);
    };
    const read = (chunk: Buffer) => {
      text += chunk.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      if (end === -1) {
        return;
      }
      const [first = "", ...fields] = text.slice(0, end).split("\r\n");
      const header = (name: string) =>
        fields
          .find((field) => field.toLowerCase().startsWith(`${name}:`))
          ?.slice(name.length + 1)
          .trim();
      const length = Number(header("content-length") ?? "0");
      // Read as latin1, each character of the body is one of its bytes.
      if (text.length - (end + 4) < length) {
        return;
      }
      done({ status: Number(first.split(" ")[1]), connection: header("connection") });
    };
    const failed = (error: Error) => done(error.message);
    const ended = () => done("closed before the answer");
    socket.on("data", read);
    socket.once("error", failed);
    socket.once("end", ended);
    socket.write(`GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n`);
  });
}

describe("the server's entry point", () => {
  test(
    "serves the API from its processes, and stops cleanly on SIGTERM",
    async () => {
      const server = start(configured());

      const listening = () => server.lines.filter((line) => line.event === "server_listening");
      await server.until(() => listening().length === 2);
      const { port } = z.object({ port: z.number() }).parse(listening()[0]);
      // On a connection closed after the answer: one kept alive would hold the stop until it lapses.
      expect(await health(port)).toBe(200);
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
    },
    processesTimeoutMs,
  );

  test("refuses to start without its configuration, naming what is missing and nothing else", async () => {
    const { AUTH_SECRET: _secret, DATABASE_URL: _database, ...rest } = configured();
    const server = start({ ...rest, TOKEN_SIGNING_KEY: "" });

    expect(await server.exited).toBe(78);
    expect(server.lines).toEqual([
      {
        event: "configuration_invalid",
        pid: server.child.pid,
        variables: ["AUTH_SECRET", "DATABASE_URL", "TOKEN_SIGNING_KEY"],
      },
    ]);
    expect(JSON.stringify(server.lines)).not.toContain(rest.TURNSTILE_SECRET_KEY);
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

  test(
    "replaces its processes one at a time on SIGHUP, with the settings of its file, answering throughout",
    async () => {
      const server = await startWithFile("reload.env", configured());
      const listening = () => server.lines.filter((line) => line.event === "server_listening");
      await server.until(() => listening().length === 2);
      const { port } = z.object({ port: z.number() }).parse(listening()[0]);
      const before = listening().map((line) => line.pid);

      // Callers that never stop while the processes are replaced, each one request after another,
      // paced so that the limit on calls per address mostly lets them through.
      const statuses: Array<number | string> = [];
      let calling = true;
      const callers = Array.from({ length: 2 }, async () => {
        while (calling) {
          statuses.push(await health(port));
          await sleep(20);
        }
      });
      await environmentFile("reload.env", inFile({ ...configured(), PROCESSES: "3" }));
      server.child.kill("SIGHUP");
      await server.until((line) => line.event === "processes_reloaded");
      calling = false;
      await Promise.all(callers);

      const after = listening()
        .slice(2)
        .map((line) => line.pid);
      expect(after).toHaveLength(3);
      expect(after.filter((pid) => before.includes(pid))).toEqual([]);
      expect(new Set(listening().map((line) => line.port))).toEqual(new Set([port]));
      // Every call was answered by a process: no connection refused or reset, no error. The limit
      // on calls per address may answer 429, which is an answer.
      expect(statuses.filter((status) => status === 200).length).toBeGreaterThan(0);
      expect(statuses.filter((status) => status !== 200 && status !== 429)).toEqual([]);
      const exited = server.lines.filter(
        (line): line is Extract<LogLine, { event: "process_exited" }> =>
          line.event === "process_exited",
      );
      expect(exited.map((line) => line.pid).toSorted((a, b) => a - b)).toEqual(
        before.toSorted((a, b) => a - b),
      );
      expect(exited.every((line) => line.code === 0 && line.signal === null)).toBe(true);
      expect(server.lines.find((line) => line.event === "processes_reloaded")).toEqual({
        event: "processes_reloaded",
        pid: server.child.pid,
        processes: 3,
      });

      server.child.kill("SIGTERM");
      expect(await server.exited).toBe(0);
      expect(server.stderr.join("")).toBe("");
    },
    processesTimeoutMs,
  );

  test(
    "hands over to the primary of the release it reloads, which reads a renamed setting, answering throughout",
    async () => {
      // The release that serves, and the next, which renames TOKEN_SIGNING_KEY, required, as 0.6.0
      // renamed TOKEN_SIGNING_KEY_EU: the primary of the first would find it missing (issue #261).
      await point(await release("before"));
      const renamed = await release("after", (text) => {
        const changed = text
          .replace("TOKEN_SIGNING_KEY: z.string()", "RENAMED_SIGNING_KEY: z.string()")
          .replace(
            "TOKEN_SIGNING_KEY: data.TOKEN_SIGNING_KEY",
            "TOKEN_SIGNING_KEY: data.RENAMED_SIGNING_KEY",
          );
        expect(changed.match(/RENAMED_SIGNING_KEY/g)).toHaveLength(2);
        return changed;
      });
      const entry = join(directory, "current/src/server/main.ts");
      const server = await startWithFile("handover.env", configured(), entry);
      const listening = () => server.lines.filter((line) => line.event === "server_listening");
      await server.until(() => listening().length === 2);
      const { port } = z.object({ port: z.number() }).parse(listening()[0]);
      const before = new Set(listening().map((line) => line.pid));

      const statuses: Array<number | string> = [];
      let calling = true;
      const callers = Array.from({ length: 2 }, async () => {
        while (calling) {
          statuses.push(await health(port));
          await sleep(20);
        }
      });
      const { TOKEN_SIGNING_KEY, ...settings } = inFile(configured());
      await environmentFile("handover.env", {
        ...settings,
        RENAMED_SIGNING_KEY: TOKEN_SIGNING_KEY,
      });
      await point(renamed);
      server.child.kill("SIGHUP");
      await server.until(
        (line) => line.event === "processes_reloaded" || line.event === "reload_failed",
      );
      calling = false;
      await Promise.all(callers);

      expect(server.lines).toContainEqual({ event: "primary_handed_over", pid: server.child.pid });
      expect(server.lines.filter((line) => line.event === "configuration_invalid")).toEqual([]);
      expect(server.lines.filter((line) => line.event === "reload_failed")).toEqual([]);
      const after = listening()
        .slice(2)
        .map((line) => line.pid);
      expect(after).toHaveLength(2);
      expect(after.filter((pid) => before.has(pid))).toEqual([]);
      expect(statuses.filter((status) => status === 200).length).toBeGreaterThan(0);
      expect(statuses.filter((status) => status !== 200 && status !== 429)).toEqual([]);

      // The primary that took over acts on the next signals: another reload, then a stop.
      server.child.kill("SIGHUP");
      await server.until((line) => line.event === "processes_reloaded" && listening().length === 6);
      server.child.kill("SIGTERM");
      expect(await server.exited).toBe(0);
      expect(server.stderr.join("")).toBe("");
    },
    processesTimeoutMs,
  );

  test(
    "reloads by itself a release that has no primary module to hand over to",
    async () => {
      await point(await release("handing"));
      const older = await release("older", undefined, { primary: false });
      const entry = join(directory, "current/src/server/main.ts");
      const server = await startWithFile("older.env", configured(), entry);
      const listening = () => server.lines.filter((line) => line.event === "server_listening");
      await server.until(() => listening().length === 2);

      await point(older);
      server.child.kill("SIGHUP");
      expect(
        await server.until(
          (line) => line.event === "processes_reloaded" || line.event === "reload_failed",
        ),
      ).toMatchObject({ event: "processes_reloaded", pid: server.child.pid });
      expect(listening()).toHaveLength(4);
      expect(server.lines.filter((line) => line.event === "primary_handed_over")).toEqual([]);

      server.child.kill("SIGTERM");
      expect(await server.exited).toBe(0);
      expect(server.stderr.join("")).toBe("");
    },
    processesTimeoutMs,
  );

  test(
    "answers on the connections a process held when it stops, then closes them",
    async () => {
      const server = start({ ...configured(), PROCESSES: "1" });
      const listening = () => server.lines.filter((line) => line.event === "server_listening");
      await server.until(() => listening().length === 1);
      const { port, pid } = z.object({ port: z.number(), pid: z.number() }).parse(listening()[0]);

      // A connection kept alive after an answer, and one opened that has sent nothing yet: the
      // only process holds both, and a caller may send on either at any time. A reload stops a
      // process as SIGTERM does, once its replacement listens: SIGTERM stops it at once, before
      // the connection kept alive has been idle long enough to lapse.
      const kept = await connect(port);
      expect(await exchange(kept)).toMatchObject({ status: 200 });
      const opened = await connect(port);
      const closed = [kept, opened].map(
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once("close", () => resolve());
          }),
      );

      server.child.kill("SIGTERM");
      await server.until((line) => line.event === "server_stopping" && line.pid === pid);

      expect(await exchange(kept)).toEqual({ status: 200, connection: "close" });
      expect(await exchange(opened)).toEqual({ status: 200, connection: "close" });
      await Promise.all(closed);
      expect(await server.exited).toBe(0);
      expect(server.stderr.join("")).toBe("");
    },
    processesTimeoutMs,
  );

  test(
    "keeps its processes serving when a reload finds the settings wrong",
    async () => {
      const server = await startWithFile("wrong.env", configured());
      const listening = () => server.lines.filter((line) => line.event === "server_listening");
      await server.until(() => listening().length === 2);
      const { port } = z.object({ port: z.number() }).parse(listening()[0]);

      const { AUTH_SECRET: _secret, ...rest } = inFile(configured());
      await environmentFile("wrong.env", rest);
      server.child.kill("SIGHUP");
      expect(await server.until((line) => line.event === "reload_failed")).toEqual({
        event: "reload_failed",
        pid: server.child.pid,
        reason: "configuration_invalid",
      });

      expect(await health(port)).toBe(200);
      expect(listening()).toHaveLength(2);
      expect(server.lines.filter((line) => line.event === "process_exited")).toEqual([]);
      expect(server.lines).toContainEqual({
        event: "configuration_invalid",
        pid: server.child.pid,
        variables: ["AUTH_SECRET"],
      });

      server.child.kill("SIGTERM");
      expect(await server.exited).toBe(0);
    },
    processesTimeoutMs,
  );

  test(
    "stops a reload whose new process dies before it listens, the others serving",
    async () => {
      const server = await startWithFile("dying.env", configured());
      const listening = () => server.lines.filter((line) => line.event === "server_listening");
      await server.until(() => listening().length === 2);
      const { port } = z.object({ port: z.number() }).parse(listening()[0]);

      // The primary reads the file and finds it right; the new process then finds no database, and
      // exits before it listens.
      await environmentFile(
        "dying.env",
        inFile({ ...configured(), DATABASE_URL: databaseUrl("batzar_no_such_database") }),
      );
      server.child.kill("SIGHUP");
      expect(await server.until((line) => line.event === "reload_failed")).toEqual({
        event: "reload_failed",
        pid: server.child.pid,
        reason: "process_exited",
      });

      expect(await health(port)).toBe(200);
      expect(listening()).toHaveLength(2);
      expect(server.lines).toContainEqual({
        event: "server_start_failed",
        pid: expect.any(Number),
      });
      expect(server.stderr.join("")).toBe("");
      await environmentFile("dying.env", inFile(configured()));
      server.child.kill("SIGTERM");
      expect(await server.exited).toBe(0);
    },
    processesTimeoutMs,
  );

  test(
    "starts no extra process when an old one dies while a reload replaces it",
    async () => {
      const server = await startWithFile("crash.env", configured());
      const listening = () => server.lines.filter((line) => line.event === "server_listening");
      await server.until(() => listening().length === 2);
      const before = listening().map((line) => line.pid);

      server.child.kill("SIGHUP");
      await server.until((line) => line.event === "processes_reloading");
      // The second old process dies before the reload reaches it: its replacement is the reload's.
      process.kill(before[1] ?? 0, "SIGKILL");
      await server.until((line) => line.event === "processes_reloaded");
      // Past the delay after which the primary would have started a process in its place.
      await sleep(2500);

      expect(listening().slice(2)).toHaveLength(2);
      expect(server.lines.filter((line) => line.event === "process_exited")).toHaveLength(2);

      server.child.kill("SIGTERM");
      expect(await server.exited).toBe(0);
    },
    processesTimeoutMs,
  );
});
