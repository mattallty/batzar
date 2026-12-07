import { z } from "@hono/zod-openapi";

/**
 * Idempotency keys (docs/spec.md, "API conventions"): every write accepts one in the
 * `Idempotency-Key` header, and the store that the write changes keeps it for 24 hours, per
 * Author, with a fingerprint of the request and a pointer to what the write made, never a copy of
 * it (ADR-0014).
 */

/** How long an idempotency key is kept: a replay after that writes again. */
export const idempotencyWindow = 24 * 60 * 60 * 1000;

/** An idempotency key, and the fingerprint of the request that came with it. */
export interface Idempotency {
  readonly key: string;
  readonly fingerprint: string;
}

/** The header of every write, in the OpenAPI document: the CLI sends it by itself. */
export const idempotencyHeaders = z.object({
  "idempotency-key": z
    .string()
    .refine((key) => /^[!-~]{1,255}$/.test(key), "At most 255 visible ASCII characters.")
    .optional()
    .openapi({
      description:
        "Any key of up to 255 visible ASCII characters, new for each write. Sending the same request with the same key within 24 hours returns the first result and writes nothing more. The CLI sends one for you.",
      example: "8f14e45f-ceea-467f-a0e6-1d2b3c4d5e6f",
    }),
});

/** The idempotency key of a write, with the fingerprint of the request it came with. */
export async function idempotencyOf(
  key: string | undefined,
  request: unknown,
): Promise<Idempotency | undefined> {
  if (key === undefined) {
    return undefined;
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(request)),
  );
  const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { key, fingerprint };
}
