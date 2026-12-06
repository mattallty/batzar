const base62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** A random string of base 62 characters, without modulo bias. */
function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      // 248 is the largest multiple of 62 under 256: bytes above it would favour some characters.
      if (byte < 248 && out.length < length) {
        out += base62.charAt(byte % 62);
      }
    }
  }
  return out;
}

/** A claim token: `clm_` and 32 base 62 characters, about 190 bits. Its plaintext is returned once. */
export function newClaimToken(): string {
  return `clm_${randomBase62(32)}`;
}

/** The SHA-256 of a bearer secret, in hexadecimal: what is stored in its place. */
export async function sha256Hex(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
