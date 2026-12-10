import { accountsDatabase } from "./accounts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { takeFromBudget } from "../../../src/email.ts";
import type { EmailBudget } from "../../../src/email-budget.ts";
import { ensurePersonalWorkspace } from "../../../src/owners/workspaces.ts";
import type { Region } from "../../../src/regions.ts";
import { SoftwareAuthenticator } from "../../authenticator.ts";
import type { AuthenticationOptions, RegistrationOptions } from "../../authenticator.ts";
import {
  apiError,
  freshAddress,
  freshMailbox,
  fromSite,
  human,
  postFromSite,
  signUp,
  site,
} from "../../ceremony.ts";
import { clock, emailsTo, sendWith, turnstile } from "../index.ts";
import type { Settings } from "../index.ts";

// What the account stores, the Directory and the email budget keep of Owner sign-in, and what no
// request reaches: a sign-up under way in the other Region, a personal Workspace lost or made
// twice at once (test/owners.test.ts tests sign-in over HTTP).

const minute = 60 * 1000;
const hour = 60 * minute;

function lastCode(to: string): string {
  const code = /\b(\d{6})\b/.exec(emailsTo(to).at(-1)?.subject ?? "")?.[1];
  if (code === undefined) {
    throw new Error(`No code was sent to ${to}.`);
  }
  return code;
}

/** A code that is not `code`. */
function wrongFor(code: string): string {
  return code === "000000" ? "111111" : "000000";
}

/** The cookies a response sets, as the browser would send them back. */
function cookiesOf(...responses: Array<Response>): string {
  return responses
    .flatMap((response) => response.headers.getSetCookie())
    .map((header) => header.split(";")[0])
    .filter((pair) => !/=(;|$)/.test(`${pair};`))
    .join("; ");
}

function askForCode(email: string, region: Region, cookie?: string): Promise<Response> {
  return postFromSite("/auth/code", { turnstile_token: human, email, region }, { cookie });
}

function enterCode(email: string, code: string, cookie?: string): Promise<Response> {
  return postFromSite("/auth/code/verify", { email, code }, { cookie });
}

/** A request from the website to the API run with other settings, such as a lower cap. */
function postWith(settings: Settings, path: string, body: unknown): Promise<Response> {
  return sendWith(settings, `${site}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: site,
      "cf-connecting-ip": freshAddress(),
    },
    body: JSON.stringify(body),
  });
}

const Session = z.object({
  owner: z.object({ id: z.string() }),
  region: z.enum(["eu", "us"]),
  personal_workspace: z.object({ id: z.string(), slug: z.string(), name: z.string() }).nullable(),
});

async function session(cookie: string) {
  const response = await fromSite("/auth/session", { cookie });
  expect(response.status).toBe(200);
  return Session.parse(await response.json());
}

/** The session of an Owner whose sign-in gave them their personal Workspace, as every one does. */
async function sessionWithWorkspace(cookie: string) {
  const { personal_workspace: workspace, ...signedIn } = await session(cookie);
  if (workspace === null) {
    throw new Error("The Owner has no personal Workspace.");
  }
  return { ...signedIn, personal_workspace: workspace };
}

async function countIn(region: Region, sql: string, ...values: Array<string>): Promise<number> {
  const row = await accountsDatabase(region)
    .prepare(sql)
    .bind(...values)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Rows of the Directory, as JSON values. */
async function directory(sql: string, ...values: Array<string>) {
  return env.DIRECTORY.prepare(sql)
    .bind(...values)
    .all<Record<string, string>>();
}

/** The accounts of an address, in every Region. */
async function accountsOf(email: string): Promise<number> {
  const sql = "SELECT count(*) AS n FROM owners WHERE email = ?1";
  return (await countIn("eu", sql, email)) + (await countIn("us", sql, email));
}

/** Adds a passkey on a new software authenticator, with the session given. */
async function addPasskey(region: Region, cookie: string) {
  const authenticator = new SoftwareAuthenticator(site);
  const options = await fromSite(`/auth/${region}/passkey/generate-register-options`, { cookie });
  expect(options.status).toBe(200);
  const credential = await authenticator.create(await options.json<RegistrationOptions>());
  const registered = await postFromSite(
    `/auth/${region}/passkey/verify-registration`,
    { response: credential, name: "Laptop" },
    { cookie: `${cookie}; ${cookiesOf(options)}` },
  );
  expect(registered.status).toBe(200);
  return authenticator;
}

/** The passkey challenges pending in the EU store. */
function challenges(): Promise<number> {
  return countIn(
    "eu",
    "SELECT count(*) AS n FROM verifications WHERE value LIKE '%authentication%'",
  );
}

describe("sign-up with an emailed code", () => {
  test("the Directory learns the Owner's and the Workspace's Region and slug, never the email", async () => {
    const email = freshMailbox();
    const { cookie } = await signUp("eu", email);
    const { owner, personal_workspace: workspace } = await sessionWithWorkspace(cookie);

    expect(
      (await directory("SELECT region FROM identifiers WHERE id = ?1", owner.id)).results,
    ).toEqual([{ region: "eu" }]);
    expect(
      (await directory("SELECT value FROM published_identifiers WHERE id = ?1", workspace.id))
        .results,
    ).toEqual([{ value: workspace.slug }]);

    // Nothing in the Directory holds the address, any part of it, or anything about passkeys.
    const everything = JSON.stringify([
      (await directory("SELECT * FROM identifiers")).results,
      (await directory("SELECT * FROM published_identifiers")).results,
    ]);
    expect(everything).not.toContain("@");
    expect(everything).not.toContain(email.split("@")[0]);
  });

  test("refuses to guess the Region when codes are pending in both and the browser asked none", async () => {
    const email = freshMailbox();
    await askForCode(email, "eu");
    await askForCode(email, "us");
    const refused = await enterCode(email, lastCode(email));
    expect(await apiError(refused)).toBe("invalid_code");
    expect(await accountsOf(email)).toBe(0);
  });

  test("gives a personal Workspace at the next sign-in if the first one failed to", async () => {
    const email = freshMailbox();
    const { cookie } = await signUp("us", email);
    const { owner } = await session(cookie);
    // As if the first sign-in had stopped before making the Workspace.
    const accounts = accountsDatabase("us");
    await accounts.batch([
      accounts.prepare("DELETE FROM workspace_members WHERE owner_id = ?1").bind(owner.id),
      accounts.prepare(
        "DELETE FROM workspaces WHERE id NOT IN (SELECT workspace_id FROM workspace_members)",
      ),
    ]);
    expect((await session(cookie)).personal_workspace).toBeNull();
    const again = await signUp("us", email);
    expect((await session(again.cookie)).personal_workspace).not.toBeNull();
  });

  test("refuses an account while the other Region is signing up the same address", async () => {
    const email = freshMailbox();
    // A sign-up of the same address is under way in the US: its claim holds a minute.
    await accountsDatabase("us")
      .prepare("INSERT INTO sign_up_claims (email, expires_at) VALUES (?1, ?2)")
      .bind(email, new Date(clock.now() + minute).toISOString())
      .run();
    await askForCode(email, "eu");
    const refused = await enterCode(email, lastCode(email));
    expect(refused.status).not.toBe(200);
    expect(await countIn("eu", "SELECT count(*) AS n FROM owners WHERE email = ?1", email)).toBe(0);
    // The refused sign-up leaves no claim behind that would hold up the US one.
    expect(
      await countIn("eu", "SELECT count(*) AS n FROM sign_up_claims WHERE email = ?1", email),
    ).toBe(0);

    // Once the US claim has lapsed, the address can be signed up here.
    await clock.advance(minute + 1000);
    const { cookie } = await signUp("eu", email);
    expect((await session(cookie)).region).toBe("eu");
  });

  test("two sign-ups of one address at once, one per Region, make one account at most", async () => {
    const email = freshMailbox();
    const inEu = await askForCode(email, "eu");
    const euCode = lastCode(email);
    const inUs = await askForCode(email, "us");
    const usCode = lastCode(email);
    await Promise.all([
      enterCode(email, euCode, cookiesOf(inEu)),
      enterCode(email, usCode, cookiesOf(inUs)),
    ]);
    expect(await accountsOf(email)).toBeLessThanOrEqual(1);
  });

  test("sign-ins that overlap make one personal Workspace", async () => {
    const { cookie } = await signUp("eu");
    const { owner } = await session(cookie);
    const accounts = accountsDatabase("eu");
    await accounts
      .prepare("DELETE FROM workspaces WHERE personal_owner_id = ?1")
      .bind(owner.id)
      .run();
    await Promise.all([
      ensurePersonalWorkspace(env, "eu", owner.id),
      ensurePersonalWorkspace(env, "eu", owner.id),
      ensurePersonalWorkspace(env, "eu", owner.id),
    ]);
    expect(
      await countIn(
        "eu",
        "SELECT count(*) AS n FROM workspaces WHERE personal_owner_id = ?1",
        owner.id,
      ),
    ).toBe(1);
    expect(
      await countIn(
        "eu",
        "SELECT count(*) AS n FROM workspace_members WHERE owner_id = ?1",
        owner.id,
      ),
    ).toBe(1);
    const { personal_workspace: workspace } = await sessionWithWorkspace(cookie);
    expect(
      (await directory("SELECT id FROM published_identifiers WHERE value = ?1", workspace.slug))
        .results,
    ).toEqual([{ id: workspace.id }]);
    // Its slug is its own in both Regions: an Owner of the other Region cannot take it.
    const other = await signUp("us");
    const taken = await postFromSite(
      "/auth/workspaces",
      { name: "Taken", slug: workspace.slug },
      { cookie: other.cookie },
    );
    expect(taken.status).toBe(409);
    expect(await apiError(taken)).toBe("workspace_slug_taken");
  });
});

describe("the emailed code", () => {
  test("is stored hashed, not as sent", async () => {
    const email = freshMailbox();
    await askForCode(email, "eu");
    const row = await accountsDatabase("eu")
      .prepare("SELECT value FROM verifications WHERE identifier = ?1")
      .bind(`sign-in-otp-${email}`)
      .first<{ value: string }>();
    expect(row?.value).toBeDefined();
    expect(row?.value).not.toContain(lastCode(email));
  });

  test("says so when the email could not be sent, and leaves no code pending", async () => {
    const email = freshMailbox();
    const failing: Settings = {
      emailServiceDown: true,
      TURNSTILE_SECRET_KEY: turnstile.realSecret,
      TURNSTILE_SITE_KEY: "0x4AAAAAAAsiteKey",
    };
    const refused = await postWith(failing, "/auth/code", {
      email,
      region: "eu",
      turnstile_token: human,
    });
    expect(refused.status).toBe(502);
    expect(await apiError(refused)).toBe("code_not_sent");
    expect(
      await countIn(
        "eu",
        "SELECT count(*) AS n FROM verifications WHERE identifier = ?1",
        `sign-in-otp-${email}`,
      ),
    ).toBe(0);
  });
});

describe("the sending quota", () => {
  test("codes have 75% of the cap over 24 hours, claim emails 10%, invitations 5%, notices the rest, and none spends another's", async () => {
    const budget = env.EMAIL_BUDGET.get(env.EMAIL_BUDGET.idFromName("budget"));
    const hourNow = new Date(clock.now()).toISOString().slice(0, 13);
    const yesterday = new Date(clock.now() - 25 * hour).toISOString().slice(0, 13);
    await runInDurableObject(budget, async (_: EmailBudget, state) => {
      await state.storage.deleteAll();
      await state.storage.put(`code:${hourNow}`, 74);
      // Out of the window: neither counted nor kept.
      await state.storage.put(`code:${yesterday}`, 1000);
    });
    const capped = { EMAIL_DAILY_CAP: "100" };
    const email = freshMailbox();
    const body = { email, region: "eu", turnstile_token: human };
    expect((await postWith(capped, "/auth/code", body)).status).toBe(200);
    const paused = await postWith(capped, "/auth/code", body);
    expect(paused.status).toBe(503);
    expect(await apiError(paused)).toBe("codes_paused");
    expect(emailsTo(email)).toHaveLength(1);
    const notices = [];
    for (let index = 0; index < 11; index++) {
      notices.push(await takeFromBudget({ ...env, ...capped }, "notice"));
    }
    expect(notices.filter(Boolean)).toHaveLength(10);
    const claims = [];
    for (let index = 0; index < 11; index++) {
      claims.push(await takeFromBudget({ ...env, ...capped }, "claim"));
    }
    expect(claims.filter(Boolean)).toHaveLength(10);
    const invitations = [];
    for (let index = 0; index < 6; index++) {
      invitations.push(await takeFromBudget({ ...env, ...capped }, "invitation"));
    }
    expect(invitations.filter(Boolean)).toHaveLength(5);
    // What was refused is not counted.
    expect(await budget.sent("code")).toBe(75);
    expect(await budget.sent("claim")).toBe(10);
    expect(await budget.sent("invitation")).toBe(5);
    expect(await budget.sent("notice")).toBe(10);
    await runInDurableObject(budget, async (_: EmailBudget, state) => {
      expect(await state.storage.get(`code:${yesterday}`)).toBeUndefined();
      await state.storage.deleteAll();
    });
  });
});

describe("guessing codes", () => {
  test("wrong codes sent at once are each counted, and cannot pass the limit together", async () => {
    const email = freshMailbox();
    await askForCode(email, "eu");
    const code = lastCode(email);
    const wrong = ["000000", "111111", "222222"].filter((guess) => guess !== code).slice(0, 2);
    await Promise.all(wrong.map((guess) => enterCode(email, guess)));
    expect(
      await countIn(
        "eu",
        "SELECT value AS n FROM counters WHERE identifier = ?1",
        `sign-in-wrong-codes-${email}`,
      ),
    ).toBe(2);
  });

  test("a right code is not counted as a wrong one", async () => {
    const email = freshMailbox();
    await signUp("us", email);
    expect(
      await countIn(
        "us",
        "SELECT coalesce(sum(value), 0) AS n FROM counters WHERE identifier = ?1",
        `sign-in-wrong-codes-${email}`,
      ),
    ).toBe(0);
  });
});

describe("passkeys", () => {
  test("the challenge copied to the other Region is gone once used", async () => {
    const { cookie } = await signUp("us");
    const authenticator = await addPasskey("us", cookie);
    const before = await challenges();
    // The ceremony starts in the EU, nearest a request from nowhere, and is copied to the US.
    const options = await fromSite("/auth/passkey/options");
    expect(options.status).toBe(200);
    expect(await challenges()).toBe(before + 1);
    const assertion = await authenticator.get(await options.json<AuthenticationOptions>());
    const signedIn = await postFromSite(
      "/auth/passkey/verify",
      { response: assertion },
      { cookie: cookiesOf(options) },
    );
    expect(signedIn.status).toBe(200);
    expect(await challenges()).toBe(before);
  });
});

describe("the purge of expired sign-ins", () => {
  test("deletes expired codes and sessions, and keeps live ones", async () => {
    // A sign-up leaves its claim on the address, which holds a minute.
    const email = freshMailbox();
    const { cookie } = await signUp("eu", email);
    // A code nobody enters, which holds five minutes, and a wrong code counted for its address,
    // whose count holds an hour.
    const pending = freshMailbox();
    await askForCode(pending, "eu");
    await enterCode(pending, wrongFor(lastCode(pending)));
    const code = () =>
      countIn(
        "eu",
        "SELECT count(*) AS n FROM verifications WHERE identifier = ?1",
        `sign-in-otp-${pending}`,
      );
    const count = () =>
      countIn(
        "eu",
        "SELECT count(*) AS n FROM counters WHERE identifier = ?1",
        `sign-in-wrong-codes-${pending}`,
      );
    const claim = () =>
      countIn("eu", "SELECT count(*) AS n FROM sign_up_claims WHERE email = ?1", email);
    expect([await code(), await count(), await claim()]).toEqual([1, 1, 1]);

    // The scheduled run comes due as the clock moves past the hour.
    await clock.advance(hour + minute);

    expect([await code(), await count(), await claim()]).toEqual([0, 0, 0]);
    expect((await fromSite("/auth/session", { cookie })).status).toBe(200);
  });
});
