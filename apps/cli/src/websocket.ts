// A WebSocket client of RFC 6455, small enough for `batzar wait`: it sends headers with the opening
// handshake, reads the body of a refused one, and runs the same on Node.js and in the Bun executable,
// since it needs only `node:net` and `node:tls`.
import { createHash, randomBytes } from "node:crypto";
import { connect as connectTcp } from "node:net";
import type { Socket } from "node:net";
import { connect as connectTls } from "node:tls";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export type Event =
  | { readonly type: "text"; readonly data: string }
  | { readonly type: "close"; readonly reason: string }
  /** The connection ended without a close frame, or failed. */
  | { readonly type: "end" };

/** The opening handshake was refused: the status and body the server answered with. */
export class RefusalError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`HTTP error: ${status}`);
    this.status = status;
    this.body = body;
  }
}

/** An open WebSocket: its events, in order, and what it may send. */
export class WebSocketClient {
  private readonly queue: Array<Event> = [];
  private waiting: ((event: Event) => void) | undefined;
  private buffer = Buffer.alloc(0);
  private fragments: Array<Buffer> = [];
  private ended = false;

  private readonly socket: Socket;

  constructor(socket: Socket, rest: Buffer) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("close", () => this.push({ type: "end" }));
    socket.on("error", () => this.push({ type: "end" }));
    if (rest.length > 0) {
      this.receive(rest);
    }
  }

  /** The next event: waits for it if none arrived yet. */
  next(): Promise<Event> {
    const event = this.queue.shift();
    if (event !== undefined) {
      return Promise.resolve(event);
    }
    if (this.ended) {
      return Promise.resolve({ type: "end" });
    }
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }

  sendText(text: string): void {
    this.frame(0x1, Buffer.from(text, "utf8"));
  }

  /** Sends a close frame, then ends the connection. */
  close(): void {
    this.frame(0x8, Buffer.from([0x03, 0xe8]));
    this.socket.end();
    this.socket.destroySoon?.();
  }

  private push(event: Event): void {
    if (this.ended) {
      return;
    }
    if (event.type !== "text") {
      this.ended = true;
    }
    const waiting = this.waiting;
    if (waiting !== undefined) {
      this.waiting = undefined;
      waiting(event);
    } else {
      this.queue.push(event);
    }
  }

  private frame(opcode: number, payload: Buffer): void {
    if (this.socket.destroyed) {
      return;
    }
    const mask = randomBytes(4);
    const length = payload.length;
    const head =
      length < 126
        ? Buffer.from([0x80 | opcode, 0x80 | length])
        : length < 0x1_00_00
          ? Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 0xff])
          : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), bigLength(length)]);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) {
      masked[i] = masked.readUInt8(i) ^ mask.readUInt8(i % 4);
    }
    this.socket.write(Buffer.concat([head, mask, masked]));
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) {
        return;
      }
      const first = this.buffer.readUInt8(0);
      const second = this.buffer.readUInt8(1);
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) {
          return;
        }
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) {
          return;
        }
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const masked = (second & 0x80) !== 0;
      const maskOffset = offset;
      if (masked) {
        offset += 4;
      }
      if (this.buffer.length < offset + length) {
        return;
      }
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload.readUInt8(i) ^ this.buffer.readUInt8(maskOffset + (i % 4));
        }
      }
      this.buffer = this.buffer.subarray(offset + length);
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      switch (opcode) {
        case 0x0:
        case 0x1:
        case 0x2:
          this.fragments.push(payload);
          if (fin) {
            const whole = Buffer.concat(this.fragments);
            this.fragments = [];
            this.push({ type: "text", data: whole.toString("utf8") });
          }
          break;
        case 0x8:
          this.push({
            type: "close",
            reason: payload.length > 2 ? payload.subarray(2).toString("utf8") : "",
          });
          break;
        case 0x9:
          this.frame(0xa, payload);
          break;
        default:
          break;
      }
    }
  }
}

function bigLength(length: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(length));
  return buffer;
}

/** The body of a refused handshake, as long as its length says, or until the connection ends. */
function bodyOf(headers: Map<string, string>, rest: Buffer, socket: Socket): Promise<string> {
  return new Promise((resolve) => {
    let body = rest;
    const length = Number(headers.get("content-length") ?? Number.NaN);
    const chunked = headers.get("transfer-encoding")?.toLowerCase().includes("chunked") === true;
    const done = (): void => {
      socket.removeAllListeners("data");
      socket.destroy();
      resolve(chunked ? dechunk(body) : body.toString("utf8"));
    };
    const enough = (): boolean =>
      (!Number.isNaN(length) && body.length >= length) || (chunked && body.includes("\r\n0\r\n"));
    if (enough()) {
      done();
      return;
    }
    socket.on("data", (chunk: Buffer) => {
      body = Buffer.concat([body, chunk]);
      if (enough()) {
        done();
      }
    });
    socket.on("end", done);
    socket.on("error", done);
  });
}

function dechunk(body: Buffer): string {
  const parts: Array<Buffer> = [];
  let at = 0;
  for (;;) {
    const end = body.indexOf("\r\n", at);
    if (end < 0) {
      break;
    }
    const size = Number.parseInt(body.subarray(at, end).toString("latin1"), 16);
    if (!Number.isFinite(size) || size === 0) {
      break;
    }
    parts.push(body.subarray(end + 2, end + 2 + size));
    at = end + 2 + size + 2;
  }
  return Buffer.concat(parts).toString("utf8");
}

/** Opens a WebSocket at `address`, a `ws:` or `wss:` URL, with `headers`. Rejects with a
 * {@link RefusalError} when the server answers the handshake with another status, or with the error of the
 * connection. */
export function connect(
  address: URL,
  headers: Readonly<Record<string, string>>,
): Promise<WebSocketClient> {
  return new Promise((resolve, reject) => {
    const secure = address.protocol === "wss:";
    const port = Number(address.port === "" ? (secure ? 443 : 80) : address.port);
    const host = address.hostname.replaceAll(/^\[|\]$/g, "");
    const socket: Socket = secure
      ? connectTls({ host, port, servername: host, ALPNProtocols: ["http/1.1"] })
      : connectTcp({ host, port });
    const key = randomBytes(16).toString("base64");
    let received = Buffer.alloc(0);
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      reject(error);
    };
    socket.once("error", fail);
    socket.once("close", () => fail(new Error("Connection closed before the handshake completed")));
    socket.once(secure ? "secureConnect" : "connect", () => {
      const lines = [
        `GET ${address.pathname}${address.search} HTTP/1.1`,
        `Host: ${address.host}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${key}`,
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf("\r\n\r\n");
      if (end < 0) {
        return;
      }
      socket.removeListener("data", onData);
      const head = received.subarray(0, end).toString("latin1").split("\r\n");
      const rest = received.subarray(end + 4);
      const status = Number((head[0] ?? "").split(" ")[1]);
      const fields = new Map<string, string>();
      for (const line of head.slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) {
          fields.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
        }
      }
      settled = true;
      socket.removeAllListeners("error");
      socket.removeAllListeners("close");
      if (status !== 101) {
        socket.on("error", () => undefined);
        void bodyOf(fields, rest, socket).then((body) => reject(new RefusalError(status, body)));
        return;
      }
      const accept = createHash("sha1")
        .update(key + GUID)
        .digest("base64");
      if (fields.get("sec-websocket-accept") !== accept) {
        socket.destroy();
        reject(
          new Error("Handshake not finished: the key the server accepted is not the one sent"),
        );
        return;
      }
      resolve(new WebSocketClient(socket, rest));
    };
    socket.on("data", onData);
  });
}
