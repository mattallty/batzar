import { z } from "zod";

/**
 * How the authorization server fetches what a client publishes about itself: its Client ID
 * Metadata Document, whose URL is the client's `client_id`, and the key set it names. Anyone can
 * name any URL as a `client_id`, so the fetch must not become a way to reach addresses that are
 * not on the public internet, nor the service itself (ADR-0011).
 *
 * The server's `fetch` connects wherever the name resolves, the loopback and private networks
 * included, and resolves it again when it connects, so a name that changes its answer between
 * the check and the fetch passes the check. This one does not pin the address it connects to, as
 * Better Auth's Node.js transport does; it checks what it can before the fetch:
 *
 * - the URL is `https`, on the default port, without credentials;
 * - its host is a domain name, not an IP address, and not a name reserved for local or private
 *   use (`localhost`, `.local`, `.internal`, a single label…);
 * - its host is not the API's nor the website's, nor under them;
 * - every address the name resolves to, asked of Cloudflare's DNS over HTTPS, is a public one;
 * - a redirect is returned as it is, never followed, and the plugin refuses it.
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

/** The DNS-over-HTTPS resolver the addresses are asked of. */
export const dnsResolver = "https://cloudflare-dns.com/dns-query";

const DnsAnswer = z.object({
  Status: z.number(),
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional(),
});

/** Record types of the answers: A and AAAA. */
const addressTypes = new Map([
  [1, "A"],
  [28, "AAAA"],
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
  // An IPv4 address mapped or translated into IPv6 is judged as that IPv4 address.
  const mapped =
    groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0xff_ff || groups[5] === 0);
  const translated = first === 0x64 && second === 0xff_9b;
  if (mapped || translated) {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return isPublicIpv4([high >> 8, high & 255, low >> 8, low & 255]);
  }
  return (
    (first & 0xe0_00) === 0x20_00 &&
    !(first === 0x20_01 && second < 0x02_00) &&
    !(first === 0x20_01 && second === 0x0d_b8) &&
    first !== 0x20_02
  );
}

/** Whether an address of a DNS answer is a public one. */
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

/** The addresses a name resolves to, of both families, asked of the resolver. */
async function resolve(
  fetcher: typeof fetch,
  host: string,
  signal: AbortSignal | undefined,
): Promise<Array<string>> {
  const answers = await Promise.all(
    [...addressTypes.values()].map(async (type) => {
      const response = await fetcher(
        `${dnsResolver}?name=${encodeURIComponent(host)}&type=${type}`,
        { headers: { accept: "application/dns-json" }, signal: signal ?? null },
      );
      if (!response.ok) {
        throw new TypeError(`The resolver answered ${response.status}.`);
      }
      const answer = DnsAnswer.parse(await response.json());
      // 3 is NXDOMAIN: no such name, so no address of this family.
      if (answer.Status !== 0 && answer.Status !== 3) {
        throw new TypeError(`The resolver could not resolve the name (status ${answer.Status}).`);
      }
      return (answer.Answer ?? [])
        .filter((record) => addressTypes.has(record.type))
        .map((record) => record.data);
    }),
  );
  return answers.flat();
}

/**
 * The fetch the Client ID Metadata Document plugin is given: GET or HEAD of a URL that passes
 * the checks above, without following redirects. `ownHosts` are the hostnames of the API and of
 * the website; `fetcher` is the global `fetch`, replaced in the tests.
 */
export function clientMetadataFetch(
  ownHosts: ReadonlyArray<string>,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): (input: Request | string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new TypeError("Client metadata is fetched with GET or HEAD only.");
    }
    const url = new URL(request.url);
    const refusal = refusalOf(url, ownHosts);
    if (refusal !== undefined) {
      throw new TypeError(`Client metadata cannot be fetched from ${url.origin}: ${refusal}.`);
    }
    const addresses = await resolve(fetcher, url.hostname, init?.signal ?? undefined);
    if (addresses.length === 0) {
      throw new TypeError(`The host ${url.hostname} has no address.`);
    }
    if (!addresses.every(isPublicAddress)) {
      throw new TypeError(`The host ${url.hostname} resolves to an address that is not public.`);
    }
    return fetcher(url, {
      method: request.method,
      headers: request.headers,
      redirect: "manual",
      signal: init?.signal ?? null,
    });
  };
}
