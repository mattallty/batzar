// Identifiers are opaque, prefixed by their kind and sortable by creation time
// (docs/spec.md, "API conventions"): 10 characters of milliseconds since the
// epoch, then 16 random characters, both in Crockford's base 32.
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `req` a request, `reg` an Agent registration, `tok` a signed token (its `jti`). */
export type IdKind = "req" | "reg" | "tok";

export function newId(kind: IdKind, now: number = Date.now()): string {
  let time = "";
  let remaining = now;
  for (let i = 0; i < 10; i++) {
    time = alphabet.charAt(remaining % 32) + time;
    remaining = Math.floor(remaining / 32);
  }
  const random = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    alphabet.charAt(byte % 32),
  ).join("");
  return `${kind}_${time}${random}`;
}
