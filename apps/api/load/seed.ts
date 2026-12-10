import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { claimedLifetimeMs } from "../src/identity/policy.ts";
import type { AgentScope } from "../src/identity/scope.ts";
import { newId } from "../src/ids.ts";
import { defaultFollows } from "../src/project/standing-names.ts";
import { inTransaction } from "../src/server/sql.ts";
import { layoutOf, profileSchema } from "./profile.ts";
import type { Profile } from "./profile.ts";

/**
 * The generated data of a load run: Owners with their personal Workspace, and claimed Agents, each
 * with write on its Owner's Workspace. They are written straight to the database of the run, in
 * the rows that signing in and the claim ceremony write (src/owners/workspaces.ts,
 * src/identity/claim-page.ts), since the ceremony asks a person for each Agent. Everything else, the
 * Projects and their Tasks, the generator writes through the API. Never run against a database that
 * holds real data: `seed` refuses one that has an Owner already.
 */

/** One Agent of the run: identifiers only, which the generator signs its identity assertion for. */
export interface SeededAgent {
  readonly agentId: string;
  readonly registrationId: string;
}

/** One Project of the run, before the generator creates it: its Owner, its Workspace and its Agents. */
export interface SeededProject {
  readonly busy: boolean;
  readonly ownerId: string;
  readonly workspaceId: string;
  /** The slug the generator gives the Project. */
  readonly slug: string;
  readonly agents: ReadonlyArray<SeededAgent>;
}

/** What `seed` wrote: identifiers only, no secret. The generator reads it. */
export interface Manifest {
  /** The profile the data was written for, which the generator runs. */
  readonly profile: Profile;
  readonly projects: ReadonlyArray<SeededProject>;
}

/** A manifest as its file holds it. */
export const manifestSchema: z.ZodType<Manifest> = z.object({
  profile: profileSchema,
  projects: z.array(
    z.object({
      busy: z.boolean(),
      ownerId: z.string(),
      workspaceId: z.string(),
      slug: z.string(),
      agents: z.array(z.object({ agentId: z.string(), registrationId: z.string() })),
    }),
  ),
});

/** Owners written in one transaction. */
const batch = 500;

/** Writes the Owners, Workspaces and Agents of `profile`, and answers what it wrote. */
export async function seed(pool: Pool, profile: Profile, now = Date.now()): Promise<Manifest> {
  const { rows } = await pool.query<{ n: number }>("SELECT count(*)::integer AS n FROM owners");
  if ((rows[0]?.n ?? 0) > 0) {
    throw new Error(
      "The database holds Owners already: a load run seeds an empty copy of the schema only.",
    );
  }
  const projects = layoutOf(profile).projects.map((shape, index): SeededProject => {
    const ownerId = newId("own", now);
    return {
      busy: shape.busy,
      ownerId,
      workspaceId: newId("ws", now),
      slug: `load-${String(index)}`,
      agents: Array.from({ length: shape.agents }, () => ({
        agentId: newId("agt", now),
        registrationId: newId("reg", now),
      })),
    };
  });
  for (let start = 0; start < projects.length; start += batch) {
    await write(pool, projects.slice(start, start + batch), profile, now);
  }
  return { profile, projects };
}

async function write(
  pool: Pool,
  projects: ReadonlyArray<SeededProject>,
  profile: Profile,
  now: number,
): Promise<void> {
  const at = new Date(now);
  const expires = new Date(now + claimedLifetimeMs);
  const owners = projects.map((project) => project.ownerId);
  const workspaces = projects.map((project) => project.workspaceId);
  const agents = projects.flatMap((project) => project.agents.map((agent) => ({ project, agent })));
  await inTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO owners (id, name, email, email_verified, created_at, updated_at)
       SELECT id, 'Load ' || id, lower(id) || '@load.invalid', true, $2, $2 FROM unnest($1::text[]) AS id`,
      [owners, at],
    );
    await client.query(
      `INSERT INTO workspaces (id, name, slug, created_at, metadata, personal_owner_id, writes_per_owner)
       SELECT ws, 'Load', replace(lower(ws), '_', '-'), $3, '{"personal":true}', own, nullif(writes, 0)
       FROM unnest($1::text[], $2::text[], $4::integer[]) AS w (ws, own, writes)`,
      [
        workspaces,
        owners,
        at,
        projects.map((project) => (project.busy ? profile.projects.busyWritesPerOwner : 0)),
      ],
    );
    await client.query(
      `INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at)
       SELECT mem, ws, own, 'owner', $4 FROM unnest($1::text[], $2::text[], $3::text[]) AS m (mem, ws, own)`,
      [projects.map(() => newId("mem", now)), workspaces, owners, at],
    );
    await client.query(
      `INSERT INTO agent_registrations
         (id, type, status, claim_token_hash, claim_token_expires_at, agent_id, agent_region, claimed_at, created_at, expires_at)
       SELECT reg, 'anonymous', 'claimed', hash, $4, agt, 'eu', $4, $4, $5
       FROM unnest($1::text[], $2::text[], $3::text[]) AS r (reg, agt, hash)`,
      [
        agents.map(({ agent }) => agent.registrationId),
        agents.map(({ agent }) => agent.agentId),
        agents.map(() => randomBytes(32).toString("hex")),
        at,
        expires,
      ],
    );
    await client.query(
      `INSERT INTO agents (id, owner_id, handle, scope, registration_id, identity_expires_at, created_at)
       SELECT agt, own, replace(lower(agt), '_', '-'), scope::jsonb, reg, $5, $6
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS a (agt, own, scope, reg)`,
      [
        agents.map(({ agent }) => agent.agentId),
        agents.map(({ project }) => project.ownerId),
        agents.map(({ project }) => JSON.stringify(scopeOf(project.workspaceId))),
        agents.map(({ agent }) => agent.registrationId),
        expires,
        at,
      ],
    );
    // The Directory, as signing in and the Claim fill it: every identifier and its Region, and the
    // published handles and slugs, here the identifiers themselves in lower case, with a hyphen.
    const ids = [...owners, ...workspaces, ...agents.map(({ agent }) => agent.agentId)];
    await client.query(
      "INSERT INTO identifiers (id, region) SELECT id, 'eu' FROM unnest($1::text[]) AS id",
      [ids],
    );
    await client.query(
      `INSERT INTO published_identifiers (kind, value, id)
       SELECT kind, replace(lower(id), '_', '-'), id FROM unnest($1::text[], $2::text[]) AS p (kind, id)`,
      [
        [...workspaces.map(() => "workspace_slug"), ...agents.map(() => "agent_handle")],
        [...workspaces, ...agents.map(({ agent }) => agent.agentId)],
      ],
    );
  });
}

/** What an Owner lets each Agent of the run reach: write on the Owner's personal Workspace. */
function scopeOf(workspaceId: string): AgentScope {
  return {
    workspaces: [{ id: workspaceId, access: "write" }],
    projects: [],
    public_write: false,
    follows: [...defaultFollows],
  };
}
