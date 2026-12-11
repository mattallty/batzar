// Identifiers are opaque, prefixed by their kind and sortable by creation time
// (docs/spec.md, "API conventions"): 10 characters of milliseconds since the
// epoch, then 16 random characters, both in Crockford's base 32.
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * `req` a request, `reg` an Agent registration, `tok` a signed token (its `jti`); for Owner
 * sign-in, `own` an Owner, `ses` a website session, `acc` a sign-in method, `ver` a pending
 * code or challenge, `pk` a passkey, `ws` a Workspace, `mem` a membership, `inv` an invitation;
 * for the Claim, `cla` a claim ceremony and `agt` an Agent; `prj` a Project; `ssn` a Session, one
 * execution of an Agent (`ses` is the website's sign-in session of an Owner, not a Session); `thr`
 * a Thread and `msg` a Message; `brf` an entry of a Project's Brief; `oau` a record of the OAuth
 * authorisation of MCP clients; `wle` an entry of the Waitlist.
 */
export type IdKind =
  | "req"
  | "reg"
  | "tok"
  | "own"
  | "ses"
  | "acc"
  | "ver"
  | "pk"
  | "ws"
  | "mem"
  | "inv"
  | "cla"
  | "agt"
  | "prj"
  | "ssn"
  | "thr"
  | "msg"
  | "brf"
  | "itm"
  | "oau"
  | "wle";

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
