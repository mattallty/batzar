import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  api,
  apiError,
  freshAddress,
  freshMailbox,
  fromSite,
  human,
  postFromSite,
  signUp,
  site,
} from "./ceremony.ts";
import type { Call, SignedIn } from "./ceremony.ts";
import {
  captureLog,
  clock,
  emailsTo,
  sendWith,
  turnstile,
  withinOneLimitWindow,
} from "./harness/index.ts";
import type { Settings } from "./harness/index.ts";

// The Waitlist and its Operators (ADR-0033): new Owners wait until an Operator admits them, unless
// a Workspace invited them. Through the HTTP API, as the website calls it.

const hour = 60 * 60 * 1000;
const day = 24 * hour;

const Entry = z.object({
  id: z.string(),
  email: z.string(),
  note: z.string().nullable(),
  joined_by: z.enum(["form", "code"]),
  verified: z.boolean(),
  joined_at: z.iso.datetime(),
  admitted: z.boolean(),
  admitted_at: z.iso.datetime().nullable(),
  email_sent: z.boolean(),
  email_sent_at: z.iso.datetime().nullable(),
});

const Waitlist = z.object({
  entries: z.array(Entry),
  next_cursor: z.string().nullable(),
  invitation_emails_left: z.number().int(),
});

/** Joins the Waitlist from the website's form. */
function join(
  email: string,
  note = "Coordinating my coding agents",
  token: string = turnstile.humanOnWaitlist,
) {
  return postFromSite("/auth/waitlist", { email, note, turnstile_token: token });
}

/** The settings of a deployment whose Operator is `operator`, with others if given. */
function operating(operator: SignedIn, settings: Settings = {}): Settings {
  return { OPERATOR_OWNER_IDS: operator.ownerId, ...settings };
}

/** A request from the website to the API run with `settings`, as `fromSite` sends one. */
function fromSiteWith(settings: Settings, path: string, init: Call = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.origin !== null) {
    headers.set("origin", init.origin ?? site);
  }
  headers.set("cf-connecting-ip", freshAddress());
  if (init.cookie !== undefined) {
    headers.set("cookie", init.cookie);
  }
  return sendWith(settings, `${site}${path}`, { ...init, headers });
}

/** The Waitlist as `owner` reads it on a deployment run with `settings`. */
function list(owner: SignedIn, settings: Settings, query = ""): Promise<Response> {
  return fromSiteWith(settings, `/auth/operator/waitlist${query}`, { cookie: owner.cookie });
}

/** Every entry of the Waitlist, as the Operator reads them, page after page. */
async function entries(operator: SignedIn, settings: Settings = {}) {
  const all: Array<z.infer<typeof Entry>> = [];
  let cursor: string | null = null;
  do {
    const query: string = `?limit=200${cursor === null ? "" : `&cursor=${cursor}`}`;
    const response = await list(operator, operating(operator, settings), query);
    expect(response.status).toBe(200);
    const page = Waitlist.parse(await response.json());
    all.push(...page.entries);
    cursor = page.next_cursor;
  } while (cursor !== null);
  return all;
}

async function entryOf(operator: SignedIn, email: string) {
  return (await entries(operator)).find((entry) => entry.email === email);
}

/** Whether the session of `owner` says they are an Operator. */
async function saysOperator(owner: SignedIn, settings: Settings): Promise<boolean> {
  const response = await fromSiteWith(settings, "/auth/session", { cookie: owner.cookie });
  return z.object({ operator: z.boolean() }).parse(await response.json()).operator;
}

function admit(owner: SignedIn, id: string, settings: Settings): Promise<Response> {
  return fromSiteWith(settings, `/auth/operator/waitlist/${id}/admit`, {
    method: "POST",
    cookie: owner.cookie,
  });
}

function remove(owner: SignedIn, id: string, settings: Settings): Promise<Response> {
  return fromSiteWith(settings, `/auth/operator/waitlist/${id}`, {
    method: "DELETE",
    cookie: owner.cookie,
  });
}

/** Asks for a sign-in code for `email`, then types it: the API's answer to the second. */
async function signUpByCode(email: string): Promise<Response> {
  const sent = await postFromSite("/auth/code", { email, turnstile_token: human });
  expect(sent.status).toBe(200);
  const code = /\b(\d{6})\b/.exec(emailsTo(email).at(-1)?.subject ?? "")?.[1];
  return postFromSite("/auth/code/verify", { email, code });
}

/** The admission emails sent to `email`. */
function admissionEmails(email: string) {
  return emailsTo(email).filter(
    (email_) => email_.subject === "You can now create your Batzar account",
  );
}

/** An Operator, signed in: an Owner whose account existed before the Waitlist. */
async function anOperator(): Promise<SignedIn & { email: string }> {
  const email = freshMailbox();
  return { ...(await signUp(email)), email };
}

let slugs = 0;

describe("joining the Waitlist", () => {
  test("records an entry, sends no email, and answers the same for every address", async () => {
    const operator = await anOperator();
    const visitor = freshMailbox();

    const joined = await join(visitor, "Reviewing pull requests with two agents");
    expect(joined.status).toBe(202);
    const answer = await joined.json();
    expect(answer).toEqual({ received: true });
    expect(emailsTo(visitor)).toEqual([]);

    // Joining again updates the note, and answers the same.
    const again = await join(visitor.toUpperCase(), "Running a release train");
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(answer);
    const entry = await entryOf(operator, visitor);
    expect(entry).toMatchObject({
      note: "Running a release train",
      joined_by: "form",
      verified: false,
      admitted: false,
      admitted_at: null,
      email_sent: false,
    });
    expect(
      (await entries(operator)).filter((each) => each.email === visitor).map((each) => each.id),
    ).toEqual([entry?.id]);

    // An address that has an account is answered the same, and no entry is made.
    const known = await join(operator.email);
    expect(known.status).toBe(202);
    expect(await known.json()).toEqual(answer);
    expect(await entryOf(operator, operator.email)).toBeUndefined();
    expect(emailsTo(visitor)).toEqual([]);
  });

  test("needs a note and a person, under the limits of sign-in codes", async () => {
    const visitor = freshMailbox();
    expect(await apiError(await join(visitor, "  "))).toBe("invalid_request");
    expect(await apiError(await join(visitor, "x".repeat(1001)))).toBe("invalid_request");
    expect(await apiError(await join(visitor, "Agents", "not-a-person"))).toBe("challenge_failed");
    const statuses = await withinOneLimitWindow(async () => {
      const seen: Array<number> = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        seen.push((await join(visitor)).status);
      }
      return seen;
    });
    expect(statuses).toEqual([202, 202, 202, 429]);
    // With real keys, a token solved on the sign-in page does not pass on the Waitlist's form, nor
    // the reverse.
    const real: Settings = {
      TURNSTILE_SECRET_KEY: turnstile.realSecret,
      TURNSTILE_SITE_KEY: "0x4AAAAAAAsiteKey",
    };
    const joinWith = (token: string) =>
      fromSiteWith(real, "/auth/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: freshMailbox(), note: "Agents", turnstile_token: token }),
      });
    expect(await apiError(await joinWith(human))).toBe("challenge_failed");
    expect((await joinWith(turnstile.humanOnWaitlist)).status).toBe(202);
    const codeWith = await fromSiteWith(real, "/auth/code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: freshMailbox(), turnstile_token: turnstile.humanOnWaitlist }),
    });
    expect(await apiError(codeWith)).toBe("challenge_failed");
    // Joining spends nothing of the address's sign-in codes.
    const sent = await postFromSite("/auth/code", { email: visitor, turnstile_token: human });
    expect(sent.status).toBe(200);
  });
});

describe("creating an account", () => {
  test("waits for an address neither admitted nor invited, which joins the Waitlist proven", async () => {
    const operator = await anOperator();
    const stranger = freshMailbox();

    const refused = await signUpByCode(stranger);
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("waitlisted");
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect(await entryOf(operator, stranger)).toMatchObject({
      joined_by: "code",
      verified: true,
      note: null,
      admitted: false,
    });
    // A second try is refused the same, with no second entry.
    expect(await apiError(await signUpByCode(stranger))).toBe("waitlisted");
    expect((await entries(operator)).filter((each) => each.email === stranger)).toHaveLength(1);

    // An address that joined from the form keeps its note, now proven.
    const visitor = freshMailbox();
    await join(visitor, "Agents that hand work over");
    expect(await apiError(await signUpByCode(visitor))).toBe("waitlisted");
    expect(await entryOf(operator, visitor)).toMatchObject({
      joined_by: "form",
      verified: true,
      note: "Agents that hand work over",
    });

    // Existing accounts sign in as before.
    expect((await signUpByCode(operator.email)).status).toBe(200);
  });

  test("an admitted address creates its account, and its entry is erased", async () => {
    const operator = await anOperator();
    const visitor = freshMailbox();
    await join(visitor);
    const entry = await entryOf(operator, visitor);

    const admitted = await admit(operator, entry?.id ?? "", operating(operator));
    expect(admitted.status).toBe(200);
    expect(Entry.parse(await admitted.json())).toMatchObject({
      id: entry?.id,
      admitted: true,
      email_sent: true,
    });
    const [email] = admissionEmails(visitor);
    expect(admissionEmails(visitor)).toHaveLength(1);
    expect(email?.text).toContain(`${site}/sign-in`);
    // The email carries nothing but the invitation to sign up: not the note, not a code.
    expect(email?.text).not.toContain("Coordinating");
    expect(email?.text).not.toMatch(/\b\d{6}\b/);

    // Admitting again sends no second email.
    expect((await admit(operator, entry?.id ?? "", operating(operator))).status).toBe(200);
    expect(admissionEmails(visitor)).toHaveLength(1);

    const created = await signUpByCode(visitor);
    expect(created.status).toBe(200);
    expect(await entryOf(operator, visitor)).toBeUndefined();
  });

  test("an address invited to a Workspace creates its account without waiting", async () => {
    const operator = await anOperator();
    const founder = await signUp();
    slugs++;
    const workspace = await postFromSite(
      "/auth/workspaces",
      { name: "Platform team", slug: `waitlist-team-${String(slugs)}-${Date.now().toString(36)}` },
      { cookie: founder.cookie },
    );
    expect(workspace.status).toBe(201);
    const { id } = z.object({ id: z.string() }).parse(await workspace.json());
    const invitee = freshMailbox();
    // On the Waitlist already, from a try before the invitation.
    expect(await apiError(await signUpByCode(invitee))).toBe("waitlisted");
    const invited = await postFromSite(
      `/auth/workspaces/${id}/invitations`,
      { email: invitee },
      { cookie: founder.cookie },
    );
    expect(invited.status).toBe(201);

    expect((await signUpByCode(invitee)).status).toBe(200);
    expect(await entryOf(operator, invitee)).toBeUndefined();
  });
});

describe("the Operators", () => {
  test("are the Owners OPERATOR_OWNER_IDS lists: anyone else is refused every operation", async () => {
    const operator = await anOperator();
    const other = await signUp();
    const visitor = freshMailbox();
    await join(visitor);
    const entry = await entryOf(operator, visitor);
    const id = entry?.id ?? "";

    for (const response of [
      await list(other, operating(operator)),
      await admit(other, id, operating(operator)),
      await remove(other, id, operating(operator)),
      // With no Operator set, nobody is one.
      await list(operator, {}),
      await admit(operator, id, {}),
      await remove(operator, id, {}),
      await fromSite("/auth/operator/waitlist", { cookie: operator.cookie }),
    ]) {
      expect(response.status).toBe(403);
      expect(await apiError(response)).toBe("operator_required");
    }
    expect(await apiError(await list({ cookie: "", ownerId: "" }, operating(operator)))).toBe(
      "not_signed_in",
    );
    // A change comes from the website only.
    const elsewhere = await fromSiteWith(operating(operator), `/auth/operator/waitlist/${id}`, {
      method: "DELETE",
      cookie: operator.cookie,
      origin: api,
    });
    expect(await apiError(elsewhere)).toBe("forbidden_origin");
    // Nothing was admitted or removed.
    expect(await entryOf(operator, visitor)).toMatchObject({ admitted: false });
    expect(admissionEmails(visitor)).toEqual([]);

    // Several Operators, separated by commas or spaces.
    const both = { OPERATOR_OWNER_IDS: ` ${operator.ownerId}, ${other.ownerId} ` };
    expect((await list(other, both)).status).toBe(200);
  });

  test("are told apart in the session, for the website to show them their pages", async () => {
    const operator = await anOperator();
    const other = await signUp();
    expect(await saysOperator(operator, operating(operator))).toBe(true);
    expect(await saysOperator(other, operating(operator))).toBe(false);
    expect(await saysOperator(operator, {})).toBe(false);
  });

  test("list the Waitlist newest first, a page at a time, with the room left in the share", async () => {
    const operator = await anOperator();
    const first = freshMailbox();
    const second = freshMailbox();
    await join(first, "First");
    await join(second, "Second");
    const page = await list(operator, operating(operator), "?limit=1");
    expect(page.status).toBe(200);
    const body = Waitlist.parse(await page.json());
    expect(body.entries.map((entry) => entry.email)).toEqual([second]);
    expect(body.invitation_emails_left).toBeGreaterThan(0);
    expect(body.next_cursor).toBe(body.entries[0]?.id);
    const next = Waitlist.parse(
      await (
        await list(operator, operating(operator), `?limit=1&cursor=${body.next_cursor ?? ""}`)
      ).json(),
    );
    expect(next.entries.map((entry) => entry.email)).toEqual([first]);
    expect(await apiError(await list(operator, operating(operator), "?limit=0"))).toBe(
      "invalid_request",
    );
  });

  test("remove an entry", async () => {
    const operator = await anOperator();
    const visitor = freshMailbox();
    await join(visitor);
    const id = (await entryOf(operator, visitor))?.id ?? "";

    expect((await remove(operator, id, operating(operator))).status).toBe(204);
    expect(await entryOf(operator, visitor)).toBeUndefined();
    expect(await apiError(await remove(operator, id, operating(operator)))).toBe(
      "waitlist_entry_not_found",
    );
    expect(await apiError(await admit(operator, id, operating(operator)))).toBe(
      "waitlist_entry_not_found",
    );
    // A removed address waits again.
    expect(await apiError(await signUpByCode(visitor))).toBe("waitlisted");
  });
});

describe("the email of an Admission", () => {
  test("goes inside the Invitations' share; past it, the Admission stands and its email goes once the share has room", async () => {
    // A day on, so that no email of the earlier tests counts in the share.
    await clock.advance(day);
    const operator = await anOperator();
    // A cap of 20 leaves one email a day to the Invitations' share, 5%.
    const lowCap = operating(operator, { EMAIL_DAILY_CAP: "20" });
    const [first, second, early] = [freshMailbox(), freshMailbox(), freshMailbox()];
    for (const address of [first, second, early]) {
      await join(address);
    }
    const ids = new Map((await entries(operator)).map((entry) => [entry.email, entry.id] as const));

    expect(
      Entry.parse(await (await admit(operator, ids.get(first) ?? "", lowCap)).json()),
    ).toMatchObject({ admitted: true, email_sent: true });
    const log = captureLog();
    expect(
      Entry.parse(await (await admit(operator, ids.get(second) ?? "", lowCap)).json()),
    ).toMatchObject({ admitted: true, email_sent: false });
    expect(admissionEmails(second)).toEqual([]);
    const listed = Waitlist.parse(await (await list(operator, lowCap)).json());
    expect(listed.invitation_emails_left).toBe(0);
    expect(listed.entries.find((entry) => entry.email === second)).toMatchObject({
      admitted: true,
      email_sent: false,
    });
    // The log names the entry by its identifier only.
    const line = log.find((each) => each.includes("admission_email_not_sent"));
    expect(line).toContain(ids.get(second));
    expect(log.join("\n")).not.toContain(second);

    // An admitted address creates its account before its email goes.
    expect(admissionEmails(early)).toEqual([]);
    await admit(operator, ids.get(early) ?? "", lowCap);
    expect((await signUpByCode(early)).status).toBe(200);

    // Tried each hour: the share has no room until the first email is a day old.
    await clock.advanceWith(hour, lowCap);
    expect(admissionEmails(second)).toEqual([]);
    await clock.advanceWith(day, lowCap);
    expect(admissionEmails(second)).toHaveLength(1);
    await clock.advanceWith(day, lowCap);
    expect(admissionEmails(second)).toHaveLength(1);
    expect(admissionEmails(early)).toEqual([]);
  });
});

describe("retention", () => {
  test("an entry is erased 90 days after an Admission that led to no account; one not admitted stays", async () => {
    const operator = await anOperator();
    const [admitted, waiting] = [freshMailbox(), freshMailbox()];
    await join(admitted);
    await join(waiting);
    const id = (await entryOf(operator, admitted))?.id ?? "";
    expect((await admit(operator, id, operating(operator))).status).toBe(200);

    await clock.advance(90 * day - hour);
    // The session of the Operator has expired since: they sign in again.
    const again = { ...(await signUp(operator.email)), email: operator.email };
    expect(await entryOf(again, admitted)).toMatchObject({ admitted: true });

    await clock.advance(2 * hour);
    expect(await entryOf(again, admitted)).toBeUndefined();
    expect(await entryOf(again, waiting)).toMatchObject({ admitted: false });
    expect(await apiError(await signUpByCode(admitted))).toBe("waitlisted");
  });
});
