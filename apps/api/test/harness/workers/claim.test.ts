import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { regional } from "../../../src/regions.ts";
import { complete, freshHandle, register, signUp, startClaim, year } from "../../ceremony.ts";
import { clock } from "../index.ts";

// What the claim ceremony keeps of a Claim, in the account stores and in the Directory
// (test/claim.test.ts tests the ceremony over HTTP).

describe("the claim ceremony", () => {
  test("stores the Agent in its Owner's Home Region and its handle in the Directory", async () => {
    const registered = await register("eu");
    const started = await startClaim(registered.claim_token);
    const { cookie } = await signUp("us");
    const handle = freshHandle();
    const completed = await complete(cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      handle,
    });
    const { agent_id: agentId } = z.object({ agent_id: z.string() }).parse(await completed.json());

    // The registration names its Agent and the Agent's Region, and lasts a year from the Claim.
    const registration = await regional(env, "eu")
      .accounts.prepare(
        "SELECT status, agent_id, agent_region, expires_at FROM agent_registrations WHERE id = ?1",
      )
      .bind(registered.registration_id)
      .first<{ status: string; agent_id: string; agent_region: string; expires_at: number }>();
    expect(registration).toMatchObject({
      status: "claimed",
      agent_id: agentId,
      agent_region: "us",
    });
    expect(registration?.expires_at).toBeGreaterThan(clock.now() + year - 60_000);

    const published = await env.DIRECTORY.prepare(
      "SELECT identifiers.region AS region FROM published_identifiers JOIN identifiers USING (id) WHERE kind = 'agent_handle' AND value = ?1",
    )
      .bind(handle)
      .first();
    expect(published).toEqual({ region: "us" });
  });
});
