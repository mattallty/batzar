import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, test } from "vite-plus/test";
import { mintAccessToken, verifyAccessToken } from "../../../src/identity/tokens.ts";
import { clock, setting } from "../index.ts";

// The clock of the server (src/server/clock.ts), which the harness moves: the time that the API,
// jose and Better Auth read in the server's process moves with it. Through HTTP, the tests of the
// stores that have moved show it on the operations that expire (owners.test.ts, identity.test.ts);
// until the accounts move (#168), this test shows it inside the process.

const origin = "https://api.batzar.test";
const hour = 60 * 60 * 1000;

describe("the clock of the server", () => {
  test("moves the time that the server reads", async () => {
    clock.stop();
    const before = clock.now();

    await clock.advance(3 * hour);

    expect(Date.now()).toBe(before + 3 * hour);
    expect(new Date().getTime()).toBe(before + 3 * hour);
  });

  test("moves the time at which jose checks the API's access tokens", async () => {
    const keys = {
      TOKEN_SIGNING_KEY_EU: setting("TOKEN_SIGNING_KEY_EU"),
      TOKEN_SIGNING_KEY_US: setting("TOKEN_SIGNING_KEY_US"),
    };
    const now = clock.now();
    const { token } = await mintAccessToken(keys, origin, {
      region: "eu",
      registrationId: "reg_clock",
      scope: [],
      issuedAt: now,
      expiresAt: now + hour,
    });
    expect(await verifyAccessToken(keys, origin, token)).toMatchObject({
      registrationId: "reg_clock",
    });

    await clock.advance(hour + 1000);

    expect(await verifyAccessToken(keys, origin, token)).toBeUndefined();
  });

  test("moves the time at which Better Auth ends a session", async () => {
    const auth = betterAuth({
      baseURL: "https://batzar.test",
      secret: "a secret of the clock's test, long enough for Better Auth",
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      emailAndPassword: { enabled: true },
      session: { expiresIn: 60 * 60, disableSessionRefresh: true },
      logger: { disabled: true },
    });
    const signedUp = await auth.api.signUpEmail({
      body: { email: "clock@batzar.test", password: "a password of the test", name: "Clock" },
      returnHeaders: true,
    });
    const cookie = (signedUp.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const headers = new Headers({ cookie });
    expect(await auth.api.getSession({ headers })).not.toBeNull();

    await clock.advance(hour + 1000);

    expect(await auth.api.getSession({ headers })).toBeNull();
  });
});
