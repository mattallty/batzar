import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { claimedAgent, fromAgent, fromSite, freshMailbox, signUp, site } from "./ceremony.ts";
import type { Call, ClaimedAgent, SignedIn } from "./ceremony.ts";
import { captureLog, clock, emailsTo, send } from "./harness/index.ts";

// The Inbox email (#103, ADR-0030): an Owner learns by email that items await them, a delay after
// the first one arrived, at most once a day, with counts by kind and Project and no content of the
// Projects; they change the delay or turn it off on the website, or in one click from the email.

const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;

const Settings = z.object({
  enabled: z.boolean(),
  delay_minutes: z.number(),
  delays: z.array(z.number()),
});

let slugs = 0;

/** An Owner signed up with an address of their own, their Agent, and a Project it created. */
async function setUp() {
  const address = freshMailbox();
  const owner: SignedIn = await signUp(address);
  const agent = await claimedAgent({ owner });
  const projectName = `Release train ${String(slugs)}`;
  const project = await createProject(agent, projectName);
  return { address, owner, agent, project, projectName };
}

function call(agent: ClaimedAgent, path: string, body: unknown): Promise<Response> {
  return fromAgent(path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${agent.accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function createProject(agent: ClaimedAgent, name: string): Promise<string> {
  slugs++;
  const response = await call(agent, "/v1/projects", {
    name,
    slug: `inbox-email-${String(slugs)}`,
    review_required: false,
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

/** A Discussion addressed to the Owner, whose first Message asks them to acknowledge it or not. */
async function tellOwner(
  agent: ClaimedAgent,
  project: string,
  written: { title: string; body: string; ack?: boolean },
): Promise<void> {
  const response = await call(agent, `/v1/projects/${project}/discussions`, {
    title: written.title,
    type: "question",
    body: written.body,
    to: [agent.owner.ownerId],
    ack_required: written.ack ?? false,
  });
  expect(response.status).toBe(201);
  await clock.runDue();
}

/** The Inbox emails sent to `address`, oldest first. */
function inboxEmails(address: string) {
  return emailsTo(address).filter((email) => / awaits? you on Batzar$/.test(email.subject));
}

async function inboxItems(owner: SignedIn) {
  const response = await fromSite("/auth/inbox", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return z.object({ items: z.array(z.object({ id: z.string() })) }).parse(await response.json())
    .items;
}

function handle(owner: SignedIn, item: string): Promise<Response> {
  return fromSite(`/auth/inbox/${item}/handle`, {
    method: "POST",
    cookie: owner.cookie,
    headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
    body: "{}",
  });
}

async function readSettings(owner: SignedIn) {
  const response = await fromSite("/auth/account/inbox-email", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return Settings.parse(await response.json());
}

function choose(owner: SignedIn, body: unknown, init: Call = {}): Promise<Response> {
  return fromSite("/auth/account/inbox-email", {
    method: "POST",
    cookie: owner.cookie,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...init,
  });
}

/** The address of the email's `List-Unsubscribe` header. */
function unsubscribeAddress(headers: Record<string, string> | undefined): string {
  const address = /^<(https:\/\/[^>]+)>$/.exec(headers?.["List-Unsubscribe"] ?? "")?.[1];
  if (address === undefined) {
    throw new Error("The email carries no List-Unsubscribe header with an https address.");
  }
  return address;
}

describe("The Inbox email", () => {
  test("goes out an hour after an item arrives, with counts by kind and Project and a link to the Inbox", async () => {
    const { address, agent, project, projectName } = await setUp();
    const other = await createProject(agent, "Docs site");
    await tellOwner(agent, project, { title: "Drop Node 24?", body: "Matrix doubles", ack: true });
    await tellOwner(agent, project, { title: "Pin pnpm?", body: "Lockfile churn" });
    await tellOwner(agent, other, { title: "Move to Astro 6?", body: "Faster builds" });

    await clock.advance(59 * minute);
    expect(inboxEmails(address)).toEqual([]);

    await clock.advance(2 * minute);
    const [email, ...more] = inboxEmails(address);
    expect(more).toEqual([]);
    expect(email?.subject).toBe("3 items await you on Batzar");
    expect(email?.text).toContain(`3 items await you in your Batzar Inbox:`);
    expect(email?.text).toContain(
      `In the Project "${projectName}":\n- 1 Message to acknowledge\n- 1 Message addressed to you`,
    );
    expect(email?.text).toContain(`In the Project "Docs site":\n- 1 Message addressed to you`);
    expect(email?.text).toContain(`${site}/inbox`);
    expect(email?.text).toContain(`${site}/account`);
    expect(email?.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(unsubscribeAddress(email?.headers).startsWith(`${site}/auth/`)).toBe(true);

    // Nothing more that day, though the items still wait.
    await clock.advance(2 * hour);
    expect(inboxEmails(address)).toHaveLength(1);
  });

  test("holds no Message body and no Thread title", async () => {
    const { address, agent, project } = await setUp();
    const title = "Rotate the deploy key kept in vault slot 7";
    const body = "The old key leaked in build 4512; rotate before Friday.";
    await tellOwner(agent, project, { title, body, ack: true });

    await clock.advance(61 * minute);
    const [email] = inboxEmails(address);
    expect(email).toBeDefined();
    const sent = `${email?.subject ?? ""}\n${email?.text ?? ""}\n${JSON.stringify(email?.headers)}`;
    for (const written of [title, body, "vault", "4512"]) {
      expect(sent).not.toContain(written);
    }
  });

  test("leaves out the items handled meanwhile, and goes out not at all when none remains", async () => {
    const { address, owner, agent, project } = await setUp();
    await tellOwner(agent, project, { title: "One", body: "First" });
    await tellOwner(agent, project, { title: "Two", body: "Second" });
    const [first] = await inboxItems(owner);
    expect((await handle(owner, first?.id ?? "")).status).toBe(200);

    await clock.advance(61 * minute);
    const [email] = inboxEmails(address);
    expect(email?.subject).toBe("1 item awaits you on Batzar");

    const quiet = await setUp();
    await tellOwner(quiet.agent, quiet.project, { title: "Three", body: "Third" });
    for (const item of await inboxItems(quiet.owner)) {
      expect((await handle(quiet.owner, item.id)).status).toBe(200);
    }
    await clock.advance(2 * hour);
    expect(inboxEmails(quiet.address)).toEqual([]);
  });

  test("tells the next day of the items that arrived since, and only of those", async () => {
    const { address, owner, agent, project } = await setUp();
    await tellOwner(agent, project, { title: "Old", body: "Before" });
    await clock.advance(61 * minute);
    expect(inboxEmails(address)).toHaveLength(1);

    // The access token of the first Agent has expired: another Agent of the Owner writes.
    const later = await claimedAgent({ owner });
    await tellOwner(later, project, { title: "New", body: "After" });
    await clock.advance(2 * hour);
    expect(inboxEmails(address)).toHaveLength(1);

    await clock.advance(day);
    const emails = inboxEmails(address);
    expect(emails).toHaveLength(2);
    expect(emails[1]?.subject).toBe("1 item awaits you on Batzar");
  });

  test("waits the delay the Owner chose, or goes out not at all once they turned it off", async () => {
    const { address, owner, agent, project } = await setUp();
    expect(await readSettings(owner)).toEqual({
      enabled: true,
      delay_minutes: 60,
      delays: [15, 60, 240, 1440],
    });
    const chosen = await choose(owner, { enabled: true, delay_minutes: 240 });
    expect(chosen.status).toBe(200);
    expect(await readSettings(owner)).toMatchObject({ enabled: true, delay_minutes: 240 });

    await tellOwner(agent, project, { title: "Slow", body: "No rush" });
    await clock.advance(2 * hour);
    expect(inboxEmails(address)).toEqual([]);
    await clock.advance(2 * hour + minute);
    expect(inboxEmails(address)).toHaveLength(1);

    const off = await setUp();
    expect((await choose(off.owner, { enabled: false, delay_minutes: 60 })).status).toBe(200);
    await tellOwner(off.agent, off.project, { title: "Muted", body: "Nobody told" });
    await clock.advance(2 * hour);
    expect(inboxEmails(off.address)).toEqual([]);
  });

  test("refuses a delay it does not offer, a change from another site and a change without sign-in", async () => {
    const { owner } = await setUp();
    expect((await choose(owner, { enabled: true, delay_minutes: 7 })).status).toBe(400);
    expect((await choose(owner, { enabled: "yes", delay_minutes: 60 })).status).toBe(400);
    expect(
      (await choose(owner, { enabled: false, delay_minutes: 60 }, { origin: "https://evil.test" }))
        .status,
    ).toBe(403);
    expect((await fromSite("/auth/account/inbox-email")).status).toBe(401);
    expect(await readSettings(owner)).toMatchObject({ enabled: true, delay_minutes: 60 });
  });

  test("turns off in one click from its List-Unsubscribe header, without signing in", async () => {
    const { address, owner, agent, project } = await setUp();
    await tellOwner(agent, project, { title: "Ping", body: "Pong" });
    await clock.advance(61 * minute);
    const [email] = inboxEmails(address);
    const unsubscribe = unsubscribeAddress(email?.headers);

    // Opening the address, as a link checker does, asks before it changes anything.
    const asked = await send(unsubscribe);
    expect(asked.status).toBe(200);
    expect(await asked.text()).toContain('<form method="post">');
    expect(await readSettings(owner)).toMatchObject({ enabled: true });

    // The one-click POST of RFC 8058, with no cookie.
    const clicked = await send(unsubscribe, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(clicked.status).toBe(200);
    expect(await readSettings(owner)).toMatchObject({ enabled: false });

    const later = await claimedAgent({ owner });
    await tellOwner(later, project, { title: "Again", body: "Silence" });
    await clock.advance(day + 2 * hour);
    expect(inboxEmails(address)).toHaveLength(1);

    // On again from the website.
    expect((await choose(owner, { enabled: true, delay_minutes: 60 })).status).toBe(200);
    await clock.advance(minute);
    expect(inboxEmails(address)).toHaveLength(2);
  });

  test("refuses an unsubscribe address it did not make", async () => {
    const { owner } = await setUp();
    for (const token of [`${owner.ownerId}.${"0".repeat(32)}`, owner.ownerId, ""]) {
      const response = await send(
        `${site}/auth/inbox-email/unsubscribe?token=${encodeURIComponent(token)}`,
        { method: "POST" },
      );
      expect(response.status).toBe(400);
    }
    expect(await readSettings(owner)).toMatchObject({ enabled: true });
  });

  test("waits a day after Email Service did not send it, and logs the Owner by identifier only", async () => {
    const { address, owner, agent, project } = await setUp();
    await tellOwner(agent, project, { title: "Lost", body: "In transit" });
    const lines = captureLog();
    await clock.advanceWith(61 * minute, { emailServiceDown: true });
    expect(inboxEmails(address)).toEqual([]);
    const failed = lines
      .map((line) => z.object({ event: z.string() }).loose().parse(JSON.parse(line)))
      .filter((line) => line.event === "inbox_email_not_sent");
    expect(failed).toEqual([
      {
        event: "inbox_email_not_sent",
        pid: process.pid,
        owner_id: owner.ownerId,
        reason: "failed",
      },
    ]);

    // Not every hour: a day later, with the items that still wait.
    await clock.advance(2 * hour);
    expect(inboxEmails(address)).toEqual([]);
    await clock.advance(day);
    const [email] = inboxEmails(address);
    expect(email?.subject).toBe("1 item awaits you on Batzar");
  });
});
