import type { Env } from "../env.ts";
/**
 * The keyed hashes of Owner sign-in, with `AUTH_SECRET`: HMAC-SHA-256, the algorithm Better
 * Auth signs its cookies with.
 */

const encoder = new TextEncoder();

/** `AUTH_SECRET`, which `ownerAuth` also refuses to run without. */
export function authSecret(env: Pick<Env, "AUTH_SECRET">): string {
  const secret = env.AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("The secret AUTH_SECRET is not set, or shorter than 32 characters.");
  }
  return secret;
}

function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/** The HMAC-SHA-256 of `text`, in hexadecimal. */
export async function keyedHash(secret: string, text: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(text));
  return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The value of a cookie that Better Auth signed (`<value>.<base64 HMAC>`, URL-encoded), or
 * `undefined` when the signature is not ours.
 */
export async function signedCookieValue(
  secret: string,
  cookie: string,
): Promise<string | undefined> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(cookie);
  } catch {
    return undefined;
  }
  const dot = decoded.lastIndexOf(".");
  if (dot <= 0) {
    return undefined;
  }
  const value = decoded.slice(0, dot);
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = Uint8Array.from(atob(decoded.slice(dot + 1)), (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    signature,
    encoder.encode(value),
  );
  return valid ? value : undefined;
}

/** The key of an email address at the rate limiter: an HMAC, never the address (ADR-0001). */
export async function emailKey(env: Pick<Env, "AUTH_SECRET">, email: string): Promise<string> {
  return `email:${(await keyedHash(authSecret(env), email)).slice(0, 32)}`;
}
