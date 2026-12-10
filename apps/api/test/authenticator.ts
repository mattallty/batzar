import { z } from "zod";

/**
 * A software passkey authenticator for the tests: it answers WebAuthn registration and
 * authentication options as a browser and a platform authenticator would, with a P-256 key
 * of its own, so that passkey ceremonies run end to end through HTTP (apps/api/README.md).
 */

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
}

const PublicJwk = z.object({ x: z.string(), y: z.string() });

function concat(...parts: Array<Uint8Array>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

// The few CBOR shapes a "none" attestation needs: maps, integers, byte and text strings.
type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

function cborHead(major: number, value: number): Uint8Array {
  if (value < 24) {
    return Uint8Array.of((major << 5) | value);
  }
  if (value < 256) {
    return Uint8Array.of((major << 5) | 24, value);
  }
  return Uint8Array.of((major << 5) | 25, value >> 8, value & 255);
}

function cbor(value: Cbor): Uint8Array {
  if (typeof value === "number") {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    return concat(cborHead(3, bytes.length), bytes);
  }
  if (ArrayBuffer.isView(value)) {
    return concat(cborHead(2, value.length), value);
  }
  const entries = [...value.entries()].flatMap(([key, item]) => [cbor(key), cbor(item)]);
  return concat(cborHead(5, value.size), ...entries);
}

/** An ECDSA signature from WebCrypto (r and s, 32 bytes each) in the DER form WebAuthn uses. */
function der(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) {
      start++;
    }
    let trimmed = bytes.slice(start);
    if ((trimmed[0] ?? 0) & 0x80) {
      trimmed = concat(Uint8Array.of(0), trimmed);
    }
    return concat(Uint8Array.of(0x02, trimmed.length), trimmed);
  };
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

/** The options of a passkey's creation, as the website reads them from the API. */
export const RegistrationOptions = z.object({
  challenge: z.string(),
  rp: z.object({ id: z.string() }),
  user: z.object({ id: z.string() }),
});
export type RegistrationOptions = z.infer<typeof RegistrationOptions>;

/** The options of a passkey's assertion, as the website reads them from the API. */
export const AuthenticationOptions = z.object({ challenge: z.string(), rpId: z.string() });
export type AuthenticationOptions = z.infer<typeof AuthenticationOptions>;

export class SoftwareAuthenticator {
  readonly credentialId = crypto.getRandomValues(new Uint8Array(16));
  #keys: { privateKey: CryptoKey; publicKey: CryptoKey } | undefined;
  #userHandle = "";
  #signCount = 0;

  readonly origin: string;

  constructor(origin: string) {
    this.origin = origin;
  }

  get id(): string {
    return base64url(this.credentialId);
  }

  async #pair(): Promise<{ privateKey: CryptoKey; publicKey: CryptoKey }> {
    if (this.#keys === undefined) {
      const generated = await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      if (!("privateKey" in generated)) {
        throw new Error("An ECDSA key generates as a pair.");
      }
      this.#keys = generated;
    }
    return this.#keys;
  }

  async #authenticatorData(rpId: string, flags: number, extra = new Uint8Array()) {
    const count = Uint8Array.of(0, 0, 0, this.#signCount);
    const rpIdHash = await sha256(concat(new TextEncoder().encode(rpId)));
    return concat(rpIdHash, Uint8Array.of(flags), count, extra);
  }

  #clientData(type: string, challenge: string, origin = this.origin): Uint8Array<ArrayBuffer> {
    return concat(
      new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false })),
    );
  }

  /** What `navigator.credentials.create` would return for these options. */
  async create(options: RegistrationOptions, origin = this.origin) {
    const { publicKey } = await this.#pair();
    const jwk = PublicJwk.parse(await crypto.subtle.exportKey("jwk", publicKey));
    const coseKey = new Map<number, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, fromBase64url(jwk.x)],
      [-3, fromBase64url(jwk.y)],
    ]);
    const attested = concat(
      new Uint8Array(16),
      Uint8Array.of(0, this.credentialId.length),
      this.credentialId,
      cbor(coseKey),
    );
    // User present, user verified, attested credential data.
    const authData = await this.#authenticatorData(options.rp.id, 0x01 | 0x04 | 0x40, attested);
    this.#userHandle = options.user.id;
    const attestationObject = cbor(
      new Map<string, Cbor>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: base64url(this.#clientData("webauthn.create", options.challenge, origin)),
        attestationObject: base64url(attestationObject),
        transports: ["internal"],
      },
    };
  }

  /** What `navigator.credentials.get` would return for these options. */
  async get(options: AuthenticationOptions, origin = this.origin) {
    const { privateKey } = await this.#pair();
    this.#signCount++;
    const authData = await this.#authenticatorData(options.rpId, 0x01 | 0x04);
    const clientData = this.#clientData("webauthn.get", options.challenge, origin);
    const signed = concat(authData, await sha256(clientData));
    const signature = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, signed),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: base64url(clientData),
        authenticatorData: base64url(authData),
        signature: base64url(der(signature)),
        userHandle: this.#userHandle,
      },
    };
  }
}
