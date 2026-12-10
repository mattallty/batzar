import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { nextTick } from "node:process";
import { Readable } from "node:stream";

/**
 * How the authorization server fetches what a client publishes about itself: its Client ID
 * Metadata Document, whose URL is the client's `client_id`, and the key set it names. Anyone can
 * name any URL as a `client_id`, so the fetch must not become a way to reach addresses that are
 * not on the public internet, nor the service itself (ADR-0011). On the server, the API, its
 * database and the other services of the host listen on the loopback and the private network,
 * which a plain `fetch` reaches.
 *
 * - the URL is `https`, on the default port, without credentials;
 * - its host is a domain name, not an IP address, and not a name reserved for local or private
 *   use (`localhost`, `.local`, `.internal`, a single label…);
 * - its host is not the API's nor the website's, nor under them;
 * - the name is resolved once, here, and every address it resolves to is a public one: none is
 *   loopback, private, link-local, shared (CGNAT), multicast, unspecified or otherwise reserved,
 *   in IPv4, IPv6 or IPv4 mapped into IPv6;
 * - the connection goes to those addresses only: the request never resolves the name again, so
 *   a second DNS answer cannot send it elsewhere, while TLS still checks the certificate against
 *   the name;
 * - a redirect is returned as it is, never followed, and the plugin refuses it;
 * - the request ends after `fetchTimeoutMs`, and the body stops at `maxBodyBytes`, whatever the
 *   caller's own limits.
 */

/** Names reserved for local, private or documentation use (RFC 6761, RFC 6762, RFC 8375). */
const reservedSuffixes = new Set([
  "localhost",
  "local",
  "internal",
  "intranet",
  "private",
  "lan",
  "home",
  "corp",
  "test",
  "invalid",
  "example",
  "arpa",
  "onion",
]);

function ipv4(address: string): Array<number> | undefined {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return undefined;
  }
  const bytes = parts.map(Number);
  return bytes.every((byte) => byte <= 255) ? bytes : undefined;
}

/** Whether an IPv4 address is a public one: none of the special-purpose blocks of RFC 6890. */
function isPublicIpv4([a = 0, b = 0, c = 0]: Array<number>): boolean {
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

/** The 16-bit groups of one side of an IPv6 address's `::`, if they are well formed. */
function ipv6Groups(half: string | undefined): Array<number> | undefined {
  if (half === undefined || half === "") {
    return [];
  }
  const groups = half.split(":");
  return groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))
    ? groups.map((group) => Number.parseInt(group, 16))
    : undefined;
}

/** The eight 16-bit groups of an IPv6 address, if it is one. */
function ipv6(address: string): Array<number> | undefined {
  if (!/^[0-9a-f:.]+$/i.test(address) || !address.includes(":")) {
    return undefined;
  }
  let text = address;
  const tail: Array<number> = [];
  const lastColon = text.lastIndexOf(":");
  const embedded = ipv4(text.slice(lastColon + 1));
  if (embedded !== undefined) {
    const [a = 0, b = 0, c = 0, d = 0] = embedded;
    tail.push((a << 8) | b, (c << 8) | d);
    // Keep a `::` that ends right before the IPv4 part; drop a single separating `:`.
    text = text.slice(0, lastColon + 1);
    if (!text.endsWith("::")) {
      text = text.slice(0, -1);
    }
  }
  const halves = text.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const head = ipv6Groups(halves[0]);
  const rest = ipv6Groups(halves[1]);
  if (head === undefined || rest === undefined) {
    return undefined;
  }
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 ? known !== 8 : known > 7) {
    return undefined;
  }
  return [...head, ...Array<number>(8 - known).fill(0), ...rest, ...tail];
}

/** Whether an IPv6 address is a public one: global unicast, outside the special-purpose blocks. */
function isPublicIpv6(groups: Array<number>): boolean {
  const [first = 0, second = 0] = groups;
  // An IPv4 address mapped into IPv6 (::ffff:0:0/96), or translated by the well-known NAT64
  // prefix (64:ff9b::/96), is judged as that IPv4 address. Every other address under ::/8, the
  // IPv4-compatible ones included, and the local-use NAT64 prefix 64:ff9b:1::/48 are refused
  // below, as outside 2000::/3.
  const middle = groups.slice(2, 5).every((group) => group === 0);
  const mapped = first === 0 && second === 0 && middle && groups[5] === 0xff_ff;
  const translated = first === 0x64 && second === 0xff_9b && middle && groups[5] === 0;
  if (mapped || translated) {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return isPublicIpv4([high >> 8, high & 255, low >> 8, low & 255]);
  }
  return (
    (first & 0xe0_00) === 0x20_00 &&
    !(first === 0x20_01 && second < 0x02_00) &&
    !(first === 0x20_01 && second === 0x0d_b8) &&
    first !== 0x20_02 &&
    !(first === 0x3f_ff && second < 0x10_00)
  );
}

/** Whether an address the name resolves to is a public one. */
export function isPublicAddress(address: string): boolean {
  const v4 = ipv4(address);
  if (v4 !== undefined) {
    return isPublicIpv4(v4);
  }
  const v6 = ipv6(address);
  return v6 !== undefined && isPublicIpv6(v6);
}

/** Why a URL may not be fetched, or `undefined` when its form allows it. */
export function refusalOf(url: URL, ownHosts: ReadonlyArray<string>): string | undefined {
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return "the URL must be https, on the default port, without credentials";
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || ipv4(host) !== undefined) {
    return "the host must be a domain name, not an IP address";
  }
  const labels = host.split(".");
  if (labels.length < 2 || reservedSuffixes.has(labels.at(-1) ?? "")) {
    return "the host must be a public domain name";
  }
  if (ownHosts.some((own) => host === own || host.endsWith(`.${own}`))) {
    return "the host is this service's own";
  }
  return undefined;
}

/** An address a name resolves to, as `dns.lookup` gives it. */
export interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

/** What the fetch asks of the host it connects to: the method, the headers, when to give up. */
export interface MetadataRequest {
  readonly method: "GET" | "HEAD";
  readonly headers: Headers;
  readonly signal: AbortSignal;
}

/**
 * The network the metadata is fetched over: how a name resolves, and how a request reaches a
 * URL's host at addresses already checked, without resolving its name again. The server uses
 * `serverNetwork`; the tests stand in for it with `standInForTheNetwork`.
 */
export interface MetadataNetwork {
  resolve(host: string, signal: AbortSignal): Promise<ReadonlyArray<ResolvedAddress>>;
  connect(
    url: URL,
    addresses: ReadonlyArray<ResolvedAddress>,
    request: MetadataRequest,
  ): Promise<Response>;
}

/** How long a fetch may take, the resolution included: the plugin itself gives up after 5 s. */
export const fetchTimeoutMs = 10_000;

/** The most bytes of a body read: a metadata document is at most 5 KiB, a key set a few. */
export const maxBodyBytes = 64 * 1024;

/** Statuses whose answer has no body. */
const bodiless = new Set([204, 205, 304]);

/** Rejects as soon as `signal` aborts, else settles as `promise` does. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** A body that errors once it passes `limit` bytes. */
function capped(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let read = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        read += chunk.byteLength;
        if (read > limit) {
          controller.error(new TypeError(`The answer is larger than ${limit} bytes.`));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/**
 * The answer of a host as a `Response`, its body capped at `maxBodyBytes`. A status outside
 * 200–599, which Node's parser accepts and `Response` does not, is refused as an error.
 */
export function answerOf(incoming: IncomingMessage, method: "GET" | "HEAD"): Response {
  const status = incoming.statusCode ?? 0;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new TypeError(`The host answered with the status ${status}.`);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) {
        headers.append(name, item);
      }
    }
  }
  if (method === "HEAD" || bodiless.has(status)) {
    incoming.resume();
    return new Response(null, { status, headers });
  }
  const body = capped(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, maxBodyBytes);
  return new Response(body, { status, headers });
}

/**
 * Sends `request` over HTTPS to the host of `url`, connecting to `addresses` only. Node asks the
 * request's `lookup` for the addresses of the name, which answers with those already checked and
 * never with a new DNS answer. The name stays the `Host`, the TLS server name and the identity
 * the certificate is checked against.
 */
export function pinnedConnect(
  url: URL,
  addresses: ReadonlyArray<ResolvedAddress>,
  request: MetadataRequest,
): Promise<Response> {
  const [first] = addresses;
  if (first === undefined) {
    return Promise.reject(new TypeError(`The host ${url.hostname} has no address.`));
  }
  const pinned: LookupFunction = (_hostname, options, callback) => {
    if (options.all) {
      nextTick(
        callback,
        null,
        addresses.map(({ address, family }) => ({ address, family })),
      );
    } else {
      nextTick(callback, null, first.address, first.family);
    }
  };
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(
      url,
      {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        agent: false,
        servername: url.hostname,
        lookup: pinned,
        signal: request.signal,
      },
      (incoming) => {
        try {
          resolve(answerOf(incoming, request.method));
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      },
    );
    outgoing.once("error", reject);
    outgoing.once("upgrade", (incoming, socket) => {
      incoming.destroy();
      socket.destroy();
      reject(new TypeError("The host answered with a protocol upgrade."));
    });
    outgoing.end();
  });
}

/**
 * How many lookups may be outstanding at once. A lookup holds a thread of libuv's pool until the
 * system's resolver answers, even after the fetch gave up on it; past this many, a fetch is
 * refused rather than letting slow names take the whole pool.
 */
export const maxOutstandingLookups = 16;

let outstandingLookups = 0;

/** The addresses of `host`, of every family, from the system's resolver. */
function lookupAll(host: string, signal: AbortSignal): Promise<ReadonlyArray<ResolvedAddress>> {
  if (outstandingLookups >= maxOutstandingLookups) {
    return Promise.reject(new TypeError("Too many client metadata lookups are outstanding."));
  }
  outstandingLookups += 1;
  const lookedUp = lookup(host, { all: true, verbatim: true }).finally(() => {
    outstandingLookups -= 1;
  });
  return untilAborted(lookedUp, signal);
}

/** The network of the server: the system's resolver, and connections pinned to its answer. */
export const serverNetwork: MetadataNetwork = {
  resolve: lookupAll,
  connect: pinnedConnect,
};

let network: MetadataNetwork = serverNetwork;

/**
 * Fetches the metadata over `replacement` instead of the server's network, until the function
 * it returns puts the server's back. The tests' harness uses it, to stand in for DNS and hosts.
 */
export function standInForTheNetwork(replacement: MetadataNetwork): () => void {
  network = replacement;
  return () => {
    network = serverNetwork;
  };
}

/**
 * The fetch the Client ID Metadata Document plugin is given, for metadata documents and the key
 * sets they name: GET or HEAD of a URL that passes the checks above, connected to the addresses
 * checked, without following redirects. `ownHosts` are the hostnames of the API and of the
 * website.
 */
export function clientMetadataFetch(
  ownHosts: ReadonlyArray<string>,
): (input: Request | string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const request = new Request(input, init);
    const method = request.method;
    if (method !== "GET" && method !== "HEAD") {
      throw new TypeError("Client metadata is fetched with GET or HEAD only.");
    }
    const url = new URL(request.url);
    const refusal = refusalOf(url, ownHosts);
    if (refusal !== undefined) {
      throw new TypeError(`Client metadata cannot be fetched from ${url.origin}: ${refusal}.`);
    }
    const given = init?.signal ?? undefined;
    const timeout = AbortSignal.timeout(fetchTimeoutMs);
    const signal = given === undefined ? timeout : AbortSignal.any([given, timeout]);
    // The network as the fetch starts: a stand-in put back meanwhile changes neither step.
    const current = network;
    const addresses = await current.resolve(url.hostname, signal);
    if (addresses.length === 0) {
      throw new TypeError(`The host ${url.hostname} has no address.`);
    }
    if (!addresses.every(({ address }) => isPublicAddress(address))) {
      throw new TypeError(`The host ${url.hostname} resolves to an address that is not public.`);
    }
    return current.connect(url, addresses, { method, headers: request.headers, signal });
  };
}
