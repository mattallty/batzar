import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { api, claimedAgent, fromAgent, fromSite, postFromSite, signUp } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { send, withinOneLimitWindow } from "./harness/index.ts";

// The coarse rate limit at the edge of the API (docs/spec.md, the table of defaults; ADR-0008):
// requests a minute per network address without a token, and per access token or Owner's session from
// any address.
// Each test calls inside one window of the limit (test/harness/README.md), from network addresses
// and tokens that no other test sends from.

const ApiError = z.object({ code: z.string(), message: z.string(), hint: z.string() });

let addresses = 0;

/** A network address that no other request of these tests comes from: no other file uses 198.19.0.0/16. */
function freshAddress(): string {
  addresses++;
  return `198.19.${(addresses >> 8) & 255}.${addresses & 255}`;
}

function health(address: string, token?: string): Promise<Response> {
  const headers = new Headers({ "cf-connecting-ip": address });
  if (token !== undefined) {
    headers.set("authorization", `Bearer ${token}`);
  }
  return send(`${api}/v1/health`, { headers });
}

/** A read of the website's for the Owner whose cookie it carries, from the Owner's address. */
function session(address: string, cookie: string): Promise<Response> {
  return send(`${api}/auth/session`, { headers: { "cf-connecting-ip": address, cookie } });
}

/** Sends `count` calls, 20 at a time, and gives their statuses in order. */
async function statusesOf(count: number, call: () => Promise<Response>): Promise<Array<number>> {
  const statuses: Array<number> = [];
  for (let sent = 0; sent < count; sent += 20) {
    const batch = Array.from({ length: Math.min(20, count - sent) }, call);
    statuses.push(...(await Promise.all(batch)).map((response) => response.status));
  }
  return statuses;
}

function whoami(agent: Pick<ClaimedAgent, "accessToken">): Promise<Response> {
  return fromAgent("/v1/whoami", { headers: { authorization: `Bearer ${agent.accessToken}` } });
}

describe("The rate limit at the edge", () => {
  test("refuses a network address past 60 requests a minute without a token", async () => {
    const { allowed, refused, other } = await withinOneLimitWindow(async () => {
      const address = freshAddress();
      const allowed = await statusesOf(60, () => health(address));
      const refused = await health(address);
      // Another address is not held back.
      const other = await health(freshAddress());
      return { allowed, refused, other };
    });

    expect(allowed.every((status) => status !== 429)).toBe(true);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(ApiError.parse(await refused.json()).code).toBe("rate_limited");
    expect(other.status).not.toBe(429);
  });

  test("counts a made-up token against the network address", async () => {
    const statuses = await withinOneLimitWindow(() => {
      const address = freshAddress();
      return statusesOf(80, () => health(address, crypto.randomUUID()));
    });

    expect(statuses.filter((status) => status === 429)).toHaveLength(20);
  });

  test(
    "refuses an access token past 300 requests a minute, from any address",
    // Its 320 calls take a few seconds on a busy computer, twice where a window rolls over.
    { timeout: 20_000 },
    async () => {
      const statuses = await withinOneLimitWindow(async () => {
        const agent = await claimedAgent();
        // Each call comes from a new address; the call that opens the Session is the first of 300.
        return statusesOf(320, () => whoami(agent));
      });

      expect(statuses.filter((status) => status === 200)).toHaveLength(299);
      expect(statuses.filter((status) => status === 429)).toHaveLength(21);
    },
  );

  test(
    "refuses an Owner's session past 300 requests a minute, not past the 60 of their address",
    // As the calls of an access token above.
    { timeout: 20_000 },
    async () => {
      const { statuses, anonymous } = await withinOneLimitWindow(async () => {
        const owner = await signUp();
        const address = freshAddress();
        const statuses = await statusesOf(320, () => session(address, owner.cookie));
        // The Owner's calls took nothing from the share of their address.
        const anonymous = await health(address);
        return { statuses, anonymous };
      });

      expect(statuses.filter((status) => status === 200)).toHaveLength(300);
      expect(statuses.filter((status) => status === 429)).toHaveLength(20);
      expect(anonymous.status).not.toBe(429);
    },
  );

  test("counts a session cookie that no sign-in gave against the network address", async () => {
    const statuses = await withinOneLimitWindow(() => {
      const address = freshAddress();
      return statusesOf(80, () =>
        session(address, `__Secure-batzar.session_token=${crypto.randomUUID()}.${btoa("made up")}`),
      );
    });

    expect(statuses.filter((status) => status === 429)).toHaveLength(20);
  });

  test("counts a session that ended against the network address", async () => {
    const statuses = await withinOneLimitWindow(async () => {
      const owner = await signUp();
      const ended = await postFromSite("/auth/sign-out", {}, { cookie: owner.cookie });
      expect(ended.status).toBe(200);
      const address = freshAddress();
      return statusesOf(80, () => session(address, owner.cookie));
    });

    expect(statuses.filter((status) => status === 429)).toHaveLength(20);
  });

  test("counts another cookie of ours, under the session's name, against the network address", async () => {
    const statuses = await withinOneLimitWindow(async () => {
      // Anyone gets the signed challenge of a passkey ceremony.
      const options = await fromSite("/auth/passkey/options");
      const challenge = /passkey[^=]*=([^;]+)/.exec(options.headers.getSetCookie().join("\n"))?.[1];
      expect(challenge).toBeDefined();
      const address = freshAddress();
      return statusesOf(80, () => session(address, `__Secure-batzar.session_token=${challenge}`));
    });

    expect(statuses.filter((status) => status === 429)).toHaveLength(20);
  });
});
