// The `batzar` binary, run as an Agent runs it, against a stand-in for the API that answers each
// request with a canned response, in order.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdtemp, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The entry point of the CLI, which Node.js runs as TypeScript. */
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** What a run of the binary gave: its exit code, and what it printed. */
export interface Output {
  /** The exit code, or `null` when a signal ended the process. */
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Variables set on top of the environment of the tests; `undefined` removes one. */
  env?: Record<string, string | undefined>;
  /** The configuration directory; a fresh empty one unless given. */
  configDir?: string;
  /** What the binary reads on its standard input; nothing unless given. */
  stdin?: string;
  /** The working directory of the binary. */
  cwd?: string;
  /** Ends the binary once this many milliseconds pass. */
  timeoutMs?: number;
  /** A file to run in place of the CLI, such as {@link renamedBatzar} gives. */
  program?: string;
}

/** A fresh empty directory, in the directory of temporary files unless `parent` is given. */
export function temporaryDirectory(parent = tmpdir()): Promise<string> {
  return mkdtemp(join(parent, "batzar-test-"));
}

/**
 * Runs the binary with `args`: the compiled executable that `BATZAR_CLI_BIN` names, or else
 * `src/main.ts` on this Node.js. The configuration directory holds no credentials unless the test
 * gives one, so that a call carries no token whatever the machine running the tests keeps; the
 * API address of the environment is removed, as is the Session slot, so that only the test sets
 * them.
 */
export async function batzar(
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Promise<Output> {
  const program = options.program ?? process.env.BATZAR_CLI_BIN ?? main;
  const [command, prefix] = program.endsWith(".ts") ? [process.execPath, [program]] : [program, []];
  const env = { ...process.env };
  delete env.BATZAR_API_URL;
  delete env.BATZAR_SESSION;
  env.BATZAR_CONFIG_DIR = options.configDir ?? (await temporaryDirectory());
  for (const [name, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) {
      delete env[name];
    } else {
      env[name] = value;
    }
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...args], {
      cwd: options.cwd,
      env,
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    }
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({
        status,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

/**
 * The binary under another file name, for {@link RunOptions.program}. A compiled executable is
 * hard-linked, not copied: a copy holds the new file open for writing, a process that another test
 * forks meanwhile inherits that descriptor, and Linux then refuses to run the file ("Text file
 * busy", #159). A link opens no file. It needs the file system of the binary, so it sits beside
 * it. The TypeScript entry point is symbolically linked instead, so that Node.js still resolves
 * its imports from where it is.
 */
export async function renamedBatzar(): Promise<string> {
  const binary = process.env.BATZAR_CLI_BIN;
  if (binary === undefined) {
    const renamed = join(await temporaryDirectory(), "batzar-renamed.ts");
    await symlink(main, renamed);
    return renamed;
  }
  const renamed = join(await temporaryDirectory(dirname(binary)), "batzar-renamed.exe");
  await link(binary, renamed);
  return renamed;
}

/** The base URL of an address where nothing listens. */
export async function unreachableUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = baseUrl(server.address());
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return url;
}

/** A canned response: the status line's code and reason, such as `200 OK`, and a JSON body. */
export type Canned = readonly [status: string, body: string];

/** A request as the stand-in API received it. */
export interface Received {
  line: string;
  authorization: string | undefined;
  session: string | undefined;
  idempotencyKey: string | undefined;
  contentType: string | undefined;
  body: string;
}

/** What the stand-in API saw of a wait: its path and query, and the headers that name the Agent and its Session. */
export interface WaitRequest {
  path: string;
  authorization: string | undefined;
  session: string | undefined;
}

/**
 * Serves one request per canned response, in order, and returns the base URL and a promise of the
 * requests received, which settles once the last response is sent. It then stops listening, so
 * that a request past the last response finds nothing at the address.
 */
export function apiServing(responses: ReadonlyArray<Canned>): Promise<{
  url: string;
  requests: Promise<Array<Received>>;
}> {
  return standIn(responses, 0, undefined).then(({ url, done }) => ({
    url,
    requests: done.then(({ received }) => received),
  }));
}

/** Serves one request, answers it with `status` and the JSON `body`, and returns the base URL and a promise of the request line. */
export async function apiAnswering(
  status: string,
  body: string,
): Promise<{ url: string; requestLine: Promise<string> }> {
  const { url, requests } = await apiServing([[status, body]]);
  return { url, requestLine: handled(requests.then(([first]) => first?.line ?? "")) };
}

/**
 * A stand-in API that answers `responses`, then accepts `closedEarly` waits that it closes at
 * once, then one wait on which it sends `sent`, if anything, and which it holds open until the CLI
 * closes it, or its process ends. The promise it returns settles then.
 */
export function apiThenWait(
  responses: ReadonlyArray<Canned>,
  closedEarly: number,
  sent: string | undefined,
): Promise<{ url: string; wait: Promise<WaitRequest> }> {
  return standIn(responses, closedEarly, sent ?? null).then(({ url, done }) => ({
    url,
    wait: handled(
      done.then(({ wait }) => {
        if (wait === undefined) {
          throw new Error("The stand-in API received no wait.");
        }
        return wait;
      }),
    ),
  }));
}

/** Marks `promise` as handled, so that a test that never awaits it does not fail on its rejection. */
function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

function baseUrl(address: ReturnType<ReturnType<typeof createServer>["address"]>): string {
  if (address === null || typeof address === "string") {
    throw new Error("Not a TCP address.");
  }
  return `http://127.0.0.1:${address.port}`;
}

/**
 * The stand-in API: one connection per request, as `connection: close` asks. The connections are
 * served in the order they arrive: the first ones by `responses`, then `closedEarly` WebSocket
 * waits, then, when `finalWait` is not `undefined`, one wait on which it sends `finalWait` unless
 * it is `null`.
 */
async function standIn(
  responses: ReadonlyArray<Canned>,
  closedEarly: number,
  finalWait: string | null | undefined,
): Promise<{ url: string; done: Promise<{ received: Array<Received>; wait?: WaitRequest }> }> {
  const total = responses.length + (finalWait === undefined ? 0 : closedEarly + 1);
  const received: Array<Received> = [];
  let wait: WaitRequest | undefined;
  let next = 0;
  let served = 0;
  let settle!: (value: { received: Array<Received>; wait?: WaitRequest }) => void;
  let fail!: (error: unknown) => void;
  const done = new Promise<{ received: Array<Received>; wait?: WaitRequest }>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  void handled(done);

  const onServed = () => {
    served += 1;
    if (served === total) {
      server.close();
      settle({ received, wait });
    }
  };
  const server = createServer((socket) => {
    // A connection the CLI resets, as its process ends, is not a failure of the stand-in.
    socket.on("error", () => {});
    const index = next++;
    readRequest(socket)
      .then(async ({ head, rest }) => {
        const response = responses[index];
        if (response !== undefined) {
          const [status, body] = response;
          received[index] = await answer(socket, head, rest, status, body);
        } else if (index < responses.length + closedEarly) {
          await webSocket(socket, head, rest, undefined, true);
        } else if (index === total - 1 && finalWait !== undefined) {
          wait = await webSocket(socket, head, rest, finalWait ?? undefined, false);
        } else {
          socket.destroy();
          throw new Error(`The stand-in API received request ${index + 1} of ${total}.`);
        }
        onServed();
      })
      .catch((error: unknown) => {
        socket.destroy();
        server.close();
        fail(error);
      });
  });
  // A test that never waits for the requests must not keep the process alive.
  server.unref();
  if (total === 0) {
    server.close();
  }
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = baseUrl(server.address());
  if (total === 0) {
    settle({ received });
  }
  return { url, done };
}

/** The head of an HTTP request: its request line, and its headers, by lower-case name. */
interface Head {
  line: string;
  headers: Map<string, string>;
}

/** Reads the head of one HTTP request from `socket`, and returns it with the bytes read past it. */
function readRequest(socket: Socket): Promise<{ head: Head; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end === -1) {
        return;
      }
      socket.off("data", onData);
      socket.off("close", onEnd);
      socket.pause();
      const [line = "", ...lines] = buffered.subarray(0, end).toString("utf8").split("\r\n");
      const headers = new Map<string, string>();
      for (const header of lines) {
        const colon = header.indexOf(":");
        if (colon === -1) {
          reject(new Error(`A header without a colon: ${header}`));
          return;
        }
        headers.set(header.slice(0, colon).toLowerCase(), header.slice(colon + 1).trim());
      }
      resolve({ head: { line: line.trimEnd(), headers }, rest: buffered.subarray(end + 4) });
    };
    const onEnd = () => reject(new Error("The connection closed before a whole request head."));
    socket.on("data", onData);
    socket.on("close", onEnd);
  });
}

/** Reads the body of the request `head` announces, answers it with `status` and the JSON `body`, and closes the connection. */
function answer(
  socket: Socket,
  head: Head,
  rest: Buffer,
  status: string,
  body: string,
): Promise<Received> {
  const length = Number(head.headers.get("content-length") ?? "0");
  return new Promise((resolve, reject) => {
    let buffered = rest;
    const finish = () => {
      if (buffered.length < length) {
        return;
      }
      socket.off("data", onData);
      socket.off("close", onEnd);
      const response = `HTTP/1.1 ${status}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`;
      socket.end(response, () =>
        resolve({
          line: head.line,
          authorization: head.headers.get("authorization"),
          session: head.headers.get("batzar-session"),
          idempotencyKey: head.headers.get("idempotency-key"),
          contentType: head.headers.get("content-type"),
          body: buffered.subarray(0, length).toString("utf8"),
        }),
      );
    };
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      finish();
    };
    const onEnd = () => reject(new Error("The connection closed before the whole request body."));
    socket.on("data", onData);
    socket.on("close", onEnd);
    socket.resume();
    finish();
  });
}

/** The GUID that RFC 6455 joins to the key of a WebSocket handshake. */
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

/** A frame from the server, unmasked and whole. */
function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 0x1_00_00) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Accepts the WebSocket handshake of `head`, records what it saw of it, then sends `sent` if
 * given, or closes at once when `closeAtOnce`. It answers a ping, replies to the CLI's close, and
 * settles once the connection ends.
 */
function webSocket(
  socket: Socket,
  head: Head,
  rest: Buffer,
  sent: string | undefined,
  closeAtOnce: boolean,
): Promise<WaitRequest> {
  const key = head.headers.get("sec-websocket-key");
  const [method, path = ""] = head.line.split(" ");
  if (
    method !== "GET" ||
    key === undefined ||
    head.headers.get("upgrade")?.toLowerCase() !== "websocket"
  ) {
    socket.destroy();
    return Promise.reject(new Error(`Not a WebSocket handshake: ${head.line}`));
  }
  const seen: WaitRequest = {
    path,
    authorization: head.headers.get("authorization"),
    session: head.headers.get("batzar-session"),
  };
  const accept = createHash("sha1")
    .update(key + WEBSOCKET_GUID)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-accept: ${accept}\r\n\r\n`,
  );
  let closeSent = false;
  const close = () => {
    if (closeSent) {
      return;
    }
    closeSent = true;
    socket.write(frame(OPCODE_CLOSE, Buffer.alloc(0)));
  };
  if (sent !== undefined) {
    socket.write(frame(OPCODE_TEXT, Buffer.from(sent, "utf8")));
  }
  if (closeAtOnce) {
    close();
  }

  return new Promise((resolve) => {
    let buffered = rest;
    const read = () => {
      for (;;) {
        if (buffered.length < 2) {
          return;
        }
        const opcode = buffered.readUInt8(0) & 0x0f;
        const masked = (buffered.readUInt8(1) & 0x80) !== 0;
        let length = buffered.readUInt8(1) & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffered.length < 4) {
            return;
          }
          length = buffered.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffered.length < 10) {
            return;
          }
          length = Number(buffered.readBigUInt64BE(2));
          offset = 10;
        }
        const mask = masked ? buffered.subarray(offset, offset + 4) : undefined;
        if (masked) {
          offset += 4;
        }
        if (buffered.length < offset + length) {
          return;
        }
        const payload = Buffer.from(buffered.subarray(offset, offset + length));
        if (mask !== undefined) {
          for (let i = 0; i < payload.length; i++) {
            payload.writeUInt8(payload.readUInt8(i) ^ mask.readUInt8(i % 4), i);
          }
        }
        buffered = buffered.subarray(offset + length);
        if (opcode === OPCODE_CLOSE) {
          close();
          socket.end();
          return;
        }
        if (opcode === OPCODE_PING) {
          socket.write(frame(OPCODE_PONG, payload));
        }
      }
    };
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      read();
    });
    // Held open until the CLI closes it, or its process ends.
    socket.on("close", () => resolve(seen));
    socket.resume();
    read();
  });
}
