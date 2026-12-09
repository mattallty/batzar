import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { newId } from "../../../src/ids.ts";
import { serverSessions } from "../../../src/server/sessions.ts";
import type { SessionStore } from "../../../src/sessions/store.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// The Sessions of the server (src/server/sessions.ts), where what the API answers does not show
// it (test/sessions.test.ts for that): how often a call writes, and what two calls that run at
// once leave behind, which no request arranges on demand.

let pool: pg.Pool;
let store: SessionStore;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 4 });
  store = serverSessions(pool);
});

afterAll(async () => {
  await pool.end();
});

const second = 1000;
const minute = 60 * second;
const start = Date.parse("2026-12-01T09:00:00.000Z");

function identity(): string {
  return newId("agt", start);
}

async function opened(identityId: string, now = start) {
  const session = await store.open(identityId, now);
  if (session === undefined || session === "idempotency_key_reused") {
    throw new Error("No Session opened.");
  }
  return session;
}

/** The latest activity of the Session `id`, as its row holds it. */
async function recordedActivity(id: string): Promise<number | undefined> {
  const { rows } = await pool.query<{ last_activity_at: Date }>(
    "SELECT last_activity_at FROM sessions WHERE id = $1",
    [id],
  );
  return rows[0]?.last_activity_at.getTime();
}

/** Whether a connection other than `holding` waits for a lock that `holding` holds. */
async function waitsForLock(holding: pg.PoolClient): Promise<boolean> {
  const { rows } = await holding.query<{ waiting: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))) AS waiting",
  );
  return rows[0]?.waiting === true;
}

describe("a Session on the server", () => {
  test("records its latest activity at most once a minute", async () => {
    const agent = identity();
    const session = await opened(agent);

    expect((await store.touch(agent, session.id, start + 30 * second))?.lastActivityAt).toBe(start);
    expect(await recordedActivity(session.id)).toBe(start);

    await store.touch(agent, session.id, start + minute);
    expect(await recordedActivity(session.id)).toBe(start + minute);
  });

  test("ends at its deadline when found silent for 30 minutes, even if found later", async () => {
    const agent = identity();
    const session = await opened(agent);

    expect(await store.touch(agent, session.id, start + 45 * minute)).toBeUndefined();

    expect(await store.ended(agent, session.id)).toMatchObject({ endedAt: start + 30 * minute });
  });

  test("opened twice at once with one idempotency key is opened once", async () => {
    const agent = identity();
    const idempotency = { key: "together", fingerprint: "session_open" };

    const [first, again] = await Promise.all([
      store.open(agent, start, idempotency),
      store.open(agent, start, idempotency),
    ]);

    expect(first).toEqual(again);
    const { rows } = await pool.query("SELECT id FROM sessions WHERE identity_id = $1", [agent]);
    expect(rows).toHaveLength(1);
  });

  test("ended while a call records a Project lists that Project, or the call finds it ended", async () => {
    const agent = identity();
    const session = await opened(agent);
    const project = { id: newId("prj", start), region: "eu" } as const;
    // An end holds the Session's row when the call comes.
    const ending = await pool.connect();
    try {
      await ending.query("BEGIN");
      await ending.query("UPDATE sessions SET ended_at = $2, end_reason = 'ended' WHERE id = $1", [
        session.id,
        new Date(start + minute),
      ]);
      const call = store.touch(agent, session.id, start + minute, project);
      // The call waits for the end, unless it went past it.
      let settled = false;
      void call.finally(() => {
        settled = true;
      });
      while (!settled && !(await waitsForLock(ending))) {
        await sleep(10);
      }
      expect(settled).toBe(false);
      await ending.query("COMMIT");

      expect(await call).toBeUndefined();
    } finally {
      ending.release();
    }
    const { rows } = await pool.query("SELECT 1 FROM session_projects WHERE session_id = $1", [
      session.id,
    ]);
    expect(rows).toHaveLength(0);
  });

  test("ended after a call recorded a Project tells that Project", async () => {
    const agent = identity();
    const session = await opened(agent);
    const project = { id: newId("prj", start), region: "eu" } as const;

    await store.touch(agent, session.id, start + second, project);
    const ended = await store.end(agent, session.id, start + 2 * second);

    expect(ended).toMatchObject({ id: session.id, projects: [project] });
  });

  test("ended twice at once with one idempotency key is ended once, and both answer that end", async () => {
    const agent = identity();
    const session = await opened(agent);
    const idempotency = { key: "leaving", fingerprint: "session_end" };

    const [first, again] = await Promise.all([
      store.end(agent, session.id, start + second, idempotency),
      store.end(agent, session.id, start + 2 * second, idempotency),
    ]);

    expect(first).toEqual(again);
    expect(first).toMatchObject({ id: session.id });
  });

  test("called twice at once on its deadline answers both calls alike", async () => {
    const agent = identity();
    const session = await opened(agent);

    // Whichever runs first decides: the call in time keeps it open, the one on the deadline ends it.
    const [inTime, onTheDeadline] = await Promise.all([
      store.touch(agent, session.id, start + 30 * minute - second),
      store.touch(agent, session.id, start + 30 * minute),
    ]);

    const ended = await store.ended(agent, session.id);
    expect(inTime === undefined).toBe(ended !== undefined);
    expect(onTheDeadline === undefined).toBe(ended !== undefined);
  });
});
