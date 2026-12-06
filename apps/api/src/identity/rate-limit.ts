/**
 * The key under which a registration is counted by the rate limiter. The key goes to
 * Cloudflare's rate limiter only and is stored nowhere (apps/api/README.md, "Identity").
 *
 * - An IPv4 address counts on its own.
 * - An IPv6 address counts with its /64 network, the block a single host or home usually holds:
 *   counted one address at a time, one host could register without limit.
 * - A request without an address, which Cloudflare's edge always sets, shares one bucket with
 *   every other such request rather than escaping the limit.
 */
export function rateLimitKey(address: string | undefined): string {
  if (address === undefined || address === "") {
    return "unknown";
  }
  if (!address.includes(":")) {
    return `v4:${address}`;
  }
  const prefix = ipv6Prefix64(address);
  return prefix === undefined ? `other:${address}` : `v6:${prefix}::/64`;
}

/** The first four groups of an IPv6 address, written in full, or undefined when malformed. */
function ipv6Prefix64(address: string): string | undefined {
  // An embedded IPv4 tail (::ffff:192.0.2.1) is in the last 32 bits, outside the prefix.
  const bare = address.replace(/%.*$/, "").replace(/:\d+\.\d+\.\d+\.\d+$/, ":0:0");
  const [before = "", after, ...rest] = bare.split("::");
  if (rest.length > 0) {
    return undefined;
  }
  const head = before === "" ? [] : before.split(":");
  const tail = after === undefined || after === "" ? [] : after.split(":");
  const missing = 8 - head.length - tail.length;
  if (after === undefined ? missing !== 0 : missing < 1) {
    return undefined;
  }
  const groups = [...head, ...Array<string>(after === undefined ? 0 : missing).fill("0"), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) {
    return undefined;
  }
  return groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":");
}
