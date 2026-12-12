import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { freshMailbox, fromSite, human, postFromSite, signInWith, signUp } from "../../ceremony.ts";
import { clock, emailsTo, seed } from "../index.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// What the account store of the server keeps of Owner sign-in (test/owners.test.ts tests it over
// HTTP): the emailed code as a hash only, nothing of a code, a count or a sign-up claim once its
// time is over, and of a provider's sign-in, the identifier of its account and no token.

const minute = 60 * 1000;
const hour = 60 * minute;

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 2 });
});

afterAll(async () => {
  await pool.end();
});

function lastCode(to: string): string {
  const code = /\b(\d{6})\b/.exec(emailsTo(to).at(-1)?.subject ?? "")?.[1];
  if (code === undefined) {
    throw new Error(`No code was sent to ${to}.`);
  }
  return code;
}

async function askForCode(email: string): Promise<void> {
  const response = await postFromSite("/auth/code", {
    turnstile_token: human,
    email,
  });
  expect(response.status).toBe(200);
}

async function countOf(sql: string, value: string): Promise<number | undefined> {
  const { rows } = await pool.query<{ n: number }>(sql, [value]);
  return rows[0]?.n;
}

describe("the emailed code on the server", () => {
  test("is stored hashed, not as sent", async () => {
    const email = freshMailbox();
    await askForCode(email);
    const { rows } = await pool.query<{ value: string }>(
      "SELECT value FROM verifications WHERE identifier = $1",
      [`sign-in-otp-${email}`],
    );
    expect(rows[0]?.value).toBeDefined();
    expect(rows[0]?.value).not.toContain(lastCode(email));
  });
});

describe("a provider linked on the server", () => {
  test("keeps the identifier of its account and none of its tokens", async () => {
    for (const [provider, id] of [
      ["github", "700000001"],
      ["google", "google-subject-700000002"],
    ] as const) {
      const email = freshMailbox();
      await seed.admit(email);
      const back = await signInWith(provider, { id, email, verified: true });
      expect(back.cookie).toMatch(/session_token=/);
      const { rows } = await pool.query(
        `SELECT account_id, access_token, refresh_token, id_token, access_token_expires_at,
                refresh_token_expires_at
         FROM owner_accounts WHERE provider_id = $1 AND account_id = $2`,
        [provider, id],
      );
      expect(rows).toEqual([
        {
          account_id: id,
          access_token: null,
          refresh_token: null,
          id_token: null,
          access_token_expires_at: null,
          refresh_token_expires_at: null,
        },
      ]);
      // A later sign-in, which finds the link, writes no token either.
      await signInWith(provider, { id, email, verified: true });
      const again = await pool.query(
        "SELECT access_token, id_token FROM owner_accounts WHERE provider_id = $1 AND account_id = $2",
        [provider, id],
      );
      expect(again.rows).toEqual([{ access_token: null, id_token: null }]);
    }
  });
});

describe("the purge of expired sign-ins on the server", () => {
  test("deletes expired codes and counts, and keeps live sessions", async () => {
    const { cookie } = await signUp();
    // A code nobody enters, which holds five minutes, and a wrong code counted for its address,
    // whose count holds an hour.
    const pending = freshMailbox();
    await askForCode(pending);
    const wrong = lastCode(pending) === "000000" ? "111111" : "000000";
    await postFromSite("/auth/code/verify", { email: pending, code: wrong });
    const code = () =>
      countOf(
        "SELECT count(*)::int AS n FROM verifications WHERE identifier = $1",
        `sign-in-otp-${pending}`,
      );
    const counted = () =>
      countOf(
        "SELECT count(*)::int AS n FROM counters WHERE identifier = $1",
        `sign-in-wrong-codes-${pending}`,
      );
    expect([await code(), await counted()]).toEqual([1, 1]);

    // The purge comes due as the clock moves past the hour.
    await clock.advance(hour + minute);

    expect([await code(), await counted()]).toEqual([0, 0]);
    expect((await fromSite("/auth/session", { cookie })).status).toBe(200);
  });
});
