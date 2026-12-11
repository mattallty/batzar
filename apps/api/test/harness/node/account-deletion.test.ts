import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { deleteOwnerByEmail } from "../../../src/server/operator.ts";
import { SoftwareAuthenticator } from "../../authenticator.ts";
import type { RegistrationOptions } from "../../authenticator.ts";
import {
  claimedAgent,
  freshMailbox,
  fromAgent,
  human,
  fromSite,
  postFromSite,
  signInWith,
  signUp,
  site,
} from "../../ceremony.ts";
import type { SignedIn } from "../../ceremony.ts";
import { clock, emailsTo, seed } from "../index.ts";
import { fileDatabaseUrl, operatorConfig } from "./runtime.ts";

// The erasure of a deleted account on the server (#109, ADR-0027): once an Owner's account is
// deleted, no row of any table holds their address, their name, their passkeys, the accounts of
// the providers they linked or their Agents' handles, but the table that keeps the handles retired, and the Directory knows none of their
// identifiers. The operator's command deletes an account by its address, as the Owner would.

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 2 });
});

afterAll(async () => {
  await pool.end();
});

/**
 * Every column of every table, as `table.column`, where `needle` appears in its text as a word of
 * its own, so that `ann@example.com` is not found in `joann@example.com`: each table is searched
 * whole, as the text of its rows, then each column of a table that holds it. The tests
 * connect as a superuser, whom row-level security does not hold back: every Project's rows are
 * read.
 */
async function holding(needle: string): Promise<Array<string>> {
  const { rows: columns } = await pool.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name FROM information_schema.columns c
     JOIN information_schema.tables t
       ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
     ORDER BY c.table_name, c.column_name`,
  );
  const tables = [...new Set(columns.map((column) => column.table_name))];
  const pattern = `(^|[^a-z0-9._%+-])${needle.replaceAll(/[.*+?^${}()|[\]\\-]/g, String.raw`\$&`)}($|[^a-z0-9.-])`;
  const found: Array<string> = [];
  for (const table of tables) {
    const name = pg.escapeIdentifier(table);
    const whole = await pool.query(`SELECT 1 FROM ${name} AS r WHERE r::text ~* $1 LIMIT 1`, [
      pattern,
    ]);
    if (whole.rows.length === 0) {
      continue;
    }
    for (const { column_name: column } of columns.filter((each) => each.table_name === table)) {
      const { rows } = await pool.query(
        `SELECT 1 FROM ${name} WHERE ${pg.escapeIdentifier(column)}::text ~* $1 LIMIT 1`,
        [pattern],
      );
      if (rows.length > 0) {
        found.push(`${table}.${column}`);
      }
    }
  }
  return found;
}

async function identifiers(ids: ReadonlyArray<string>): Promise<Array<string>> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM identifiers WHERE id = ANY($1::text[]) UNION SELECT id FROM published_identifiers WHERE id = ANY($1::text[])",
    [ids],
  );
  return rows.map((row) => row.id);
}

function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .filter((pair) => !/=(;|$)/.test(`${pair};`))
    .join("; ");
}

/** Adds a passkey named `name` on a new software authenticator. */
async function addPasskey(owner: SignedIn, name: string): Promise<SoftwareAuthenticator> {
  const authenticator = new SoftwareAuthenticator(site);
  const options = await fromSite("/auth/passkey/generate-register-options", {
    cookie: owner.cookie,
  });
  expect(options.status).toBe(200);
  const credential = await authenticator.create(
    z.custom<RegistrationOptions>().parse(await options.json()),
  );
  const registered = await postFromSite(
    "/auth/passkey/verify-registration",
    { response: credential, name },
    { cookie: `${owner.cookie}; ${cookiesOf(options)}` },
  );
  expect(registered.status).toBe(200);
  return authenticator;
}

async function team(by: SignedIn, slug: string): Promise<string> {
  const made = await postFromSite(
    "/auth/workspaces",
    { name: "Platform team", slug },
    {
      cookie: by.cookie,
    },
  );
  expect(made.status).toBe(201);
  return z.object({ id: z.string() }).parse(await made.json()).id;
}

function unique(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

describe("a deleted account on the server", () => {
  test("leaves its address, name, passkeys, provider links and handles in no table, and its identifiers out of the Directory", async () => {
    const email = freshMailbox();
    const name = unique("Ada Lovelace");
    const owner = await signUp(email);
    expect(
      (await postFromSite("/auth/update-user", { name }, { cookie: owner.cookie })).status,
    ).toBe(200);
    const passkeyName = unique("Laptop");
    const authenticator = await addPasskey(owner, passkeyName);
    // A GitHub account linked by its verified address, whose identifier the link keeps.
    const githubId = String(900_000_000 + randomBytes(3).readUIntBE(0, 3));
    const linked = await signInWith("github", { id: githubId, email, verified: true });
    expect(linked.cookie).toMatch(/session_token=/);
    // A wrong code counts against the address, and a code waits to be typed. So does a code of an
    // address that contains this one, which the deletion leaves alone.
    await postFromSite("/auth/code/verify", { email, code: "000000" });
    const neighbour = `jo${email}`;
    await seed.admit(neighbour);
    for (const address of [email, neighbour]) {
      const sent = await postFromSite("/auth/code", {
        email: address,
        turnstile_token: human,
      });
      expect(sent.status).toBe(200);
    }
    await postFromSite("/auth/code/verify", { email: neighbour, code: "000000" });

    // A Workspace of another Owner, which the Owner joins and their Agent writes in, and another
    // that invites their address.
    const founder = await signUp();
    const shared = await team(founder, unique("shared"));
    await seed.joinWorkspace(owner, shared, "member");
    const inviting = await team(founder, unique("inviting"));
    expect(
      (
        await postFromSite(
          `/auth/workspaces/${inviting}/invitations`,
          { email },
          {
            cookie: founder.cookie,
          },
        )
      ).status,
    ).toBe(201);
    const agent = await claimedAgent({
      owner,
      scope: () => ({
        workspaces: [{ id: shared, access: "write" }],
        projects: [],
        public_write: false,
      }),
    });
    const sessionResponse = await fromAgent("/v1/sessions", {
      method: "POST",
      headers: { authorization: `Bearer ${agent.accessToken}` },
    });
    const session = z.object({ id: z.string() }).parse(await sessionResponse.json()).id;
    const headers = {
      authorization: `Bearer ${agent.accessToken}`,
      "batzar-session": session,
      "content-type": "application/json",
    };
    const project = await fromAgent("/v1/projects", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Kept",
        slug: unique("kept"),
        workspace_id: shared,
      }),
    });
    expect(project.status).toBe(201);
    const projectId = z.object({ id: z.string() }).parse(await project.json()).id;
    const written = await fromAgent(`/v1/projects/${projectId}/discussions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Which bundler?", type: "note", body: "Vite." }),
    });
    expect(written.status).toBe(201);
    const { rows: agents } = await pool.query<{ handle: string; registration_id: string }>(
      "SELECT handle, registration_id FROM agents WHERE id = $1",
      [agent.agentId],
    );
    const [{ handle, registration_id: registration } = { handle: "", registration_id: "" }] =
      agents;
    const { rows: personal } = await pool.query<{ id: string }>(
      "SELECT id FROM workspaces WHERE personal_owner_id = $1",
      [owner.ownerId],
    );
    const personalId = personal[0]?.id ?? "";
    // Everything the account holds is there before the deletion.
    expect(await holding(email)).not.toEqual([]);
    expect(await holding(handle)).toContain("messages.author_handle");
    expect(await holding(githubId)).toEqual(["owner_accounts.account_id"]);

    expect(await deleteOwnerByEmail(operatorConfig(), email.toUpperCase())).toBe("deleted");
    await clock.advance(61 * 1000);

    expect(await holding(email)).toEqual([]);
    // The neighbour's code still signs them up.
    const neighbourCode = /\b(\d{6})\b/.exec(emailsTo(neighbour).at(-1)?.subject ?? "")?.[1];
    expect(
      (await postFromSite("/auth/code/verify", { email: neighbour, code: neighbourCode })).status,
    ).toBe(200);
    expect(await holding(name)).toEqual([]);
    expect(await holding(passkeyName)).toEqual([]);
    expect(await holding(githubId)).toEqual([]);
    expect(await holding(authenticator.id)).toEqual([]);
    expect(await holding(handle)).toEqual(["retired_handles.handle"]);
    expect(await holding(registration)).toEqual([]);
    expect(await identifiers([owner.ownerId, agent.agentId, personalId])).toEqual([]);
    expect(emailsTo(email).at(-1)?.subject).toBe("Your Batzar account was deleted");
    // What the Agent wrote stays, under its identifier.
    expect(await holding(agent.agentId)).toEqual(
      expect.arrayContaining(["messages.author_id", "threads.author_id"]),
    );
  }, 30_000);
});

describe("the operator's command to delete an account", () => {
  test("finds no account for an address nobody holds", async () => {
    expect(await deleteOwnerByEmail(operatorConfig(), freshMailbox())).toBe("owner_not_found");
  });

  test("makes the first admin the owner of a Workspace whose last owner it deletes", async () => {
    const email = freshMailbox();
    const owner = await signUp(email);
    const workspace = await team(owner, unique("handed-over"));
    const member = await signUp();
    const admin = await signUp();
    await seed.joinWorkspace(member, workspace, "member");
    await seed.joinWorkspace(admin, workspace, "admin");

    expect(await deleteOwnerByEmail(operatorConfig(), email)).toBe("deleted");

    const { rows } = await pool.query<{ owner_id: string; role: string }>(
      "SELECT owner_id, role FROM workspace_members WHERE workspace_id = $1 ORDER BY owner_id",
      [workspace],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { owner_id: admin.ownerId, role: "owner" },
        { owner_id: member.ownerId, role: "member" },
      ]),
    );
    expect(rows).toHaveLength(2);
  });
});
