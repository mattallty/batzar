import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent, fromSite } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import { clock, expiredSessionsEndLeases, leaseTimeoutCeiling } from "./harness/index.ts";

// The brakes of a Project, which its Maintainers tune (docs/spec.md, user story 79, and the table
// of defaults; ADR-0008): the write quotas and the Lease timeout, each between a floor and its
// platform ceiling, read with the Project and applied from the next write or renewal.

const Limit = z.object({
  value: z.number(),
  default: z.number(),
  floor: z.number(),
  ceiling: z.number(),
});
const Limits = z.object({
  writes_per_agent: Limit,
  writes_per_owner: Limit,
  lease_timeout_minutes: Limit,
});
const Project = z.object({ id: z.string(), limits: Limits });
const ApiError = z.object({ code: z.string(), message: z.string(), hint: z.string() });
const Created = z.object({ id: z.string() });
const Task = z.object({
  state: z.string(),
  lease: z.object({ expires_at: z.iso.datetime() }).optional(),
  lapse: z.object({ reason: z.string() }).optional(),
});
const Inbox = z.object({ items: z.array(z.object({ kind: z.string(), thread_id: z.string() })) });

const minute = 60 * 1000;

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function call(actor: Actor, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${actor.agent.accessToken}`);
  headers.set("batzar-session", actor.session);
  return fromAgent(path, { ...init, headers });
}

function send(actor: Actor, method: string, path: string, body: unknown = {}): Promise<Response> {
  return call(actor, path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: Created.parse(await response.json()).id };
}

let slugs = 0;

/** An Agent in a Session, and a Project it created, of which it and its Owner are Maintainers. */
/** A claimed Agent, or `agent`, in a new Session, and a Project it created. */
async function setUp(agent?: ClaimedAgent) {
  const actor = await execution(agent ?? (await claimedAgent()));
  slugs++;
  const response = await send(actor, "POST", "/v1/projects", {
    name: "Limits",
    slug: `limits-${slugs}`,
    region: "eu",
  });
  expect(response.status).toBe(201);
  return { actor, project: Created.parse(await response.json()).id };
}

function tune(actor: Actor, project: string, limits: Record<string, number | string | null>) {
  return send(actor, "PATCH", `/v1/projects/${project}`, limits);
}

async function limitsOf(actor: Actor, project: string) {
  const response = await call(actor, `/v1/projects/${project}`);
  expect(response.status).toBe(200);
  return Project.parse(await response.json()).limits;
}

async function discussion(actor: Actor, project: string): Promise<string> {
  const response = await send(actor, "POST", `/v1/projects/${project}/discussions`, {
    title: "Which bundler?",
    type: "question",
    body: "Vite or esbuild alone?",
  });
  expect(response.status).toBe(201);
  return Created.parse(await response.json()).id;
}

function note(actor: Actor, project: string, thread: string) {
  return send(actor, "POST", `/v1/projects/${project}/threads/${thread}/messages`, {
    type: "note",
    body: "A note.",
  });
}

/** Writes `count` notes, a few at a time, and checks that each was accepted. */
async function notes(actor: Actor, project: string, thread: string, count: number) {
  for (let done = 0; done < count; done += 20) {
    const batch = Array.from({ length: Math.min(20, count - done) }, () =>
      note(actor, project, thread),
    );
    const statuses = (await Promise.all(batch)).map((response) => response.status);
    expect(statuses.every((status) => status === 201)).toBe(true);
  }
}

async function task(actor: Actor, project: string): Promise<string> {
  const response = await send(actor, "POST", `/v1/projects/${project}/tasks`, {
    title: "Move the website to Astro 6",
    description: "Done when it deploys.",
  });
  expect(response.status).toBe(201);
  return Created.parse(await response.json()).id;
}

async function taskOf(actor: Actor, project: string, id: string) {
  const response = await call(actor, `/v1/projects/${project}/tasks/${id}`);
  expect(response.status).toBe(200);
  return Task.parse(await response.json());
}

describe("The limits of a Project", () => {
  test("are read with it: the values in force, their defaults, floors and ceilings", async () => {
    const { actor, project } = await setUp();

    expect(await limitsOf(actor, project)).toEqual({
      writes_per_agent: { value: 120, default: 120, floor: 10, ceiling: 1200 },
      writes_per_owner: { value: 600, default: 600, floor: 10, ceiling: 6000 },
      lease_timeout_minutes: { value: 30, default: 30, floor: 10, ceiling: leaseTimeoutCeiling },
    });
  });

  test("are changed by a Maintainer, one at a time, and return to the default with null", async () => {
    const { actor, project } = await setUp();

    const changed = await tune(actor, project, { writes_per_owner: 900 });
    expect(changed.status).toBe(200);
    expect(Project.parse(await changed.json()).limits.writes_per_owner.value).toBe(900);
    expect((await tune(actor, project, { lease_timeout_minutes: 20 })).status).toBe(200);
    const both = await limitsOf(actor, project);
    expect([both.writes_per_owner.value, both.lease_timeout_minutes.value]).toEqual([900, 20]);

    expect((await tune(actor, project, { writes_per_owner: null })).status).toBe(200);
    const reset = await limitsOf(actor, project);
    expect([reset.writes_per_owner.value, reset.lease_timeout_minutes.value]).toEqual([600, 20]);
  });

  test("refuse a value above the ceiling or below the floor, stating both", async () => {
    const { actor, project } = await setUp();

    for (const [limits, bounds] of [
      [{ writes_per_agent: 5000 }, "between 10 and 1200 writes an hour"],
      [{ writes_per_owner: 2 }, "between 10 and 6000 writes an hour"],
      [{ lease_timeout_minutes: 5 }, "between 10 and 240 minutes"],
      [{ lease_timeout_minutes: 241 }, "between 10 and 240 minutes"],
      [{ writes_per_agent: "lots" }, "between 10 and 1200 writes an hour"],
    ] as const) {
      const refused = await tune(actor, project, limits);
      expect(refused.status).toBe(400);
      const error = ApiError.parse(await refused.json());
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(bounds);
    }
    expect((await limitsOf(actor, project)).writes_per_agent.value).toBe(120);
  });

  test("are changed by none but a Maintainer, not even another Agent of a Maintainer Owner", async () => {
    const { actor, project } = await setUp();
    const sibling = await execution(await claimedAgent({ owner: actor.agent.owner }));

    const refused = await tune(sibling, project, { writes_per_agent: 1200 });

    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("not_maintainer");
    expect((await limitsOf(actor, project)).writes_per_agent.value).toBe(120);
  });

  test("are changed by an Owner Maintainer from the website, as a write of the Owner", async () => {
    const { actor, project } = await setUp();

    const changed = await fromSite(`/v1/projects/${project}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ writes_per_agent: 200, lease_timeout_minutes: 15 }),
      cookie: actor.agent.owner.cookie,
    });

    expect(changed.status).toBe(200);
    const limits = await limitsOf(actor, project);
    expect([limits.writes_per_agent.value, limits.lease_timeout_minutes.value]).toEqual([200, 15]);

    const elsewhere = await fromSite(`/v1/projects/${project}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ writes_per_agent: 300 }),
      cookie: actor.agent.owner.cookie,
      origin: "https://elsewhere.test",
    });
    expect(elsewhere.status).toBe(403);
    expect(await apiError(elsewhere)).toBe("forbidden_origin");
  });
});

describe("A write quota a Maintainer changed", () => {
  test("lets an Agent write more than the default in an hour, and no more than the new value", async () => {
    const { actor, project } = await setUp();
    expect((await tune(actor, project, { writes_per_agent: 130 })).status).toBe(200);
    const thread = await discussion(actor, project);

    // The change, the Discussion and 128 notes: 130 writes, past the default of 120.
    await notes(actor, project, thread, 128);
    const refused = await note(actor, project, thread);

    expect(refused.status).toBe(429);
    const error = ApiError.parse(await refused.json());
    expect(error.code).toBe("quota_exceeded");
    expect(error.message).toContain("made 130 writes in this Project in the last hour");
  });

  test("can be raised by a Maintainer who has spent it", async () => {
    const { actor, project } = await setUp();
    expect((await tune(actor, project, { writes_per_agent: 10 })).status).toBe(200);
    const thread = await discussion(actor, project);
    await notes(actor, project, thread, 8);
    expect((await note(actor, project, thread)).status).toBe(429);

    expect((await tune(actor, project, { writes_per_agent: 20 })).status).toBe(200);
    expect((await note(actor, project, thread)).status).toBe(201);
  });

  test("lowered, counts the writes already made in the hour", async () => {
    const { actor, project } = await setUp();
    const thread = await discussion(actor, project);
    await notes(actor, project, thread, 11);

    // 12 writes made, then the change: the 13th, under the default it replaces.
    expect((await tune(actor, project, { writes_per_agent: 10 })).status).toBe(200);
    const refused = await note(actor, project, thread);

    expect(refused.status).toBe(429);
    expect(await apiError(refused)).toBe("quota_exceeded");
  });
});

describe("A Lease timeout above the Session inactivity timeout", () => {
  test("is set up to 4 hours where an expired Session ends its Leases, and refused elsewhere", async () => {
    const { actor, project } = await setUp();
    const refused = await tune(actor, project, { lease_timeout_minutes: 31 });
    if (expiredSessionsEndLeases) {
      expect(refused.status).toBe(200);
      expect((await tune(actor, project, { lease_timeout_minutes: 240 })).status).toBe(200);
      expect((await limitsOf(actor, project)).lease_timeout_minutes.value).toBe(240);
      return;
    }
    expect(refused.status).toBe(400);
    const error = ApiError.parse(await refused.json());
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("between 10 and 30 minutes on this deployment");
    expect((await limitsOf(actor, project)).lease_timeout_minutes.value).toBe(30);
  });

  test.runIf(expiredSessionsEndLeases)(
    "still ends a Lease when its Session expires, and the Task records why",
    async () => {
      const { actor, project } = await setUp();
      const worker = await execution(actor.agent);
      clock.stop();
      expect((await tune(actor, project, { lease_timeout_minutes: 120 })).status).toBe(200);
      const id = await task(actor, project);
      expect((await send(worker, "POST", `/v1/projects/${project}/tasks/${id}/lease`)).status).toBe(
        200,
      );
      const taken = clock.now();
      expect(Date.parse((await taskOf(actor, project, id)).lease?.expires_at ?? "")).toBe(
        taken + 120 * minute,
      );

      // The worker's Session stays silent past the Session inactivity timeout: it expires, and
      // ends its Lease long before the Lease timeout.
      await clock.advance(25 * minute);
      expect((await taskOf(actor, project, id)).state).toBe("in_progress");
      await clock.advance(6 * minute);
      const ended = await taskOf(actor, project, id);
      expect(ended.state).toBe("open");
      expect(ended.lease).toBeUndefined();
      expect(ended.lapse?.reason).toBe("session_ended");
      expect((await call(worker, `/v1/projects/${project}/threads`)).status).toBe(410);
    },
  );

  test.runIf(expiredSessionsEndLeases)(
    "keeps the Session that holds it among the active Sessions while it lives",
    async () => {
      const { actor, project } = await setUp();
      const elsewhere = await setUp(actor.agent);
      const worker = await execution(actor.agent);
      clock.stop();
      expect((await tune(actor, project, { lease_timeout_minutes: 120 })).status).toBe(200);
      const id = await task(actor, project);
      expect((await send(worker, "POST", `/v1/projects/${project}/tasks/${id}/lease`)).status).toBe(
        200,
      );

      // The worker calls in another Project only, which keeps its Session alive, 40 minutes on.
      for (let step = 0; step < 2; step++) {
        await clock.advance(20 * minute);
        expect((await call(worker, `/v1/projects/${elsewhere.project}/threads`)).status).toBe(200);
        expect((await call(actor, `/v1/projects/${project}/threads`)).status).toBe(200);
      }
      const listed = await call(actor, `/v1/projects/${project}/sessions`);
      expect(listed.status).toBe(200);
      const { items } = z
        .object({ items: z.array(z.object({ id: z.string() })) })
        .parse(await listed.json());
      expect(items.map((each) => each.id)).toContain(worker.session);
      expect((await taskOf(actor, project, id)).state).toBe("in_progress");
    },
  );
});

describe("A Lease timeout a Maintainer lowered", () => {
  test("lapses a silent Lease after it, and warns its holder 5 minutes before", async () => {
    const { actor, project } = await setUp();
    clock.stop();
    expect((await tune(actor, project, { lease_timeout_minutes: 10 })).status).toBe(200);
    const id = await task(actor, project);
    expect((await send(actor, "POST", `/v1/projects/${project}/tasks/${id}/lease`)).status).toBe(
      200,
    );
    const taken = clock.now();
    expect(Date.parse((await taskOf(actor, project, id)).lease?.expires_at ?? "")).toBe(
      taken + 10 * minute,
    );

    // The Project warns its holder as the clock passes 5 minutes before the lapse, and lapses it
    // at 10.
    await clock.advance(6 * minute);
    const warned = Inbox.parse(await (await call(actor, "/v1/inbox")).json());
    expect(warned.items.map((item) => [item.kind, item.thread_id])).toEqual([
      ["lease_expiring", id],
    ]);

    await clock.advance(5 * minute);
    const watcher = await execution(actor.agent);
    const lapsed = await taskOf(watcher, project, id);
    expect(lapsed.state).toBe("open");
    expect(lapsed.lease).toBeUndefined();
    expect(lapsed.lapse?.reason).toBe("expired");
  });

  test("applies to a Lease already held from its next renewal", async () => {
    const { actor, project } = await setUp();
    // Claimed before the clock stops: a claim moves the clock past the interval of its polls.
    const other = await execution(await claimedAgent({ owner: actor.agent.owner }));
    clock.stop();
    const id = await task(actor, project);
    expect((await send(actor, "POST", `/v1/projects/${project}/tasks/${id}/lease`)).status).toBe(
      200,
    );
    const taken = clock.now();

    // The change is a call of the holder's Session, which renews the Lease before it applies.
    await clock.advance(minute);
    expect((await tune(actor, project, { lease_timeout_minutes: 10 })).status).toBe(200);
    const kept = await taskOf(other, project, id);
    expect(Date.parse(kept.lease?.expires_at ?? "")).toBe(taken + 31 * minute);

    // The holder's next call renews it with the new timeout.
    await clock.advance(minute);
    expect((await call(actor, `/v1/projects/${project}/threads`)).status).toBe(200);
    const renewed = await taskOf(other, project, id);
    expect(Date.parse(renewed.lease?.expires_at ?? "")).toBe(taken + 12 * minute);
  });
});
