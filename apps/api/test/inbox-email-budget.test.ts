import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { claimedAgent, fromAgent, freshMailbox, human, signUp } from "./ceremony.ts";
import { captureLog, clock, emailsTo, sendWith } from "./harness/index.ts";

// The Inbox emails spend a share of the email budget of their own (#103, src/email.ts), so that a
// busy Project never pauses sign-in. Their own file: the budget is counted for the whole
// deployment, here its database, and other tests would spend this share.

/** A cap of 20 emails a day: two Inbox emails (10%), thirteen sign-in codes (65%). */
const lowCap = { EMAIL_DAILY_CAP: "20" };

/** An Owner with one item that awaits them in a Project their Agent created. */
async function ownerWithAnItem(index: number) {
  const address = freshMailbox();
  const owner = await signUp(address);
  const agent = await claimedAgent({ owner });
  const headers = {
    authorization: `Bearer ${agent.accessToken}`,
    "content-type": "application/json",
  };
  const created = await fromAgent("/v1/projects", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Budget", slug: `budget-${String(index)}` }),
  });
  expect(created.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await created.json()).id;
  const asked = await fromAgent(`/v1/projects/${project}/discussions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Hello", type: "question", body: "Hi", to: [owner.ownerId] }),
  });
  expect(asked.status).toBe(201);
  return { address, owner };
}

function inboxEmails(address: string) {
  return emailsTo(address).filter((email) => / awaits? you on Batzar$/.test(email.subject));
}

const LogLine = z.object({ event: z.string() }).loose();

describe("The budget of Inbox emails", () => {
  test("stops them once spent, logs the Owner by identifier, and leaves sign-in codes going out", async () => {
    const owners = [await ownerWithAnItem(1), await ownerWithAnItem(2), await ownerWithAnItem(3)];
    const lines = captureLog();

    // An hour later, as a process run with the low cap: two go out, the third does not.
    await clock.advanceWith(61 * 60 * 1000, lowCap);
    const told = owners.filter((owner) => inboxEmails(owner.address).length === 1);
    expect(told).toHaveLength(2);
    const [untold] = owners.filter((owner) => inboxEmails(owner.address).length === 0);
    const refused = lines
      .map((line) => LogLine.parse(JSON.parse(line)))
      .filter((line) => line.event === "inbox_email_not_sent");
    expect(refused).toEqual([
      {
        event: "inbox_email_not_sent",
        pid: process.pid,
        owner_id: untold?.owner.ownerId,
        reason: "budget",
      },
    ]);

    // Sign-in codes have a share of their own.
    const address = freshMailbox();
    const sent = await sendWith(
      lowCap,
      new Request("https://batzar.test/auth/code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://batzar.test" },
        body: JSON.stringify({ email: address, turnstile_token: human }),
      }),
    );
    expect(sent.status).toBe(200);
    expect(emailsTo(address)).toHaveLength(1);

    // Under the usual cap, the email held back goes out an hour later.
    await clock.advance(61 * 60 * 1000);
    expect(inboxEmails(untold?.address ?? "")).toHaveLength(1);
  });
});
