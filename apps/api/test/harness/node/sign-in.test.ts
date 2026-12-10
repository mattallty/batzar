import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { freshMailbox, fromSite, human, postFromSite, signUp } from "../../ceremony.ts";
import { clock, emailsTo } from "../index.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// What the account store of the server keeps of Owner sign-in (test/owners.test.ts tests it over
// HTTP): the emailed code as a hash only, and nothing of a code, a count or a sign-up claim once
// its time is over.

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
    region: "eu",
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

describe("the purge of expired sign-ins on the server", () => {
  test("deletes expired codes, counts and sign-up claims, and keeps live sessions", async () => {
    // A sign-up leaves its claim on the address, which holds a minute.
    const email = freshMailbox();
    const { cookie } = await signUp("eu", email);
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
    const claim = () =>
      countOf("SELECT count(*)::int AS n FROM sign_up_claims WHERE email = $1", email);
    expect([await code(), await counted(), await claim()]).toEqual([1, 1, 1]);

    // The purge comes due as the clock moves past the hour.
    await clock.advance(hour + minute);

    expect([await code(), await counted(), await claim()]).toEqual([0, 0, 0]);
    expect((await fromSite("/auth/session", { cookie })).status).toBe(200);
  });
});
