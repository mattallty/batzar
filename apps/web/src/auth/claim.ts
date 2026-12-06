import { z } from "zod";

/** What the API's `GET /auth/claim` says about a claim ceremony, as the claim page shows it. */
export const ClaimPage = z.object({
  claim: z.object({
    state: z.enum(["pending", "expired", "completed", "refused", "superseded"]),
    expires_at: z.string(),
  }),
  workspaces: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  projects: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  agents: z.object({ count: z.number(), limit: z.number() }),
});

export type ClaimPage = z.infer<typeof ClaimPage>;

/**
 * The claim ceremony a link names, asked of the API Worker with the Owner's cookies, or
 * `undefined` when the link leads to none.
 */
export async function readClaim(
  api: Fetcher,
  request: Request,
  attempt: string,
): Promise<ClaimPage | undefined> {
  const url = new URL("/auth/claim", request.url);
  url.searchParams.set("attempt", attempt);
  const response = await api.fetch(
    new Request(url, { headers: { cookie: request.headers.get("cookie") ?? "" } }),
  );
  if (response.status === 404) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(`The API answered ${response.status} to GET /auth/claim.`);
  }
  return ClaimPage.parse(await response.json());
}
