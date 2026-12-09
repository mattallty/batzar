import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  apiError,
  Claimed,
  claimedAgent,
  claimPage,
  complete,
  form,
  fromAgent,
  fromSite,
  jwtBearer,
  oauthError,
  poll,
  postFromSite,
  register,
  signUp,
  startClaim,
  waitInterval,
  year,
} from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { clock, secondRegion, waitsFor } from "./harness/index.ts";

// The lifecycle of a claimed Agent (docs/spec.md, user stories 7 and 15 to 17; ADR-0005): its
// Owner lists their Agents, revokes one, changes one's scope, and attaches a new registration to
// one whose identity expired. Through the API, as the Agent and the website call it.

const Grant = z.object({ id: z.string(), access: z.enum(["read", "write"]) });

const OwnedAgent = z.object({
  id: z.string().regex(/^agt_[0-9A-HJKMNP-TV-Z]{26}$/),
  handle: z.string(),
  region: z.enum(["eu", "us"]),
  scope: z.object({
    workspaces: z.array(Grant),
    projects: z.array(Grant),
    public_write: z.boolean(),
  }),
  scope_description: z.string(),
  created_at: z.iso.datetime(),
  last_active_at: z.iso.datetime().nullable(),
  identity_expires_at: z.iso.datetime().nullable(),
  revoked_at: z.iso.datetime().nullable(),
});

const AgentPage = z.object({ items: z.array(OwnedAgent), next_page: z.string().nullable() });

const AgentsPage = z.object({
  agents: z.array(OwnedAgent),
  count: z.number(),
  limit: z.number(),
  workspaces: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  projects: z.array(z.unknown()),
});

function call(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return fromAgent(path, { ...init, headers });
}

async function listAgents(agent: Pick<ClaimedAgent, "accessToken">, query = "") {
  const response = await call(agent.accessToken, `/v1/agents${query}`);
  expect(response.status).toBe(200);
  return AgentPage.parse(await response.json());
}

async function agentsPage(owner: SignedIn) {
  const response = await fromSite("/auth/agents", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return AgentsPage.parse(await response.json());
}

function revoke(owner: SignedIn, agentId: string, init: { origin?: string | null } = {}) {
  return postFromSite(`/auth/agents/${agentId}/revoke`, {}, { cookie: owner.cookie, ...init });
}

function setScope(owner: SignedIn, agentId: string, scope: unknown) {
  return postFromSite(`/auth/agents/${agentId}/scope`, scope, { cookie: owner.cookie });
}

function exchange(identityAssertion: string): Promise<Response> {
  return form("/oauth2/token", { grant_type: jwtBearer, assertion: identityAssertion });
}

let slugs = 0;

function createProject(agent: Pick<ClaimedAgent, "accessToken">): Promise<Response> {
  slugs++;
  return call(agent.accessToken, "/v1/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Lifecycle", slug: `lifecycle-${slugs}`, region: "eu" }),
  });
}

/** An Owner of `region` with two claimed Agents, the first with write on their Workspace. */
async function ownerWithTwoAgents(region: "eu" | "us" = "eu") {
  const first = await claimedAgent({ region });
  const second = await claimedAgent({
    region,
    owner: first.owner,
    scope: () => ({ workspaces: [], projects: [], public_write: true }),
  });
  return { owner: first.owner, first, second };
}

/**
 * Registers anew and has the Owner of `agent` attach the new registration to it, as when its
 * identity expired. Returns the new registration's identity.
 */
async function reattach(agent: ClaimedAgent, scope?: unknown) {
  const registered = await register(secondRegion);
  const started = await startClaim(registered.claim_token);
  const page = await claimPage(agent.owner.cookie, started.attempt);
  const attached = await complete(agent.owner.cookie, {
    attempt: started.attempt,
    code: started.claim_attempt.user_code,
    handle: undefined,
    ...(scope ?? {
      workspaces: [
        {
          id: agent.workspace.id,
          access: "write",
        },
      ],
      projects: [],
      public_write: false,
    }),
    agent_id: agent.agentId,
  } as Parameters<typeof complete>[1]);
  return { registered, started, page, attached };
}

describe("the list of an Owner's Agents", () => {
  test.skipIf(waitsFor("sessions"))(
    "gives a claimed Agent its Owner's Agents with handle, scope, last activity and identity expiry",
    async () => {
      const { owner, first, second } = await ownerWithTwoAgents();
      const stranger = await claimedAgent();

      const page = await listAgents(first);
      expect(page.items.map((agent) => agent.id)).toEqual([first.agentId, second.agentId]);
      expect(page.next_page).toBeNull();
      const [mine] = page.items;
      expect(mine).toMatchObject({
        region: owner.region,
        scope: { workspaces: [{ id: first.workspace.id, access: "write" }], public_write: false },
        revoked_at: null,
      });
      expect(mine?.handle).toMatch(/^agent-/);
      expect(mine?.scope_description).toContain("read and write 1 Workspace");
      // Its identity lasts a year from the Claim.
      const expires = Date.parse(mine?.identity_expires_at ?? "");
      expect(expires).toBeGreaterThan(clock.now() + year - 60_000);
      expect(expires).toBeLessThanOrEqual(clock.now() + year);
      // This call is its last activity; the other Agent has made none.
      expect(Date.parse(mine?.last_active_at ?? "")).toBeGreaterThan(clock.now() - 60_000);
      expect(page.items[1]?.last_active_at).toBeNull();
      // Renewing its access token is activity too.
      expect((await exchange(second.identityAssertion)).status).toBe(200);
      const renewed = await listAgents(first);
      expect(renewed.items[1]?.last_active_at).not.toBeNull();
      expect(page.items.map((agent) => agent.id)).not.toContain(stranger.agentId);
    },
  );

  test.skipIf(waitsFor("sessions"))("comes in pages", async () => {
    const { first, second } = await ownerWithTwoAgents();
    const one = await listAgents(first, "?limit=1");
    expect(one.items.map((agent) => agent.id)).toEqual([first.agentId]);
    expect(one.next_page).not.toBeNull();
    const two = await listAgents(first, `?limit=1&page_token=${one.next_page}`);
    expect(two.items.map((agent) => agent.id)).toEqual([second.agentId]);
    expect(two.next_page).toBeNull();
    const refused = await call(first.accessToken, "/v1/agents?page_token=nonsense");
    expect(refused.status).toBe(400);
    expect(await apiError(refused)).toBe("invalid_page_token");
  });

  test.skipIf(waitsFor("sessions"))(
    "is refused to an Agent that no Owner has claimed",
    async () => {
      const registered = await register();
      const token = await exchange(registered.identity_assertion);
      const { access_token: accessToken } = z
        .object({ access_token: z.string() })
        .parse(await token.json());
      const response = await call(accessToken, "/v1/agents");
      expect(response.status).toBe(403);
      expect(await apiError(response)).toBe("not_claimed");
    },
  );

  test("is shown to the signed-in Owner on the website, with what to choose a scope from", async () => {
    const { owner, first, second } = await ownerWithTwoAgents(secondRegion);
    const page = await agentsPage(owner);
    expect(page.agents.map((agent) => agent.id)).toEqual([first.agentId, second.agentId]);
    expect(page.count).toBe(2);
    expect(page.limit).toBe(25);
    expect(page.workspaces.map((workspace) => workspace.id)).toEqual([first.workspace.id]);

    const anonymous = await fromSite("/auth/agents");
    expect(anonymous.status).toBe(401);
    expect(await apiError(anonymous)).toBe("not_signed_in");
  });
});

describe("revoking an Agent", () => {
  test.skipIf(waitsFor("sessions"))(
    "stops its access token and its identity assertion at once, with an error that says so",
    async () => {
      const { owner, first, second } = await ownerWithTwoAgents();
      expect((await call(first.accessToken, "/v1/whoami")).status).toBe(200);

      const revoked = await revoke(owner, first.agentId);
      expect(revoked.status).toBe(200);

      const next = await call(first.accessToken, "/v1/whoami");
      expect(next.status).toBe(401);
      expect(await apiError(next)).toBe("agent_revoked");
      expect(next.headers.get("www-authenticate")).toContain('error="invalid_token"');

      const renewal = await exchange(first.identityAssertion);
      expect(renewal.status).toBe(400);
      const error = z
        .object({ error: z.string(), error_description: z.string(), reason: z.string() })
        .parse(await renewal.json());
      expect(error.error).toBe("invalid_grant");
      expect(error.reason).toBe("revoked");
      expect(error.error_description).toContain("revoked");

      // The other Agent of the Owner works on.
      expect((await call(second.accessToken, "/v1/whoami")).status).toBe(200);
      // The revoked Agent is still listed, as revoked, and no longer counts towards the ceiling.
      const page = await agentsPage(owner);
      expect(page.agents.find((agent) => agent.id === first.agentId)?.revoked_at).not.toBeNull();
      expect(page.count).toBe(1);
    },
  );

  test.skipIf(waitsFor("sessions"))(
    "is for good, and only its Owner can do it, from the website",
    async () => {
      const { owner, first } = await ownerWithTwoAgents();
      const stranger = { ...(await signUp("eu")), region: "eu" as const };

      const notTheirs = await revoke(stranger, first.agentId);
      expect(notTheirs.status).toBe(404);
      expect(await apiError(notTheirs)).toBe("agent_not_found");

      const elsewhere = await revoke(owner, first.agentId, { origin: "https://evil.test" });
      expect(elsewhere.status).toBe(403);
      expect(await apiError(elsewhere)).toBe("forbidden_origin");
      expect((await call(first.accessToken, "/v1/whoami")).status).toBe(200);

      expect((await revoke(owner, first.agentId)).status).toBe(200);
      const again = await revoke(owner, first.agentId);
      expect(again.status).toBe(404);

      // No registration can be attached to it any more.
      const { attached } = await reattach(first);
      expect(attached.status).toBe(404);
      expect(await apiError(attached)).toBe("agent_not_found");
    },
  );
});

describe("changing an Agent's scope", () => {
  test.skipIf(waitsFor("sessions"))(
    "applies to its next call, with the access token it already holds",
    async () => {
      const { owner, first } = await ownerWithTwoAgents();
      expect((await createProject(first)).status).toBe(201);

      const changed = await setScope(owner, first.agentId, {
        workspaces: [{ id: first.workspace.id, access: "read" }],
        projects: [],
        public_write: true,
      });
      expect(changed.status).toBe(200);

      const refused = await createProject(first);
      expect(refused.status).toBe(403);
      expect(await apiError(refused)).toBe("insufficient_scope");
      const whoami = z
        .object({ scope: z.array(z.string()), grants: z.object({ public_write: z.boolean() }) })
        .parse(await (await call(first.accessToken, "/v1/whoami")).json());
      expect(whoami.scope).toEqual(["public:read", "projects:read", "public:write"]);
      expect(whoami.grants.public_write).toBe(true);
      // A token taken now carries it too.
      const renewed = Claimed.omit({ identity_assertion: true, assertion_expires: true }).parse(
        await (await exchange(first.identityAssertion)).json(),
      );
      expect(renewed.scope).toBe("public:read projects:read public:write");
    },
  );

  test("is refused for what the Owner cannot reach, for another Owner's Agent and for a revoked one", async () => {
    const { owner, first } = await ownerWithTwoAgents();
    const other = await claimedAgent();

    const foreign = await setScope(owner, first.agentId, {
      workspaces: [{ id: other.workspace.id, access: "write" }],
      projects: [],
      public_write: false,
    });
    expect(foreign.status).toBe(400);
    expect(await apiError(foreign)).toBe("invalid_scope");

    const malformed = await setScope(owner, first.agentId, { workspaces: "all" });
    expect(malformed.status).toBe(400);
    expect(await apiError(malformed)).toBe("invalid_request");

    const none = { workspaces: [], projects: [], public_write: false };
    const notTheirs = await setScope(owner, other.agentId, none);
    expect(notTheirs.status).toBe(404);

    await revoke(owner, first.agentId);
    const revoked = await setScope(owner, first.agentId, none);
    expect(revoked.status).toBe(404);
  });
});

describe("attaching a new registration to an existing Agent", () => {
  test.skipIf(waitsFor("projects"))(
    "keeps the Agent's identifier, handle and Projects, and retires its previous credential",
    async () => {
      const agent = await claimedAgent();
      const made = await createProject(agent);
      expect(made.status).toBe(201);
      const { id: projectId } = z.object({ id: z.string() }).parse(await made.json());
      const [before] = (await listAgents(agent)).items;

      const { registered, page, attached } = await reattach(agent, {
        workspaces: [{ id: agent.workspace.id, access: "read" }],
        projects: [],
        public_write: false,
      });
      // The claim page offers the Owner's Agents to attach to.
      expect(page.agents).toMatchObject({ count: 1, limit: 25 });
      expect(page.agents.items.map(({ id, handle }) => ({ id, handle }))).toEqual([
        { id: agent.agentId, handle: before?.handle },
      ]);
      expect(attached.status).toBe(200);
      expect(await attached.json()).toMatchObject({
        claimed: true,
        attached: true,
        agent_id: agent.agentId,
        handle: before?.handle,
      });

      // The new registration receives its identity, for the same Agent.
      await waitInterval();
      const answer = await poll(registered.claim_token);
      expect(answer.status).toBe(200);
      const renewed = Claimed.parse(await answer.json());
      const whoami = z
        .object({ registration_id: z.string(), agent_id: z.string(), handle: z.string() })
        .parse(await (await call(renewed.access_token, "/v1/whoami")).json());
      expect(whoami).toEqual({
        registration_id: registered.registration_id,
        agent_id: agent.agentId,
        handle: before?.handle,
      });
      // Everything linked to it stays: its Project, as reachable as the scope set now allows.
      const project = await call(renewed.access_token, `/v1/projects/${projectId}`);
      expect(project.status).toBe(200);
      expect(await project.json()).toMatchObject({ access: "read" });
      // One Agent, not two, with the new identity's expiry.
      const after = await agentsPage(agent.owner);
      expect(after.count).toBe(1);
      expect(after.agents.map((owned) => owned.id)).toEqual([agent.agentId]);
      expect(after.agents[0]?.identity_expires_at).toBe(renewed.assertion_expires);

      // The previous credential no longer works: its access token, nor its identity assertion.
      const old = await call(agent.accessToken, "/v1/whoami");
      expect(old.status).toBe(401);
      expect(await apiError(old)).toBe("invalid_token");
      const oldRenewal = await exchange(agent.identityAssertion);
      expect(oldRenewal.status).toBe(400);
      expect(await oldRenewal.json()).toMatchObject({ error: "invalid_grant", reason: "replaced" });
    },
  );

  test("is refused for another Owner's Agent, and with both a handle and an Agent", async () => {
    const agent = await claimedAgent();
    const stranger = await claimedAgent();
    const registered = await register();
    const started = await startClaim(registered.claim_token);

    const both = await complete(agent.owner.cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      handle: "both-at-once",
      agent_id: agent.agentId,
    } as Parameters<typeof complete>[1]);
    expect(both.status).toBe(400);
    expect(await apiError(both)).toBe("invalid_request");

    const notTheirs = await complete(agent.owner.cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      handle: undefined,
      agent_id: stranger.agentId,
    } as Parameters<typeof complete>[1]);
    expect(notTheirs.status).toBe(404);
    expect(await apiError(notTheirs)).toBe("agent_not_found");

    // The ceremony is still open: nothing was decided.
    expect((await claimPage(agent.owner.cookie, started.attempt)).claim.state).toBe("pending");
    expect(await poll(registered.claim_token).then(oauthError)).toBe("authorization_pending");
  });
});

// An Agent claimed before attaching existed keeps working with the one registration it had: its
// row is one an older version wrote, so the test of the store holds it
// (test/harness/workers/agents.test.ts).
