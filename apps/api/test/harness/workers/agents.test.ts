import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { regional } from "../../../src/regions.ts";
import {
  claimedAgent,
  complete,
  form,
  fromAgent,
  jwtBearer,
  register,
  startClaim,
} from "../../ceremony.ts";

// What the account store keeps of an Owner's Agents, and the rows older versions wrote there
// (test/agents.test.ts tests the lifecycle of an Agent over HTTP).

describe("attaching a new registration to an existing Agent", () => {
  test("is refused for another Owner's Agent, and with both a handle and an Agent", async () => {
    const agent = await claimedAgent();
    const stranger = await claimedAgent();
    const started = await startClaim((await register()).claim_token);
    const both = await complete(agent.owner.cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      handle: "both-at-once",
      agent_id: agent.agentId,
    } as Parameters<typeof complete>[1]);
    expect(both.status).toBe(400);
    const notTheirs = await complete(agent.owner.cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      handle: undefined,
      agent_id: stranger.agentId,
    } as Parameters<typeof complete>[1]);
    expect(notTheirs.status).toBe(404);

    // The ceremony is still open: nothing was decided.
    const stored = await regional(env, "eu")
      .accounts.prepare("SELECT status FROM claim_attempts WHERE id = ?1")
      .bind(started.claim_attempt_id)
      .first<{ status: string }>();
    expect(stored?.status).toBe("initiated");
  });
});

describe("an Agent claimed before attaching existed", () => {
  test("keeps working with the one registration it had", async () => {
    const agent = await claimedAgent();
    // Before attaching, an Agent named no registration of its own.
    await regional(env, "eu")
      .accounts.prepare("UPDATE agents SET registration_id = NULL WHERE id = ?1")
      .bind(agent.agentId)
      .run();
    const whoami = await fromAgent("/v1/whoami", {
      headers: { authorization: `Bearer ${agent.accessToken}` },
    });
    expect(whoami.status).toBe(200);
    const renewed = await form("/oauth2/token", {
      grant_type: jwtBearer,
      assertion: agent.identityAssertion,
    });
    expect(renewed.status).toBe(200);
  });
});
