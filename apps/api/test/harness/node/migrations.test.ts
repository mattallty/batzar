import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { migrate } from "../../../src/server/migrations.ts";
import { copyDatabase, databaseName, databaseUrl, dropDatabase } from "./database.ts";
import { inject } from "vite-plus/test";

// The migrations of the server (src/server/migrations.ts), on a database of their own copied from
// the template: each file applies once, whoever runs them and however often.

let database: string;
let pool: pg.Pool;
let directory: string;

beforeAll(async () => {
  database = databaseName("file");
  await copyDatabase(inject("templateDatabase"), database);
  pool = new pg.Pool({ connectionString: databaseUrl(database), max: 4 });
  directory = await mkdtemp(join(tmpdir(), "batzar-migrations-"));
});

afterAll(async () => {
  await pool.end();
  await dropDatabase(database);
  await rm(directory, { recursive: true, force: true });
});

/** The tables of the database and their columns, as one text to compare. */
async function schema(): Promise<string> {
  const { rows } = await pool.query<{ table_name: string; column_name: string }>(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name",
  );
  return rows.map((row) => `${row.table_name}.${row.column_name}`).join("\n");
}

describe("the migrations of the server", () => {
  test("of the repository are all applied to the template, so a second run applies none", async () => {
    expect(await migrate(pool)).toEqual([]);
  });

  test("applied twice change nothing the second time", async () => {
    // Neither file could run twice: a second run would fail on the table that exists.
    await writeFile(join(directory, "0001_notes.sql"), "CREATE TABLE notes (id text PRIMARY KEY);");
    await writeFile(
      join(directory, "0002_note_titles.sql"),
      "ALTER TABLE notes ADD COLUMN title text NOT NULL DEFAULT '';",
    );
    await writeFile(join(directory, "README.md"), "Not a migration.");

    expect(await migrate(pool, directory)).toEqual(["0001_notes.sql", "0002_note_titles.sql"]);
    const once = await schema();

    expect(await migrate(pool, directory)).toEqual([]);
    expect(await schema()).toBe(once);
  });

  test("run at once from several places, apply each file once", async () => {
    await writeFile(join(directory, "0003_tags.sql"), "CREATE TABLE tags (id text PRIMARY KEY);");

    const runs = await Promise.all([migrate(pool, directory), migrate(pool, directory)]);

    expect(runs.flat()).toEqual(["0003_tags.sql"]);
  });

  test("that fails is rolled back, with those after it left to apply", async () => {
    await writeFile(
      join(directory, "0004_broken.sql"),
      "CREATE TABLE half (id text); SELECT nothing;",
    );
    await writeFile(join(directory, "0005_after.sql"), "CREATE TABLE after_broken (id text);");

    await expect(migrate(pool, directory)).rejects.toThrow();

    const tables = await schema();
    expect(tables).not.toContain("half.");
    expect(tables).not.toContain("after_broken.");
    const { rows } = await pool.query<{ name: string }>(
      "SELECT name FROM schema_migrations ORDER BY name",
    );
    expect(rows.map((row) => row.name)).not.toContain("0004_broken.sql");
  });

  test("named otherwise stop the run before anything is applied", async () => {
    const misnamed = await mkdtemp(join(tmpdir(), "batzar-misnamed-"));
    await writeFile(join(misnamed, "0001_ok.sql"), "CREATE TABLE misnamed_ok (id text);");
    await writeFile(join(misnamed, "2_late.sql"), "CREATE TABLE misnamed_late (id text);");

    await expect(migrate(pool, misnamed)).rejects.toThrow("2_late.sql");

    expect(await schema()).not.toContain("misnamed_ok.");
    await rm(misnamed, { recursive: true, force: true });
  });
});

/** The columns of the public schema of `type`, as `table.column`. */
async function columnsOf(...types: ReadonlyArray<string>): Promise<ReadonlyArray<string>> {
  const { rows } = await pool.query<{ name: string }>(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type = ANY($1::text[]) AND table_name <> 'schema_migrations'
     ORDER BY 1`,
    [types],
  );
  return rows.map((row) => row.name);
}

describe("the tables", () => {
  test("keep every time as a timestamptz", async () => {
    const { rows } = await pool.query<{ name: string; type: string }>(
      `SELECT table_name || '.' || column_name AS name, data_type AS type
       FROM information_schema.columns
       WHERE table_schema = 'public' AND (column_name LIKE '%\\_at' OR column_name = 'hour')`,
    );
    expect(rows.length).toBeGreaterThan(40);
    expect(rows.filter((row) => row.type !== "timestamp with time zone")).toEqual([]);
  });

  test("keep their flags as booleans, and integers for counts, ranks, limits and row numbers only", async () => {
    expect(await columnsOf("boolean")).toEqual([
      "holder_items.delivered",
      "inbox_emails.enabled",
      "messages.ack_required",
      "oauth_clients.backchannel_logout_session_required",
      "oauth_clients.disabled",
      "oauth_clients.dpop_bound_access_tokens",
      "oauth_clients.enable_end_session",
      "oauth_clients.require_pkce",
      "oauth_clients.skip_consent",
      "oauth_resources.disabled",
      "oauth_resources.dpop_bound_access_tokens_required",
      "owners.email_verified",
      "passkeys.backed_up",
      "waitlist_entries.verified",
    ]);
    // A time or a flag kept as a number would appear here.
    expect(await columnsOf("smallint", "integer", "bigint")).toEqual([
      "brief_entries.place",
      "claim_attempts.wrong_codes",
      "counters.value",
      "email_budget.sent",
      "inbox_emails.delay_minutes",
      "jobs.attempts",
      "jobs.id",
      "leases.taken_position",
      "messages.position",
      "oauth_resources.access_token_ttl",
      "oauth_resources.policy_version",
      "oauth_resources.refresh_token_ttl",
      "passkeys.counter",
      "project_maintainers.rank",
      "project_records.last_position",
      "project_records.lease_timeout_minutes",
      "project_records.maintainers_position",
      "project_records.writes_per_agent",
      "project_records.writes_per_owner",
      "tasks.position",
      "tasks.priority",
      "threads.message_count",
      "threads.rank",
      "workspaces.lease_timeout_minutes",
      "workspaces.limits_version",
      "workspaces.writes_per_agent",
      "workspaces.writes_per_owner",
      "writes.id",
    ]);
  });

  test("keep an Inbox item as pointers only: identifiers, a kind and times, never content (ADR-0001)", async () => {
    const { rows } = await pool.query<{ name: string }>(
      `SELECT column_name AS name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'inbox_items' ORDER BY column_name`,
    );
    // A new column here must hold no content of a Message, a Thread or a Project.
    expect(rows.map((row) => row.name)).toEqual([
      "created_at",
      "handled_at",
      "id",
      "key",
      "kind",
      "meant_for_id",
      "message_id",
      "moved_at",
      "project_id",
      "recipient_id",
      "sender_id",
      "session_id",
      "thread_id",
    ]);
  });
});
