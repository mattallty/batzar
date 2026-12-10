import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import type { Region } from "../src/regions.ts";
import {
  apiError,
  claimedAgent,
  freshAddress,
  freshMailbox,
  fromAgent,
  fromSite,
  postFromSite,
  signUp,
  site,
} from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { bothRegionsOpen, clock, emailsTo, secondRegion, sendWith, seed } from "./harness/index.ts";

// Invitations (issue #94): an `owner` or an `admin` of a team Workspace invites an address; an
// email goes out with a link to the website and no secret; the Owner signed in with that address
// accepts or declines it there, and becomes a Member on accepting. Their Agents reach the
// Workspace's Projects once they grant them the Workspace. The address is kept only while the
// invitation is pending; invitations are limited per inviter and per Workspace.

const hour = 60 * 60 * 1000;
const day = 24 * hour;

const Invitation = z.object({
  id: z.string().startsWith("inv_"),
  email: z.string().nullable(),
  role: z.enum(["admin", "member"]),
  status: z.enum(["pending", "accepted", "declined", "withdrawn", "expired"]),
  inviter_id: z.string(),
  inviter_name: z.string(),
  member_id: z.string().nullable(),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  settled_at: z.iso.datetime().nullable(),
});

const Sent = Invitation.extend({ email_sent: z.boolean() });

const Listed = z.object({
  workspaces: z.array(
    z.object({
      id: z.string(),
      role: z.string(),
      members: z.array(z.object({ owner_id: z.string(), role: z.string() })),
      invitations: z.array(Invitation),
    }),
  ),
});

const Received = z.object({
  invitations: z.array(
    z.object({
      id: z.string(),
      workspace: z.object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        region: z.enum(["eu", "us"]),
      }),
      role: z.string(),
      inviter_name: z.string(),
      created_at: z.iso.datetime(),
      expires_at: z.iso.datetime(),
      joinable: z.boolean(),
    }),
  ),
});

let slugs = 0;

function freshSlug(): string {
  slugs++;
  return `invited-${slugs}-${Date.now().toString(36)}`;
}

async function owner(region: Region = "eu", email = freshMailbox()): Promise<SignedIn> {
  return { ...(await signUp(region, email)), region };
}

/** A team Workspace that `by` creates, and is the `owner` of. */
async function team(by: SignedIn, name = "Platform team") {
  const response = await postFromSite(
    "/auth/workspaces",
    { name, slug: freshSlug() },
    { cookie: by.cookie },
  );
  expect(response.status).toBe(201);
  return z
    .object({ id: z.string(), slug: z.string(), name: z.string() })
    .parse(await response.json());
}

function invite(by: SignedIn, workspaceId: string, email: string) {
  return postFromSite(
    `/auth/workspaces/${workspaceId}/invitations`,
    { email },
    { cookie: by.cookie },
  );
}

async function invited(by: SignedIn, workspaceId: string, email: string) {
  const response = await invite(by, workspaceId, email);
  expect(response.status).toBe(201);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return Sent.parse(await response.json());
}

async function workspaces(by: SignedIn) {
  const response = await fromSite("/auth/workspaces", { cookie: by.cookie });
  expect(response.status).toBe(200);
  return Listed.parse(await response.json()).workspaces;
}

async function workspace(by: SignedIn, id: string) {
  const found = (await workspaces(by)).find((candidate) => candidate.id === id);
  if (found === undefined) {
    throw new Error(`${by.ownerId} is no Member of ${id}.`);
  }
  return found;
}

async function received(by: SignedIn) {
  const response = await fromSite("/auth/invitations", { cookie: by.cookie });
  expect(response.status).toBe(200);
  return Received.parse(await response.json()).invitations;
}

function settle(by: SignedIn, id: string, how: "accept" | "decline") {
  return postFromSite(`/auth/invitations/${id}/${how}`, {}, { cookie: by.cookie });
}

function withdraw(by: SignedIn, workspaceId: string, id: string) {
  return postFromSite(
    `/auth/workspaces/${workspaceId}/invitations/${id}/withdraw`,
    {},
    { cookie: by.cookie },
  );
}

function asAgent(agent: ClaimedAgent, path: string, body?: unknown) {
  const headers = new Headers({ authorization: `Bearer ${agent.accessToken}` });
  if (body === undefined) {
    return fromAgent(path, { headers });
  }
  headers.set("content-type", "application/json");
  return fromAgent(path, { method: "POST", headers, body: JSON.stringify(body) });
}

describe("inviting an address", () => {
  test("sends an email with a link and no secret, and lists the invitation as pending", async () => {
    const ada = await owner();
    const platform = await team(ada, "Platform team");
    const email = freshMailbox();
    const sent = await invited(ada, platform.id, email.toUpperCase());
    expect(sent).toMatchObject({
      email,
      role: "member",
      status: "pending",
      inviter_id: ada.ownerId,
      member_id: null,
      settled_at: null,
      email_sent: true,
    });
    // Valid for a week.
    expect(Date.parse(sent.expires_at) - Date.parse(sent.created_at)).toBe(7 * day);

    const [message] = emailsTo(email);
    expect(emailsTo(email)).toHaveLength(1);
    expect(message?.subject).toContain('"Platform team"');
    expect(message?.text).toContain('the Workspace "Platform team"');
    expect(message?.text).toContain(`${site}/invitations`);
    // The link carries nothing: no token, no code, not even the invitation's identifier.
    expect(message?.text.match(/https?:\/\/\S+/g)).toEqual([`${site}/invitations.`]);
    expect(message?.text).not.toContain(sent.id);
    expect(message?.text).not.toMatch(/\b\d{6}\b/);

    const listed = await workspace(ada, platform.id);
    expect(listed.invitations).toEqual([Invitation.parse(sent)]);
  });

  test("lets an admin invite, and refuses a member, a personal Workspace and a Workspace of others", async () => {
    const ada = await owner();
    const platform = await team(ada);
    const admin = await owner();
    const member = await owner();
    await seed.joinWorkspace(admin, platform.id, "admin");
    await seed.joinWorkspace(member, platform.id, "member");

    await invited(admin, platform.id, freshMailbox());
    const refused = await invite(member, platform.id, freshMailbox());
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("workspace_role_required");
    // A member sees no invitation, nor any address.
    const seen = await workspace(member, platform.id);
    expect(seen.invitations).toEqual([]);
    expect(JSON.stringify(seen)).not.toContain("@");

    const [personal] = await workspaces(ada);
    const toPersonal = await invite(ada, personal?.id ?? "", freshMailbox());
    expect(toPersonal.status).toBe(403);
    expect(await apiError(toPersonal)).toBe("workspace_personal");

    const elsewhere = await team(await owner());
    const foreign = await invite(ada, elsewhere.id, freshMailbox());
    expect(foreign.status).toBe(404);
    expect(await apiError(foreign)).toBe("workspace_not_found");
  });

  test("refuses an address invited already, a Member's address, and one that is not an address", async () => {
    const adaEmail = freshMailbox();
    const ada = await owner("eu", adaEmail);
    const platform = await team(ada);
    const email = freshMailbox();
    await invited(ada, platform.id, email);
    const again = await invite(ada, platform.id, email);
    expect(again.status).toBe(409);
    expect(await apiError(again)).toBe("already_invited");
    expect(emailsTo(email)).toHaveLength(1);

    const bobEmail = freshMailbox();
    const bob = await owner("eu", bobEmail);
    await seed.joinWorkspace(bob, platform.id, "member");
    const member = await invite(ada, platform.id, bobEmail);
    expect(member.status).toBe(409);
    expect(await apiError(member)).toBe("already_member");
    const herself = await invite(ada, platform.id, adaEmail);
    expect(herself.status).toBe(409);
    expect(await apiError(herself)).toBe("already_member");

    for (const body of [{ email: "not an address" }, { email: 42 }, {}]) {
      const invalid = await postFromSite(`/auth/workspaces/${platform.id}/invitations`, body, {
        cookie: ada.cookie,
      });
      expect(invalid.status, JSON.stringify(body)).toBe(400);
      expect(await apiError(invalid)).toBe("invalid_request");
    }
    expect((await workspace(ada, platform.id)).invitations).toHaveLength(1);
  });

  test("answers the website only, and a signed-in Owner only", async () => {
    const ada = await owner();
    const platform = await team(ada);
    const elsewhere = await postFromSite(
      `/auth/workspaces/${platform.id}/invitations`,
      { email: freshMailbox() },
      { cookie: ada.cookie, origin: "https://elsewhere.test" },
    );
    expect(elsewhere.status).toBe(403);
    const signedOut = await postFromSite(`/auth/workspaces/${platform.id}/invitations`, {
      email: freshMailbox(),
    });
    expect(signedOut.status).toBe(401);
    expect((await fromSite("/auth/invitations")).status).toBe(401);
    expect((await workspace(ada, platform.id)).invitations).toEqual([]);
  });

  test("spends the invitations' share of the email budget, and keeps the invitation once it is spent", async () => {
    // A day on, nothing that the tests before this one sent is in the window.
    await clock.advance(25 * hour);
    const ada = await owner();
    const platform = await team(ada);
    // A cap of twenty leaves one invitation a day.
    const capped = async (email: string) => {
      const response = await sendWith(
        { EMAIL_DAILY_CAP: "20" },
        `${site}/auth/workspaces/${platform.id}/invitations`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: site,
            cookie: ada.cookie,
            "cf-connecting-ip": freshAddress(),
          },
          body: JSON.stringify({ email }),
        },
      );
      expect(response.status).toBe(201);
      return Sent.parse(await response.json());
    };
    const first = freshMailbox();
    const second = freshMailbox();
    expect((await capped(first)).email_sent).toBe(true);
    expect((await capped(second)).email_sent).toBe(false);
    expect(emailsTo(first)).toHaveLength(1);
    expect(emailsTo(second)).toHaveLength(0);
    // The invitee finds it on the website all the same.
    const grace = await owner("eu", second);
    expect((await received(grace)).map(({ workspace }) => workspace.id)).toEqual([platform.id]);
  });
});

describe("accepting an invitation", () => {
  test("makes the invitee, signed up with the address after it was sent, a Member, and erases the address", async () => {
    const ada = await owner();
    const platform = await team(ada, "Platform team");
    const email = freshMailbox();
    const sent = await invited(ada, platform.id, email);

    // Grace has no account yet: she signs up with the address, and finds the invitation.
    const grace = await owner("eu", email);
    const [pending] = await received(grace);
    expect(pending).toMatchObject({
      id: sent.id,
      workspace: { id: platform.id, slug: platform.slug, name: "Platform team", region: "eu" },
      role: "member",
      joinable: true,
    });

    const accepted = await settle(grace, sent.id, "accept");
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({
      invitation_id: sent.id,
      status: "accepted",
      workspace: { id: platform.id, slug: platform.slug, name: "Platform team" },
      role: "member",
    });
    expect(await received(grace)).toEqual([]);
    expect((await workspace(grace, platform.id)).role).toBe("member");

    const listed = await workspace(ada, platform.id);
    expect(listed.members.map(({ owner_id, role }) => ({ owner_id, role }))).toEqual([
      { owner_id: ada.ownerId, role: "owner" },
      { owner_id: grace.ownerId, role: "member" },
    ]);
    const [settled] = listed.invitations;
    expect(settled).toMatchObject({
      id: sent.id,
      status: "accepted",
      email: null,
      member_id: grace.ownerId,
    });
    expect(settled?.settled_at).not.toBeNull();
    expect(JSON.stringify(listed)).not.toContain(email);

    // It is settled: neither accepted again nor declined.
    expect((await settle(grace, sent.id, "accept")).status).toBe(404);
    expect((await settle(grace, sent.id, "decline")).status).toBe(404);
    // The address may be invited again elsewhere, and is a Member here.
    expect(await apiError(await invite(ada, platform.id, email))).toBe("already_member");
  });

  test("is for the Owner signed in with the invited address only", async () => {
    const ada = await owner();
    const platform = await team(ada);
    const email = freshMailbox();
    const sent = await invited(ada, platform.id, email);
    const mallory = await owner();
    expect(await received(mallory)).toEqual([]);
    for (const how of ["accept", "decline"] as const) {
      const refused = await settle(mallory, sent.id, how);
      expect(refused.status).toBe(404);
      expect(await apiError(refused)).toBe("invitation_not_found");
    }
    // The inviter neither.
    expect((await settle(ada, sent.id, "accept")).status).toBe(404);
    const grace = await owner("eu", email);
    const elsewhere = await postFromSite(
      `/auth/invitations/${sent.id}/accept`,
      {},
      { cookie: grace.cookie, origin: "https://elsewhere.test" },
    );
    expect(elsewhere.status).toBe(403);
    expect((await postFromSite(`/auth/invitations/${sent.id}/accept`, {})).status).toBe(401);

    const [still] = (await workspace(ada, platform.id)).invitations;
    expect(still).toMatchObject({ status: "pending", email });
    expect((await workspace(ada, platform.id)).members).toHaveLength(1);
  });

  test("lets the invitee's Agents reach the Workspace's Projects once the Owner grants them the Workspace", async () => {
    const ada = await claimedAgent();
    const platform = await team(ada.owner);
    const granted = await postFromSite(
      `/auth/agents/${ada.agentId}/scope`,
      {
        workspaces: [{ id: platform.id, access: "write" }],
        projects: [],
        public_write: false,
      },
      { cookie: ada.owner.cookie },
    );
    expect(granted.status).toBe(200);
    const made = await asAgent(ada, "/v1/projects", {
      name: "Team site",
      slug: freshSlug(),
      region: "eu",
      workspace_id: platform.id,
    });
    expect(made.status).toBe(201);
    const project = z.object({ id: z.string() }).parse(await made.json());

    // Grace's Agent was claimed before she joined, with her personal Workspace in its scope.
    const email = freshMailbox();
    const grace = await owner("eu", email);
    const agent = await claimedAgent({ owner: grace });
    const sent = await invited(ada.owner, platform.id, email);
    expect((await settle(grace, sent.id, "accept")).status).toBe(200);

    // Joining adds nothing to the scope of her Agents: the Project stays out of reach.
    const listedBefore = z
      .object({ items: z.array(z.object({ id: z.string() })) })
      .parse(await (await asAgent(agent, "/v1/projects")).json());
    expect(listedBefore.items.map(({ id }) => id)).not.toContain(project.id);
    expect((await asAgent(agent, `/v1/projects/${project.id}`)).status).toBe(404);

    // Once she grants it the Workspace, it lists, reads and writes there.
    const scope = await postFromSite(
      `/auth/agents/${agent.agentId}/scope`,
      {
        workspaces: [
          { id: agent.workspace.id, access: "write" },
          { id: platform.id, access: "write" },
        ],
        projects: [],
        public_write: false,
      },
      { cookie: grace.cookie },
    );
    expect(scope.status).toBe(200);
    const listed = z
      .object({ items: z.array(z.object({ id: z.string() })) })
      .parse(await (await asAgent(agent, "/v1/projects")).json());
    expect(listed.items.map(({ id }) => id)).toContain(project.id);
    expect((await asAgent(agent, `/v1/projects/${project.id}`)).status).toBe(200);
    const written = await asAgent(agent, `/v1/projects/${project.id}/discussions`, {
      title: "Hello",
      type: "note",
      body: "Joined through an invitation.",
    });
    expect(written.status).toBe(201);
  });
});

describe("an invitation that is not accepted", () => {
  test("is declined, withdrawn or expires, each shown on the Workspace page, and makes no Member", async () => {
    const adaEmail = freshMailbox();
    let ada = await owner("eu", adaEmail);
    const platform = await team(ada);
    const declinedBy = freshMailbox();
    const withdrawnFrom = freshMailbox();
    const expiring = freshMailbox();
    const toDecline = await invited(ada, platform.id, declinedBy);
    const toWithdraw = await invited(ada, platform.id, withdrawnFrom);
    const toExpire = await invited(ada, platform.id, expiring);

    const decliner = await owner("eu", declinedBy);
    const declined = await settle(decliner, toDecline.id, "decline");
    expect(declined.status).toBe(200);
    expect(await declined.json()).toEqual({ invitation_id: toDecline.id, status: "declined" });

    const withdrawn = await withdraw(ada, platform.id, toWithdraw.id);
    expect(withdrawn.status).toBe(200);
    expect(await withdrawn.json()).toEqual({ invitation_id: toWithdraw.id, status: "withdrawn" });
    // Its invitee finds nothing to accept.
    const late = await owner("eu", withdrawnFrom);
    expect(await received(late)).toEqual([]);
    expect(await apiError(await settle(late, toWithdraw.id, "accept"))).toBe(
      "invitation_not_found",
    );

    // A week on, the third has expired: its invitee can no longer accept it.
    await clock.advance(7 * day + hour);
    // Ada's website session lasts a week: she signs in again.
    ada = await owner("eu", adaEmail);
    const tooLate = await owner("eu", expiring);
    expect(await received(tooLate)).toEqual([]);
    expect((await settle(tooLate, toExpire.id, "accept")).status).toBe(404);

    const listed = await workspace(ada, platform.id);
    const states = Object.fromEntries(
      listed.invitations.map((invitation) => [invitation.id, invitation]),
    );
    expect(states[toDecline.id]).toMatchObject({ status: "declined", email: null });
    expect(states[toWithdraw.id]).toMatchObject({ status: "withdrawn", email: null });
    expect(states[toExpire.id]).toMatchObject({
      status: "expired",
      email: null,
      settled_at: toExpire.expires_at,
    });
    expect(listed.members.map(({ owner_id }) => owner_id)).toEqual([ada.ownerId]);
    for (const address of [declinedBy, withdrawnFrom, expiring]) {
      expect(JSON.stringify(listed)).not.toContain(address);
    }

    // Settled, none is withdrawn; an expired address may be invited again.
    expect((await withdraw(ada, platform.id, toDecline.id)).status).toBe(404);
    expect((await withdraw(ada, platform.id, toExpire.id)).status).toBe(404);
    await invited(ada, platform.id, expiring);
  });

  test("is withdrawn by an owner or an admin of its Workspace only", async () => {
    const ada = await owner();
    const platform = await team(ada);
    const member = await owner();
    await seed.joinWorkspace(member, platform.id, "member");
    const sent = await invited(ada, platform.id, freshMailbox());
    const refused = await withdraw(member, platform.id, sent.id);
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("workspace_role_required");
    const other = await owner();
    const otherTeam = await team(other);
    const foreign = await withdraw(other, otherTeam.id, sent.id);
    expect(foreign.status).toBe(404);
    expect(await apiError(foreign)).toBe("invitation_not_found");
    expect((await workspace(ada, platform.id)).invitations[0]?.status).toBe("pending");
  });

  test("is deleted 30 days after it is settled", async () => {
    const adaEmail = freshMailbox();
    const ada = await owner("eu", adaEmail);
    const platform = await team(ada);
    const sent = await invited(ada, platform.id, freshMailbox());
    expect((await withdraw(ada, platform.id, sent.id)).status).toBe(200);
    await clock.advance(29 * day);
    // Her website session lasts a week: she signs in again to look.
    expect((await workspace(await owner("eu", adaEmail), platform.id)).invitations).toHaveLength(1);
    await clock.advance(2 * day);
    expect((await workspace(await owner("eu", adaEmail), platform.id)).invitations).toEqual([]);
  });
});

describe.runIf(bothRegionsOpen)("an invitee of the other Region", () => {
  test("is not invited when their account is there, and the inviter is told why", async () => {
    const ada = await owner("eu");
    const platform = await team(ada);
    const email = freshMailbox();
    await owner(secondRegion, email);
    const refused = await invite(ada, platform.id, email);
    expect(refused.status).toBe(409);
    const body = z
      .object({ code: z.string(), message: z.string(), hint: z.string() })
      .parse(await refused.json());
    expect(body.code).toBe("invitee_in_other_region");
    expect(body.message).toContain("not possible yet");
    expect(body.hint).toContain("/issues/96");
    expect(emailsTo(email).filter(({ subject }) => subject.includes("invited"))).toEqual([]);
    expect((await workspace(ada, platform.id)).invitations).toEqual([]);
  });

  test("who signed up there after the invitation sees it, is told they cannot join yet, and may decline", async () => {
    const ada = await owner("eu");
    const platform = await team(ada);
    const email = freshMailbox();
    const sent = await invited(ada, platform.id, email);
    const grace = await owner(secondRegion, email);
    const [pending] = await received(grace);
    expect(pending).toMatchObject({
      id: sent.id,
      workspace: { id: platform.id, region: "eu" },
      joinable: false,
    });
    const refused = await settle(grace, sent.id, "accept");
    expect(refused.status).toBe(409);
    const body = z
      .object({ code: z.string(), message: z.string(), hint: z.string() })
      .parse(await refused.json());
    expect(body.code).toBe("invitation_across_regions");
    expect(body.message).toContain("not possible yet");
    expect(body.hint).toContain("/issues/96");
    expect((await workspace(ada, platform.id)).members).toHaveLength(1);

    expect((await settle(grace, sent.id, "decline")).status).toBe(200);
    expect((await workspace(ada, platform.id)).invitations[0]).toMatchObject({
      status: "declined",
      email: null,
    });
  });
});

describe("the limits of invitations", () => {
  test("refuse an inviter past 20 a day, and a Workspace past 50, with rate_limited and a hint", async () => {
    // A day on, nothing that the tests before this one counted is in the window.
    await clock.advance(25 * hour);
    const ada = await owner();
    const platform = await team(ada);
    const first = await owner();
    const second = await owner();
    await seed.joinWorkspace(first, platform.id, "admin");
    await seed.joinWorkspace(second, platform.id, "admin");

    // Every attempt counts, a refused one too: nineteen invitations and one sent twice.
    const twice = freshMailbox();
    for (let index = 0; index < 19; index++) {
      expect((await invite(ada, platform.id, index === 0 ? twice : freshMailbox())).status).toBe(
        201,
      );
    }
    expect(await apiError(await invite(ada, platform.id, twice))).toBe("already_invited");
    const tooMany = await invite(ada, platform.id, freshMailbox());
    expect(tooMany.status).toBe(429);
    const body = z
      .object({ code: z.string(), message: z.string(), hint: z.string() })
      .parse(await tooMany.json());
    expect(body).toMatchObject({ code: "rate_limited" });
    expect(body.message).toContain("20 invitations in the last 24 hours");
    expect(body.hint).not.toBe("");

    // The Workspace's own limit holds across its owners and admins.
    for (let index = 0; index < 20; index++) {
      expect((await invite(first, platform.id, freshMailbox())).status).toBe(201);
    }
    for (let index = 0; index < 10; index++) {
      expect((await invite(second, platform.id, freshMailbox())).status).toBe(201);
    }
    const workspaceFull = await invite(second, platform.id, freshMailbox());
    expect(workspaceFull.status).toBe(429);
    const full = z
      .object({ code: z.string(), message: z.string() })
      .parse(await workspaceFull.json());
    expect(full.code).toBe("rate_limited");
    expect(full.message).toContain("50 invitations in the last 24 hours");
    // Refused for the Workspace's limit, an attempt spends none of the inviter's: the second admin,
    // with ten sent, still sends ten more to a Workspace of their own, after ten refusals here.
    for (let index = 0; index < 10; index++) {
      expect((await invite(second, platform.id, freshMailbox())).status).toBe(429);
    }
    const theirs = await team(second);
    for (let index = 0; index < 10; index++) {
      expect((await invite(second, theirs.id, freshMailbox())).status).toBe(201);
    }
    expect((await invite(second, theirs.id, freshMailbox())).status).toBe(429);

    // Fifty attempts, forty-nine invitations: the one sent twice counted too.
    expect((await workspace(ada, platform.id)).invitations).toHaveLength(49);

    // A day later, they may invite again.
    await clock.advance(day + hour);
    expect((await invite(ada, platform.id, freshMailbox())).status).toBe(201);
    // A hundred requests and more: longer than the default of five seconds on a busy runtime.
  }, 30_000);
});
