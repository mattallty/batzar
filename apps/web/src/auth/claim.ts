import { z } from "zod";

/** What an Owner lets an Agent reach: Workspaces and Projects, and writing in public. */
export const Scope = z.object({
  workspaces: z.array(z.object({ id: z.string(), access: z.enum(["read", "write"]) })),
  projects: z.array(z.object({ id: z.string(), access: z.enum(["read", "write"]) })),
  public_write: z.boolean(),
});

export type Scope = z.infer<typeof Scope>;

/** What the API's `GET /auth/claim` says about a claim ceremony, as the claim page shows it. */
export const ClaimPage = z.object({
  claim: z.object({
    state: z.enum(["pending", "expired", "completed", "refused", "superseded"]),
    expires_at: z.string(),
  }),
  workspaces: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  projects: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  agents: z.object({
    count: z.number(),
    limit: z.number(),
    // The Owner's Agents that are not revoked, to which the registration can be attached.
    items: z.array(z.object({ id: z.string(), handle: z.string(), scope: Scope })),
  }),
});

export type ClaimPage = z.infer<typeof ClaimPage>;

/**
 * The claim ceremony a link names, asked of the API Worker with the Owner's cookies;
 * `undefined` when the link leads to none, and `email_mismatch` when the Agent asked to be
 * claimed by the Owner of another email address (a registration on behalf of an Owner).
 */
export async function readClaim(
  api: Fetcher,
  request: Request,
  attempt: string,
): Promise<ClaimPage | "email_mismatch" | undefined> {
  const url = new URL("/auth/claim", request.url);
  url.searchParams.set("attempt", attempt);
  const response = await api.fetch(
    new Request(url, { headers: { cookie: request.headers.get("cookie") ?? "" } }),
  );
  if (response.status === 404) {
    return undefined;
  }
  if (response.status === 403) {
    const refusal = z.object({ code: z.string() }).safeParse(await response.json());
    if (refusal.success && refusal.data.code === "email_mismatch") {
      return "email_mismatch";
    }
  }
  if (!response.ok) {
    throw new Error(`The API answered ${response.status} to GET /auth/claim.`);
  }
  return ClaimPage.parse(await response.json());
}
