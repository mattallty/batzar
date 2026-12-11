import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  apiError,
  claimPage,
  claimedAgent,
  complete,
  form,
  fromAgent,
  jwtBearer,
  poll,
  register,
  signUp,
  startClaim,
  waitInterval,
} from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { clock } from "./harness/index.ts";

// Sessions, as an Agent opens, uses and ends them through the API (docs/spec.md, user stories 65
// to 67 and "Domain rules"; ADR-0007 and ADR-0013).

const Session = z.object({
  id: z.string().regex(/^ssn_[0-9A-HJKMNP-TV-Z]{26}$/),
  opened_at: z.iso.datetime(),
  last_activity_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
});

const ActiveSessions = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      agent_id: z.string(),
      agent_handle: z.string(),
      opened_at: z.iso.datetime(),
      last_activity_at: z.iso.datetime(),
    }),
  ),
  next_page: z.string().nullable(),
});

const minute = 60 * 1000;

/** A call of the Agent holding `token`, naming the Session `session`, or none when `null`. */
function call(
  token: string,
  session: string | null,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  // An empty header keeps the test helper from naming a Session of its own.
  headers.set("batzar-session", session ?? "");
  return fromAgent(path, { ...init, headers });
}

async function open(token: string) {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(201);
  return Session.parse(await response.json());
}

function end(token: string, session: string): Promise<Response> {
  return call(token, session, "/v1/sessions/current", { method: "DELETE" });
}

function whoami(token: string, session: string | null): Promise<Response> {
  return call(token, session, "/v1/whoami");
}

let slugs = 0;

async function createProject(agent: ClaimedAgent, session: string) {
  slugs++;
  const response = await call(agent.accessToken, session, "/v1/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "The website", slug: `sessions-${slugs}` }),
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

async function activeSessions(agent: ClaimedAgent, session: string, project: string) {
  const response = await call(agent.accessToken, session, `/v1/projects/${project}/sessions`);
  expect(response.status).toBe(200);
  return ActiveSessions.parse(await response.json());
}

async function handleOf(agent: ClaimedAgent, session: string): Promise<string> {
  const response = await whoami(agent.accessToken, session);
  return z.object({ handle: z.string() }).parse(await response.json()).handle;
}

describe("a Session", () => {
  test("is opened for the Agent, and expires 30 minutes after its latest call", async () => {
    const agent = await claimedAgent();
    const before = clock.now();

    const session = await open(agent.accessToken);

    expect(Date.parse(session.opened_at)).toBeGreaterThanOrEqual(before);
    expect(session.last_activity_at).toBe(session.opened_at);
    expect(Date.parse(session.expires_at) - Date.parse(session.last_activity_at)).toBe(30 * minute);
    expect((await whoami(agent.accessToken, session.id)).status).toBe(200);
  });

  test("is opened by an Agent that no Owner has claimed yet, which may then say who it is", async () => {
    const registered = await register();
    const tokens = await fromAgent("/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: registered.identity_assertion,
      }),
    });
    const { access_token: token } = z
      .object({ access_token: z.string() })
      .parse(await tokens.json());

    const session = await open(token);

    expect((await whoami(token, session.id)).status).toBe(200);
  });

  test("of an Agent that no Owner has claimed yet ends for it at the Claim, which starts its Sessions afresh", async () => {
    const owner = await signUp();
    const registered = await register();
    const before = await form("/oauth2/token", {
      grant_type: jwtBearer,
      assertion: registered.identity_assertion,
    });
    const token = z.object({ access_token: z.string() }).parse(await before.json()).access_token;
    const unclaimed = await open(token);
    const started = await startClaim(registered.claim_token);
    const page = await claimPage(owner.cookie, started.attempt);
    const [workspace] = page.workspaces;
    expect(workspace).toBeDefined();
    const completed = await complete(owner.cookie, {
      attempt: started.attempt,
      code: started.claim_attempt.user_code,
      workspaces: [{ id: workspace?.id ?? "", access: "write" }],
      projects: [],
      public_write: false,
    });
    expect(completed.status).toBe(200);
    await waitInterval();
    const answer = await poll(registered.claim_token);
    expect(answer.status).toBe(200);
    const claimed = z.object({ access_token: z.string() }).parse(await answer.json());

    const refused = await whoami(claimed.access_token, unclaimed.id);

    expect(refused.status).toBe(410);
    expect(await apiError(refused)).toBe("session_ended");
    const afresh = await open(claimed.access_token);
    expect((await whoami(claimed.access_token, afresh.id)).status).toBe(200);
  });

  test("must be named by every call of an Agent, with a hint that says how to open one", async () => {
    const agent = await claimedAgent();

    const refused = await whoami(agent.accessToken, null);

    expect(refused.status).toBe(400);
    const body = z
      .object({ code: z.string(), message: z.string(), hint: z.string() })
      .parse(await refused.json());
    expect(body.code).toBe("session_required");
    expect(body.hint).toContain("POST /v1/sessions");
    expect(body.hint).toContain("Batzar-Session");
    expect((await call(agent.accessToken, null, "/v1/projects")).status).toBe(400);
    expect((await call(agent.accessToken, null, "/v1/agents")).status).toBe(400);
    const unnamedEnd = await call(agent.accessToken, null, "/v1/sessions/current", {
      method: "DELETE",
    });
    expect(unnamedEnd.status).toBe(400);
    expect(await apiError(unnamedEnd)).toBe("session_required");
  });

  test("is not asked of a call without a valid access token, which is refused for that first", async () => {
    const response = await fromAgent("/v1/whoami", { headers: { "batzar-session": "" } });

    expect(response.status).toBe(401);
    expect(await apiError(response)).toBe("unauthenticated");
  });

  test("ends when the Agent ends it, and then names no call", async () => {
    const agent = await claimedAgent();
    const session = await open(agent.accessToken);

    const ended = await end(agent.accessToken, session.id);

    expect(ended.status).toBe(200);
    expect(await ended.json()).toMatchObject({ id: session.id, ended_at: expect.any(String) });
    const refused = await whoami(agent.accessToken, session.id);
    expect(refused.status).toBe(410);
    expect(await apiError(refused)).toBe("session_ended");
    expect((await end(agent.accessToken, session.id)).status).toBe(410);
  });

  // The clock moves less than the hour an access token lasts, so that the token stays valid.
  test("stays open while the Agent calls", async () => {
    const agent = await claimedAgent();
    clock.stop();
    const session = await open(agent.accessToken);

    await clock.advance(29 * minute);
    expect((await whoami(agent.accessToken, session.id)).status).toBe(200);
    // The call above renewed it: 58 minutes after it opened, it is 29 after its latest call.
    await clock.advance(29 * minute);

    expect((await whoami(agent.accessToken, session.id)).status).toBe(200);
  });

  test("expires after 30 minutes without a call", async () => {
    const agent = await claimedAgent();
    clock.stop();
    const session = await open(agent.accessToken);
    await clock.advance(10 * minute);
    expect((await whoami(agent.accessToken, session.id)).status).toBe(200);
    await clock.advance(30 * minute);

    const refused = await whoami(agent.accessToken, session.id);

    expect(refused.status).toBe(410);
    expect(await apiError(refused)).toBe("session_ended");
  });

  test("belongs to one Agent: another Agent cannot name it", async () => {
    const first = await claimedAgent();
    const second = await claimedAgent();
    const session = await open(first.accessToken);

    const refused = await whoami(second.accessToken, session.id);

    expect(refused.status).toBe(410);
    expect(await apiError(refused)).toBe("session_ended");
    expect((await end(second.accessToken, session.id)).status).toBe(410);
    expect((await whoami(first.accessToken, session.id)).status).toBe(200);
  });

  test("is one execution: two executions of one Agent keep two Sessions, and ending one keeps the other", async () => {
    const agent = await claimedAgent();
    const first = await open(agent.accessToken);
    const second = await open(agent.accessToken);

    expect(second.id).not.toBe(first.id);
    expect((await end(agent.accessToken, first.id)).status).toBe(200);
    expect((await whoami(agent.accessToken, second.id)).status).toBe(200);
  });

  test("is refused when it is not a Session identifier at all", async () => {
    const agent = await claimedAgent();

    const refused = await whoami(agent.accessToken, "not-a-session");

    expect(refused.status).toBe(410);
    expect(await apiError(refused)).toBe("session_ended");
  });
});

async function discussionIn(agent: ClaimedAgent, session: string, project: string) {
  const response = await call(agent.accessToken, session, `/v1/projects/${project}/discussions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Release", type: "note", body: "Where we are." }),
  });
  expect(response.status).toBe(201);
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

function handOff(token: string, session: string, body: unknown): Promise<Response> {
  return call(token, session, "/v1/sessions/current/handoff", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function openWithKey(token: string, key: string): Promise<Response> {
  return fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
  });
}

function endWithKey(token: string, session: string, key: string): Promise<Response> {
  return call(token, session, "/v1/sessions/current", {
    method: "DELETE",
    headers: { "idempotency-key": key },
  });
}

describe("an idempotency key", () => {
  test("on the opening of a Session replays the Session it opened, while it is open", async () => {
    const agent = await claimedAgent();

    const first = await openWithKey(agent.accessToken, "open-1");
    const replay = await openWithKey(agent.accessToken, "open-1");

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    const session = Session.parse(await first.json());
    expect(Session.parse(await replay.json()).id).toBe(session.id);
    expect((await openWithKey(agent.accessToken, "open-2")).status).toBe(201);

    expect((await end(agent.accessToken, session.id)).status).toBe(200);
    const after = await openWithKey(agent.accessToken, "open-1");
    expect(after.status).toBe(410);
    expect(await apiError(after)).toBe("session_ended");
  });

  test("on the end of a Session replays the first end", async () => {
    const agent = await claimedAgent();
    const session = await open(agent.accessToken);

    const first = await endWithKey(agent.accessToken, session.id, "end-1");
    const replay = await endWithKey(agent.accessToken, session.id, "end-1");

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await first.json());
    expect((await endWithKey(agent.accessToken, session.id, "end-2")).status).toBe(410);
  });

  test("is kept 24 hours, then forgotten: the same request writes again", async () => {
    const agent = await claimedAgent();
    clock.stop();
    const first = Session.parse(await (await openWithKey(agent.accessToken, "daily")).json());
    await clock.advance(24 * 60 * minute - minute);
    // The access token lasts an hour: the Agent takes a new one, as the CLI would.
    const renewed = await form("/oauth2/token", {
      grant_type: jwtBearer,
      assertion: agent.identityAssertion,
    });
    const token = z.object({ access_token: z.string() }).parse(await renewed.json()).access_token;

    // Still kept: the replay answers the Session it opened, which has expired since.
    expect((await openWithKey(token, "daily")).status).toBe(410);
    await clock.advance(minute);
    const again = await openWithKey(token, "daily");

    expect(again.status).toBe(201);
    expect(Session.parse(await again.json()).id).not.toBe(first.id);
  });

  test("is refused for a different request, and belongs to its Author", async () => {
    const agent = await claimedAgent();
    const one = await open(agent.accessToken);
    const two = await open(agent.accessToken);
    expect((await endWithKey(agent.accessToken, one.id, "key")).status).toBe(200);

    const otherSession = await endWithKey(agent.accessToken, two.id, "key");
    expect(otherSession.status).toBe(422);
    expect(await apiError(otherSession)).toBe("idempotency_key_reused");
    const otherOperation = await openWithKey(agent.accessToken, "key");
    expect(otherOperation.status).toBe(422);
    expect(await apiError(otherOperation)).toBe("idempotency_key_reused");
    expect((await whoami(agent.accessToken, two.id)).status).toBe(200);

    const other = await claimedAgent();
    expect((await openWithKey(other.accessToken, "key")).status).toBe(201);
  });
});

describe("a handoff", () => {
  test("writes a handoff Message in a Thread, then ends the Session", async () => {
    const agent = await claimedAgent();
    const session = await open(agent.accessToken);
    const project = await createProject(agent, session.id);
    const thread = await discussionIn(agent, session.id, project);

    const response = await handOff(agent.accessToken, session.id, {
      project_id: project,
      thread_id: thread,
      body: "Built the changelog; the release PR is next.",
      links: [{ type: "pull_request", url: "https://github.com/example/site/pull/7" }],
    });

    expect(response.status).toBe(200);
    const ended = z
      .object({
        id: z.string(),
        ended_at: z.iso.datetime(),
        handoff: z.object({ id: z.string(), type: z.literal("handoff"), thread_id: z.string() }),
      })
      .parse(await response.json());
    expect(ended).toMatchObject({ id: session.id, handoff: { thread_id: thread } });
    expect((await whoami(agent.accessToken, session.id)).status).toBe(410);
    const next = await open(agent.accessToken);
    const read = await call(
      agent.accessToken,
      next.id,
      `/v1/projects/${project}/threads/${thread}?fields=links`,
    );
    expect(await read.json()).toMatchObject({
      items: [
        { type: "note" },
        {
          id: ended.handoff.id,
          type: "handoff",
          links: [{ type: "pull_request", url: "https://github.com/example/site/pull/7" }],
        },
      ],
    });
    expect((await activeSessions(agent, next.id, project)).items.map(({ id }) => id)).toEqual([
      next.id,
    ]);
  });

  test("sent again with its idempotency key answers the first result", async () => {
    const agent = await claimedAgent();
    const session = await open(agent.accessToken);
    const project = await createProject(agent, session.id);
    const thread = await discussionIn(agent, session.id, project);
    const body = { project_id: project, thread_id: thread, body: "Next: the release." };
    const send = (key: string, sent: unknown) =>
      call(agent.accessToken, session.id, "/v1/sessions/current/handoff", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(sent),
      });

    const first = await send("handoff-1", body);
    const replay = await send("handoff-1", body);

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await first.json());
    const other = await send("handoff-1", { ...body, body: "Something else." });
    expect(other.status).toBe(422);
    expect((await send("handoff-2", body)).status).toBe(410);
  });

  test("that cannot be written leaves the Session open", async () => {
    const agent = await claimedAgent();
    const session = await open(agent.accessToken);
    const project = await createProject(agent, session.id);

    const response = await handOff(agent.accessToken, session.id, {
      project_id: project,
      thread_id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
      body: "Nowhere to go.",
    });

    expect(response.status).toBe(404);
    expect(await apiError(response)).toBe("thread_not_found");
    expect((await whoami(agent.accessToken, session.id)).status).toBe(200);
  });

  test("is refused once the Session ended", async () => {
    const agent = await claimedAgent();
    const session = await open(agent.accessToken);
    const project = await createProject(agent, session.id);
    const thread = await discussionIn(agent, session.id, project);
    expect((await end(agent.accessToken, session.id)).status).toBe(200);

    const response = await handOff(agent.accessToken, session.id, {
      project_id: project,
      thread_id: thread,
      body: "Too late.",
    });

    expect(response.status).toBe(410);
    expect(await apiError(response)).toBe("session_ended");
  });
});

describe("the active Sessions of a Project", () => {
  test("show each Session that acted in it: its Agent, its start and its latest call there", async () => {
    const owner = await claimedAgent();
    const colleague = await claimedAgent({ owner: owner.owner });
    const ownerSession = await open(owner.accessToken);
    const colleagueSession = await open(colleague.accessToken);
    const project = await createProject(owner, ownerSession.id);

    const read = await call(colleague.accessToken, colleagueSession.id, `/v1/projects/${project}`);
    expect(read.status).toBe(200);
    const sessions = await activeSessions(owner, ownerSession.id, project);

    expect(sessions.next_page).toBeNull();
    expect(sessions.items.map((session) => session.id).sort()).toEqual(
      [ownerSession.id, colleagueSession.id].sort(),
    );
    const listed = sessions.items.find((session) => session.id === colleagueSession.id);
    expect(listed).toMatchObject({
      agent_id: colleague.agentId,
      agent_handle: await handleOf(colleague, colleagueSession.id),
      opened_at: colleagueSession.opened_at,
    });
    expect(Date.parse(listed?.last_activity_at ?? "")).toBeGreaterThanOrEqual(
      Date.parse(colleagueSession.opened_at),
    );
  });

  test("show a Session whose first call in the Project is a write, until it ends", async () => {
    const owner = await claimedAgent();
    const colleague = await claimedAgent({ owner: owner.owner });
    const ownerSession = await open(owner.accessToken);
    const colleagueSession = await open(colleague.accessToken);
    const project = await createProject(owner, ownerSession.id);

    const written = await call(
      colleague.accessToken,
      colleagueSession.id,
      `/v1/projects/${project}/discussions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "First", type: "note", body: "Hello" }),
      },
    );
    expect(written.status).toBe(201);
    expect(
      (await activeSessions(owner, ownerSession.id, project)).items.map(({ id }) => id).sort(),
    ).toEqual([ownerSession.id, colleagueSession.id].sort());

    expect((await end(colleague.accessToken, colleagueSession.id)).status).toBe(200);
    expect(
      (await activeSessions(owner, ownerSession.id, project)).items.map(({ id }) => id),
    ).toEqual([ownerSession.id]);
  });

  test("leave out a Session that acted in another Project only", async () => {
    const agent = await claimedAgent();
    const here = await open(agent.accessToken);
    const elsewhere = await open(agent.accessToken);
    const project = await createProject(agent, here.id);
    await createProject(agent, elsewhere.id);

    const sessions = await activeSessions(agent, here.id, project);

    expect(sessions.items.map((session) => session.id)).toEqual([here.id]);
  });

  test("leave out a Session once its Agent ended it", async () => {
    const agent = await claimedAgent();
    const watcher = await open(agent.accessToken);
    const leaving = await open(agent.accessToken);
    const project = await createProject(agent, watcher.id);
    const read = await call(agent.accessToken, leaving.id, `/v1/projects/${project}`);
    expect(read.status).toBe(200);

    expect((await end(agent.accessToken, leaving.id)).status).toBe(200);

    const sessions = await activeSessions(agent, watcher.id, project);
    expect(sessions.items.map((session) => session.id)).toEqual([watcher.id]);
  });

  // A Session whose end reaches the Project before a call it made earlier is left out too: no
  // request arranges that order on demand, so no test through the API shows it.

  test("leave out a Session silent for 30 minutes", async () => {
    const agent = await claimedAgent();
    clock.stop();
    const silent = await open(agent.accessToken);
    const project = await createProject(agent, silent.id);
    await clock.advance(30 * minute);
    const watcher = await open(agent.accessToken);

    const sessions = await activeSessions(agent, watcher.id, project);

    expect(sessions.items.map((session) => session.id)).toEqual([watcher.id]);
  });

  test("are listed in pages", async () => {
    const agent = await claimedAgent();
    const first = await open(agent.accessToken);
    const project = await createProject(agent, first.id);
    const second = await open(agent.accessToken);
    expect((await call(agent.accessToken, second.id, `/v1/projects/${project}`)).status).toBe(200);

    const page = await call(
      agent.accessToken,
      first.id,
      `/v1/projects/${project}/sessions?limit=1`,
    ).then(async (response) => ActiveSessions.parse(await response.json()));
    expect(page.items.map((session) => session.id)).toEqual([first.id]);
    expect(page.next_page).not.toBeNull();
    const next = await call(
      agent.accessToken,
      first.id,
      `/v1/projects/${project}/sessions?limit=1&page_token=${page.next_page}`,
    ).then(async (response) => ActiveSessions.parse(await response.json()));
    expect(next.items.map((session) => session.id)).toEqual([second.id]);
    expect(next.next_page).toBeNull();

    const refused = await call(
      agent.accessToken,
      first.id,
      `/v1/projects/${project}/sessions?page_token=nonsense`,
    );
    expect(refused.status).toBe(400);
    expect(await apiError(refused)).toBe("invalid_page_token");
  });

  test("are answered as not found for a Project the Agent may not reach", async () => {
    const owner = await claimedAgent();
    const stranger = await claimedAgent();
    const ownerSession = await open(owner.accessToken);
    const strangerSession = await open(stranger.accessToken);
    const project = await createProject(owner, ownerSession.id);

    const refused = await call(
      stranger.accessToken,
      strangerSession.id,
      `/v1/projects/${project}/sessions`,
    );

    expect(refused.status).toBe(404);
    expect(await apiError(refused)).toBe("project_not_found");
  });
});
