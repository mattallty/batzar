import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { regional } from "../../../src/regions.ts";
import type { Region } from "../../../src/regions.ts";
import {
  api,
  claimPage,
  complete,
  freshAddress,
  freshMailbox,
  json,
  signUp,
} from "../../ceremony.ts";
import { sendWith } from "../index.ts";
import type { Settings } from "../index.ts";

// What the account stores keep of registrations on behalf of an Owner: the address, until the
// Claim, which the Directory never holds, and nothing of a registration whose human was not
// emailed (test/service-auth.test.ts tests them over HTTP).

const Registered = z.object({
  registration_id: z.string(),
  claim_token: z.string(),
  claim: z.object({ user_code: z.string(), verification_uri: z.string() }),
});

function registerFor(email: string, region: Region): Promise<Response> {
  return json("/agent/identity", { type: "service_auth", login_hint: email, region });
}

async function registered(email: string, region: Region) {
  const response = await registerFor(email, region);
  expect(response.status).toBe(200);
  const body = Registered.parse(await response.json());
  const link = new URL(body.claim.verification_uri);
  return { ...body, attempt: link.searchParams.get("attempt") ?? "" };
}

/** A registration, through the API run with other settings, such as a lower cap of emails. */
function registerWith(settings: Settings, email: string): Promise<Response> {
  return sendWith(settings, `${api}/agent/identity`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": freshAddress() },
    body: JSON.stringify({ type: "service_auth", login_hint: email, region: "eu" }),
  });
}

/** What a Region's account store keeps of a registration. */
async function storedIn(region: Region, registrationId: string) {
  return regional(env, region)
    .accounts.prepare("SELECT type, status, owner_email FROM agent_registrations WHERE id = ?1")
    .bind(registrationId)
    .first<{ type: string; status: string; owner_email: string | null }>();
}

/** Every value of every table of the Directory, as text. */
async function directoryDump(): Promise<string> {
  const tables = await env.DIRECTORY.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'",
  ).all<{ name: string }>();
  const rows = await Promise.all(
    tables.results.map(async ({ name }) => env.DIRECTORY.prepare(`SELECT * FROM "${name}"`).all()),
  );
  return JSON.stringify(rows.map(({ results }) => results));
}

/** The registrations that keep an address, in every Region. */
async function registrationsFor(email: string): Promise<number> {
  let count = 0;
  for (const region of ["eu", "us"] as const) {
    const row = await regional(env, region)
      .accounts.prepare("SELECT count(*) AS n FROM agent_registrations WHERE owner_email = ?1")
      .bind(email)
      .first<{ n: number }>();
    count += row?.n ?? 0;
  }
  return count;
}

describe("registration on behalf of an Owner", () => {
  test("stores the registration and the address in the Region named when the address has no account, never in the Directory", async () => {
    const email = freshMailbox();
    const body = await registered(email, "us");
    expect(await storedIn("us", body.registration_id)).toEqual({
      type: "service_auth",
      status: "unclaimed",
      owner_email: email,
    });
    expect(await directoryDump()).not.toContain(email);
  });

  test("stores them in the Owner's Home Region when the address has an account, whatever Region is named", async () => {
    const email = freshMailbox();
    await signUp("eu", email);
    const body = await registered(email, "us");
    expect((await storedIn("eu", body.registration_id))?.owner_email).toBe(email);
    expect(await directoryDump()).not.toContain(email);
  });

  test("an address with no account signs up through the link, then claims the Agent", async () => {
    const email = freshMailbox();
    const body = await registered(email, "us");
    const { cookie } = await signUp("us", email);
    const [workspace] = (await claimPage(cookie, body.attempt)).workspaces;
    const completed = await complete(cookie, {
      attempt: body.attempt,
      code: body.claim.user_code,
      workspaces: workspace === undefined ? [] : [{ id: workspace.id, access: "write" }],
    });
    expect(completed.status).toBe(200);
    // The Claim erases the address: the registration no longer needs it.
    expect(await storedIn("us", body.registration_id)).toEqual({
      type: "service_auth",
      status: "claimed",
      owner_email: null,
    });
  });

  test("emails to one address are rate-limited, from any network and either Region", async () => {
    const email = freshMailbox();
    const statuses = [];
    for (const region of ["eu", "us", "eu", "us"] as const) {
      statuses.push((await registerFor(email, region)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    // A registration whose human was not emailed is not kept.
    expect(await registrationsFor(email)).toBe(3);
  });

  test("when emails are paused or fail, the answer says so and no registration is kept", async () => {
    const paused = freshMailbox();
    expect((await registerWith({ EMAIL_DAILY_CAP: "none" }, paused)).status).toBe(503);
    expect(await registrationsFor(paused)).toBe(0);

    const failing = freshMailbox();
    expect((await registerWith({ emailServiceDown: true }, failing)).status).toBe(502);
    expect(await registrationsFor(failing)).toBe(0);
  });
});
