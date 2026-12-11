import type { Pool, PoolClient } from "pg";
import type {
  AccountStore,
  AgentStore,
  ClaimStore,
  CounterStore,
  IndexedProject,
  Invitation,
  InvitationStatus,
  InvitationStore,
  InvitedRole,
  OAuthStore,
  OwnerStore,
  PasskeyStore,
  ProviderLinkStore,
  ProjectIndexStore,
  RegistrationStore,
  VerificationStore,
  WorkspaceStore,
} from "../accounts/store.ts";
import { settledInvitationDays } from "../accounts/store.ts";
import type { Agent } from "../identity/agents.ts";
import type { ClaimAttempt, ClaimStatus } from "../identity/claims.ts";
import type { Registration, RegistrationType } from "../identity/registrations.ts";
import { AgentScope } from "../identity/scope.ts";
import type { WorkspaceLimits } from "../project/store.ts";
import { accountDeletionPlan, deleteAccount, ownerWithEmail } from "./account-deletion.ts";
import { removeMember } from "./departures.ts";
import { inTransaction } from "./sql.ts";

/**
 * The account store of the server, on PostgreSQL (ADR-0022): the tables of
 * `migrations/postgres/0001_accounts.sql`. Times cross it as milliseconds since the epoch, or ISO
 * 8601 text for Better Auth's, and are `timestamptz` in the database. The time is the API's,
 * passed in, never PostgreSQL's `now()`, so that the clock of the tests moves it.
 *
 * A ceiling per Owner locks the Owner's row for the length of its transaction. Identifiers sort as
 * bytes (`COLLATE "C"`), whatever the database's collation, so that a page of a list ends where the
 * next one starts. A departure from a Workspace changes its Projects too, in the same transaction
 * (./departures.ts), and so does the deletion of an account (./account-deletion.ts).
 */
export function serverAccountStore(pool: Pool): AccountStore {
  return {
    registrations: registrations(pool),
    agents: agents(pool),
    claims: claims(pool),
    counters: counters(pool),
    owners: owners(pool),
    verifications: verifications(pool),
    passkeys: passkeys(pool),
    providerLinks: providerLinks(pool),
    oauth: oauth(pool),
    workspaces: workspaces(pool),
    invitations: invitations(pool),
    projects: projects(pool),
    authDatabase: pool,
    async answers() {
      const { rows } = await pool.query<{ answer: number }>("SELECT 1 AS answer");
      return rows[0]?.answer === 1;
    },
    async purgeExpiredSignIns(now) {
      const cutoff = new Date(now);
      await inTransaction(pool, async (client) => {
        await client.query("DELETE FROM verifications WHERE expires_at < $1", [cutoff]);
        await client.query("DELETE FROM owner_sessions WHERE expires_at < $1", [cutoff]);
        await client.query("DELETE FROM counters WHERE expires_at < $1", [cutoff]);
        await client.query(
          `UPDATE workspace_invitations SET status = 'expired', email = NULL, settled_at = expires_at
           WHERE status = 'pending' AND expires_at <= $1`,
          [cutoff],
        );
        await client.query(
          "DELETE FROM workspace_invitations WHERE status <> 'pending' AND settled_at < $1",
          [new Date(now - settledInvitationDays * 24 * 3600 * 1000)],
        );
      });
    },
  };
}

/** Milliseconds since the epoch, of a time PostgreSQL read. */
function ms(time: Date): number {
  return time.getTime();
}

/** Milliseconds since the epoch of a time that may be missing. */
function msOrUndefined(time: Date | null): number | undefined {
  return time === null ? undefined : time.getTime();
}

/** A time of the API, for PostgreSQL. */
function at(time: number): Date {
  return new Date(time);
}

/** Whether a query changed exactly one row. */
function one(result: { rowCount: number | null }): boolean {
  return result.rowCount === 1;
}

/** Locks an Owner's row until the transaction ends: what counts against an Owner's ceiling waits. */
async function lockOwner(client: PoolClient, ownerId: string): Promise<void> {
  // NO KEY: the rows that refer to the Owner, such as its sessions, are not held up.
  await client.query("SELECT 1 FROM owners WHERE id = $1 FOR NO KEY UPDATE", [ownerId]);
}

interface RegistrationRow {
  id: string;
  type: RegistrationType;
  status: "unclaimed" | "claimed";
  agent_id: string | null;
  claimed_at: Date | null;
  claim_token_expires_at: Date | null;
  created_at: Date;
  expires_at: Date;
}

const registrationColumns =
  "id, type, status, agent_id, claimed_at, claim_token_expires_at, created_at, expires_at";

function registrationOf(row: RegistrationRow | undefined): Registration | undefined {
  if (row === undefined) {
    return undefined;
  }
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    agentId: row.agent_id ?? undefined,
    claimedAt: msOrUndefined(row.claimed_at),
    claimTokenExpiresAt: ms(row.claim_token_expires_at ?? row.expires_at),
    createdAt: ms(row.created_at),
    expiresAt: ms(row.expires_at),
  };
}

function registrations(pool: Pool): RegistrationStore {
  return {
    async create(registration) {
      await pool.query(
        "INSERT INTO agent_registrations (id, type, status, claim_token_hash, claim_token_expires_at, created_at, expires_at, owner_email) VALUES ($1, $2, 'unclaimed', $3, $5, $4, $5, $6)",
        [
          registration.id,
          registration.type,
          registration.claimTokenHash,
          at(registration.createdAt),
          at(registration.expiresAt),
          registration.ownerEmail ?? null,
        ],
      );
    },
    async createClaimed(registration) {
      await pool.query(
        "INSERT INTO agent_registrations (id, type, status, agent_id, claimed_at, created_at, expires_at) VALUES ($1, 'oauth', 'claimed', $2, $3, $3, $4)",
        [
          registration.id,
          registration.agentId,
          at(registration.createdAt),
          at(registration.expiresAt),
        ],
      );
    },
    async find(id, now, only) {
      const claimed = only === "claimed" ? " AND status = 'claimed'" : "";
      const { rows } = await pool.query<RegistrationRow>(
        `SELECT ${registrationColumns} FROM agent_registrations WHERE id = $1 AND expires_at > $2${claimed}`,
        [id, at(now)],
      );
      return registrationOf(rows[0]);
    },
    async authenticating(id, jti, now, sessionId) {
      const { rows } = await pool.query<AuthenticatingRow>(
        `SELECT ${registrationColumns
          .split(", ")
          .map((column) => `r.${column}`)
          .join(", ")},
           ${agentColumns
             .split(", ")
             .map((column) => `a.${column} AS a_${column}`)
             .join(", ")},
           s.id AS session_id, s.opened_at AS session_opened_at,
           s.last_activity_at AS session_last_activity_at
         FROM agent_registrations r
         LEFT JOIN agents a ON a.id = r.agent_id
         LEFT JOIN sessions s
           ON s.id = $4 AND s.identity_id = coalesce(r.agent_id, r.id) AND s.ended_at IS NULL
         WHERE r.id = $1 AND r.expires_at > $2
           AND NOT EXISTS (SELECT 1 FROM revoked_access_tokens WHERE jti = $3)`,
        [id, at(now), jti, sessionId ?? null],
      );
      const [row] = rows;
      const registration = registrationOf(row);
      if (row === undefined || registration === undefined) {
        return undefined;
      }
      return {
        registration,
        agent:
          row.a_id === null ||
          row.a_owner_id === null ||
          row.a_handle === null ||
          row.a_created_at === null
            ? undefined
            : agentOf({
                id: row.a_id,
                owner_id: row.a_owner_id,
                handle: row.a_handle,
                scope: row.a_scope,
                registration_id: row.a_registration_id,
                created_at: row.a_created_at,
                revoked_at: row.a_revoked_at,
                identity_expires_at: row.a_identity_expires_at,
                last_active_at: row.a_last_active_at,
              }),
        session:
          row.session_id === null ||
          row.session_opened_at === null ||
          row.session_last_activity_at === null
            ? undefined
            : {
                id: row.session_id,
                openedAt: ms(row.session_opened_at),
                lastActivityAt: ms(row.session_last_activity_at),
              },
      };
    },
    async findByClaimToken(hash, now) {
      const { rows } = await pool.query<RegistrationRow>(
        `SELECT ${registrationColumns} FROM agent_registrations WHERE claim_token_hash = $1 AND expires_at > $2 AND coalesce(claim_token_expires_at, expires_at) > $2`,
        [hash, at(now)],
      );
      return registrationOf(rows[0]);
    },
    async delete(id) {
      await pool.query("DELETE FROM agent_registrations WHERE id = $1", [id]);
    },
    async revokeToken(token) {
      await pool.query(
        "INSERT INTO revoked_access_tokens (jti, registration_id, expires_at) SELECT $1, id, $3 FROM agent_registrations WHERE id = $2 ON CONFLICT (jti) DO NOTHING",
        [token.jti, token.registrationId, at(token.expiresAt)],
      );
    },
    async ownerEmailOf(id) {
      const { rows } = await pool.query<{ owner_email: string | null }>(
        "SELECT owner_email FROM agent_registrations WHERE id = $1",
        [id],
      );
      return rows[0]?.owner_email ?? undefined;
    },
    async markClaimed(id, agentId, claimedAt, expiresAt) {
      return one(
        await pool.query(
          "UPDATE agent_registrations SET status = 'claimed', agent_id = $2, claimed_at = $3, expires_at = $4, owner_email = NULL WHERE id = $1 AND status = 'unclaimed'",
          [id, agentId, at(claimedAt), at(expiresAt)],
        ),
      );
    },
    async purgeExpired(now) {
      return inTransaction(pool, async (client) => {
        await client.query(
          "DELETE FROM revoked_access_tokens WHERE expires_at <= $1 OR registration_id IN (SELECT id FROM agent_registrations WHERE expires_at <= $1)",
          [at(now)],
        );
        const deleted = await client.query(
          "DELETE FROM agent_registrations WHERE expires_at <= $1",
          [at(now)],
        );
        return deleted.rowCount ?? 0;
      });
    },
  };
}

interface AgentRow {
  id: string;
  owner_id: string;
  handle: string;
  scope: unknown;
  registration_id: string | null;
  created_at: Date;
  revoked_at: Date | null;
  identity_expires_at: Date | null;
  last_active_at: Date | null;
}

const agentColumns =
  "id, owner_id, handle, scope, registration_id, created_at, revoked_at, identity_expires_at, last_active_at";

/**
 * A row of `authenticating`: the registration's columns, the Agent's prefixed with `a_`, null
 * when it has none, and the Session's prefixed with `session_`, null when it is not open.
 */
type AuthenticatingRow = RegistrationRow & {
  [Column in keyof AgentRow as `a_${Column}`]: AgentRow[Column] | null;
} & {
  session_id: string | null;
  session_opened_at: Date | null;
  session_last_activity_at: Date | null;
};

function agentOf(row: AgentRow): Agent {
  return {
    id: row.id,
    ownerId: row.owner_id,
    handle: row.handle,
    scope: AgentScope.parse(row.scope),
    registrationId: row.registration_id ?? undefined,
    createdAt: ms(row.created_at),
    revokedAt: msOrUndefined(row.revoked_at),
    identityExpiresAt: msOrUndefined(row.identity_expires_at),
    lastActiveAt: msOrUndefined(row.last_active_at),
  };
}

function agents(pool: Pool): AgentStore {
  return {
    async find(id) {
      const { rows } = await pool.query<AgentRow>(
        `SELECT ${agentColumns} FROM agents WHERE id = $1`,
        [id],
      );
      const [row] = rows;
      return row === undefined ? undefined : agentOf(row);
    },
    async recordActivity(id, time) {
      await pool.query(
        "UPDATE agents SET last_active_at = $2 WHERE id = $1 AND (last_active_at IS NULL OR last_active_at < $2)",
        [id, at(time)],
      );
    },
    async count(ownerId) {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM agents WHERE owner_id = $1 AND revoked_at IS NULL",
        [ownerId],
      );
      return rows[0]?.n ?? 0;
    },
    async ofOwner(ownerId, after, limit) {
      const { rows } = await pool.query<AgentRow>(
        `SELECT ${agentColumns} FROM agents WHERE owner_id = $1 AND id COLLATE "C" > $2 ORDER BY id COLLATE "C" LIMIT $3`,
        [ownerId, after, limit + 1],
      );
      return rows.map(agentOf);
    },
    async create(agent, ceiling) {
      return inTransaction(pool, async (client) => {
        await lockOwner(client, agent.ownerId);
        return one(
          await client.query(
            `INSERT INTO agents (id, owner_id, handle, scope, registration_id, identity_expires_at, created_at)
             SELECT $1, $2, $3, $4::jsonb, $5, $6, $7
             WHERE (SELECT count(*) FROM agents WHERE owner_id = $2 AND revoked_at IS NULL) < $8`,
            [
              agent.id,
              agent.ownerId,
              agent.handle,
              JSON.stringify(agent.scope),
              agent.registrationId,
              at(agent.identityExpiresAt),
              at(agent.createdAt),
              ceiling,
            ],
          ),
        );
      });
    },
    async delete(id) {
      await pool.query("DELETE FROM agents WHERE id = $1", [id]);
    },
    async attach(agent, attachment) {
      return one(
        await pool.query(
          `UPDATE agents SET registration_id = $3, identity_expires_at = $4, scope = $5::jsonb
           WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL`,
          [
            agent.id,
            agent.ownerId,
            attachment.registrationId,
            at(attachment.identityExpiresAt),
            JSON.stringify(attachment.scope),
          ],
        ),
      );
    },
    async detach(agentId, attached, previous) {
      await pool.query(
        "UPDATE agents SET registration_id = $2, identity_expires_at = $3, scope = $4::jsonb WHERE id = $1 AND registration_id = $5",
        [
          agentId,
          previous.registrationId ?? null,
          previous.identityExpiresAt === undefined ? null : at(previous.identityExpiresAt),
          JSON.stringify(previous.scope),
          attached,
        ],
      );
    },
    async revoke(ownerId, agentId, time) {
      return one(
        await pool.query(
          "UPDATE agents SET revoked_at = $3 WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL",
          [agentId, ownerId, at(time)],
        ),
      );
    },
    async changeScope(ownerId, agentId, scope) {
      return one(
        await pool.query(
          "UPDATE agents SET scope = $3::jsonb WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL",
          [agentId, ownerId, JSON.stringify(scope)],
        ),
      );
    },
    async authors(ids, workspaceId) {
      const { rows } = await pool.query<{ id: string; owner_id: string; in_workspace: boolean }>(
        `WITH authors (id, owner_id) AS (
           SELECT agents.id, agents.owner_id FROM agents WHERE agents.id = ANY($1::text[])
           UNION ALL
           SELECT owners.id, owners.id FROM owners WHERE owners.id = ANY($1::text[])
         )
         SELECT authors.id, authors.owner_id, EXISTS (
           SELECT 1 FROM workspace_members
           WHERE workspace_members.workspace_id = $2
             AND workspace_members.owner_id = authors.owner_id
         ) AS in_workspace
         FROM authors`,
        [ids, workspaceId],
      );
      return rows.map((row) => ({
        id: row.id,
        ownerId: row.owner_id,
        inWorkspace: row.in_workspace,
      }));
    },
    writers: (workspaceId, projectId) => writersIn(pool, workspaceId, projectId),
  };
}

interface ClaimAttemptRow {
  id: string;
  registration_id: string;
  status: ClaimStatus;
  wrong_codes: number;
  created_at: Date;
  expires_at: Date;
}

const claimColumns = "id, registration_id, status, wrong_codes, created_at, expires_at";

function attemptOf(row: ClaimAttemptRow | undefined): ClaimAttempt | undefined {
  if (row === undefined) {
    return undefined;
  }
  return {
    id: row.id,
    registrationId: row.registration_id,
    status: row.status,
    wrongCodes: row.wrong_codes,
    createdAt: ms(row.created_at),
    expiresAt: ms(row.expires_at),
  };
}

function claims(pool: Pool): ClaimStore {
  return {
    async start(attempt) {
      await inTransaction(pool, async (client) => {
        await client.query(
          "UPDATE claim_attempts SET status = 'superseded', decided_at = $2 WHERE registration_id = $1 AND status = 'initiated'",
          [attempt.registrationId, at(attempt.createdAt)],
        );
        await client.query(
          "INSERT INTO claim_attempts (id, registration_id, link_token_hash, code_hash, status, created_at, expires_at) VALUES ($1, $2, $3, $4, 'initiated', $5, $6)",
          [
            attempt.id,
            attempt.registrationId,
            attempt.linkTokenHash,
            attempt.codeHash,
            at(attempt.createdAt),
            at(attempt.expiresAt),
          ],
        );
      });
    },
    async findByLinkToken(hash) {
      const { rows } = await pool.query<ClaimAttemptRow>(
        `SELECT ${claimColumns} FROM claim_attempts WHERE link_token_hash = $1`,
        [hash],
      );
      return attemptOf(rows[0]);
    },
    async latest(registrationId) {
      const { rows } = await pool.query<ClaimAttemptRow>(
        `SELECT ${claimColumns} FROM claim_attempts WHERE registration_id = $1 AND status <> 'superseded' ORDER BY created_at DESC, id DESC LIMIT 1`,
        [registrationId],
      );
      return attemptOf(rows[0]);
    },
    async recordPoll(id, now, notBefore) {
      return one(
        await pool.query(
          "UPDATE claim_attempts SET last_polled_at = $2 WHERE id = $1 AND (last_polled_at IS NULL OR last_polled_at <= $3)",
          [id, at(now), at(notBefore)],
        ),
      );
    },
    async codeHash(id) {
      const { rows } = await pool.query<{ code_hash: string }>(
        "SELECT code_hash FROM claim_attempts WHERE id = $1",
        [id],
      );
      return rows[0]?.code_hash;
    },
    async takeAttempt(id, ceiling) {
      return one(
        await pool.query(
          "UPDATE claim_attempts SET wrong_codes = wrong_codes + 1 WHERE id = $1 AND wrong_codes < $2",
          [id, ceiling],
        ),
      );
    },
    async giveBackAttempt(id) {
      await pool.query(
        "UPDATE claim_attempts SET wrong_codes = wrong_codes - 1 WHERE id = $1 AND wrong_codes > 0",
        [id],
      );
    },
    async decide(id, status, now) {
      return one(
        await pool.query(
          "UPDATE claim_attempts SET status = $2, decided_at = $3 WHERE id = $1 AND status = 'initiated' AND expires_at > $3",
          [id, status, at(now)],
        ),
      );
    },
    async undecide(id) {
      await pool.query(
        "UPDATE claim_attempts SET status = 'initiated', decided_at = NULL WHERE id = $1 AND status = 'completed'",
        [id],
      );
    },
  };
}

function counters(pool: Pool): CounterStore {
  return {
    async add(identifier, now, until) {
      const { rows } = await pool.query<{ value: number }>(
        `INSERT INTO counters AS counter (identifier, value, expires_at) VALUES ($1, 1, $3)
         ON CONFLICT (identifier) DO UPDATE SET
           value = CASE WHEN counter.expires_at > $2 THEN counter.value + 1 ELSE 1 END,
           expires_at = CASE WHEN counter.expires_at > $2 THEN counter.expires_at ELSE excluded.expires_at END
         RETURNING value`,
        [identifier, at(now), at(until)],
      );
      return rows[0]?.value ?? 1;
    },
    async takeBack(identifier) {
      await pool.query(
        "UPDATE counters SET value = value - 1 WHERE identifier = $1 AND value > 0",
        [identifier],
      );
    },
  };
}

function owners(pool: Pool): OwnerStore {
  return {
    deletion: (ownerId) => accountDeletionPlan(pool, ownerId),
    delete: (ownerId, now, lastOwner) => deleteAccount(pool, ownerId, now, lastOwner),
    idOf: (email) => ownerWithEmail(pool, email),
    async hasEmail(email) {
      return one(await pool.query("SELECT 1 FROM owners WHERE email = $1", [email]));
    },
    async nameOf(ownerId) {
      const { rows } = await pool.query<{ name: string }>("SELECT name FROM owners WHERE id = $1", [
        ownerId,
      ]);
      return rows[0]?.name;
    },
  };
}

function verifications(pool: Pool): VerificationStore {
  return {
    async find(identifier) {
      const { rows } = await pool.query<{
        id: string;
        identifier: string;
        value: string;
        expires_at: Date;
        created_at: Date;
        updated_at: Date;
      }>(
        "SELECT id, identifier, value, expires_at, created_at, updated_at FROM verifications WHERE identifier = $1 LIMIT 1",
        [identifier],
      );
      const [row] = rows;
      return row === undefined
        ? undefined
        : {
            id: row.id,
            identifier: row.identifier,
            value: row.value,
            expiresAt: row.expires_at.toISOString(),
            createdAt: row.created_at.toISOString(),
            updatedAt: row.updated_at.toISOString(),
          };
    },
    async insert(verification) {
      await pool.query(
        "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)",
        [
          verification.id,
          verification.identifier,
          verification.value,
          verification.expiresAt,
          verification.createdAt,
          verification.updatedAt,
        ],
      );
    },
    async delete(identifier) {
      await pool.query("DELETE FROM verifications WHERE identifier = $1", [identifier]);
    },
    async deleteAuthenticationChallenge(identifier) {
      await pool.query(
        `DELETE FROM verifications WHERE identifier = $1 AND value LIKE '{"type":"authentication"%'`,
        [identifier],
      );
    },
    async hold(verification, now, expiresAt) {
      return inTransaction(pool, async (client) => {
        // Two holds of one identifier take turns, as D1 runs one statement at a time.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          `verification:${verification.identifier}`,
        ]);
        await client.query("DELETE FROM verifications WHERE identifier = $1 AND expires_at <= $2", [
          verification.identifier,
          at(now),
        ]);
        return one(
          await client.query(
            "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) SELECT $1, $2, $3, $4, $5, $5 WHERE NOT EXISTS (SELECT 1 FROM verifications WHERE identifier = $2)",
            [verification.id, verification.identifier, verification.value, at(expiresAt), at(now)],
          ),
        );
      });
    },
    async heldValue(identifier, now) {
      const { rows } = await pool.query<{ value: string }>(
        "SELECT value FROM verifications WHERE identifier = $1 AND expires_at > $2 LIMIT 1",
        [identifier, at(now)],
      );
      return rows[0]?.value;
    },
    async release(identifier, value) {
      await pool.query("DELETE FROM verifications WHERE identifier = $1 AND value = $2", [
        identifier,
        value,
      ]);
    },
  };
}

function passkeys(pool: Pool): PasskeyStore {
  return {
    async hasCredential(credentialId) {
      return one(
        await pool.query("SELECT 1 FROM passkeys WHERE credential_id = $1", [credentialId]),
      );
    },
    async count(ownerId) {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM passkeys WHERE owner_id = $1",
        [ownerId],
      );
      return rows[0]?.n ?? 0;
    },
    async ofOwner(ownerId) {
      const { rows } = await pool.query<{
        id: string;
        name: string | null;
        created_at: Date | null;
        last_used_at: Date | null;
      }>(
        "SELECT id, name, created_at, last_used_at FROM passkeys WHERE owner_id = $1 ORDER BY created_at NULLS FIRST, id",
        [ownerId],
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at?.toISOString() ?? null,
        lastUsedAt: row.last_used_at === null ? null : ms(row.last_used_at),
      }));
    },
    async markUsed(credentialId, time) {
      await pool.query("UPDATE passkeys SET last_used_at = $1 WHERE credential_id = $2", [
        at(time),
        credentialId,
      ]);
    },
  };
}

function providerLinks(pool: Pool): ProviderLinkStore {
  return {
    async ofOwner(ownerId, providers) {
      const { rows } = await pool.query<{ provider_id: string; created_at: Date }>(
        `SELECT provider_id, created_at FROM owner_accounts
         WHERE owner_id = $1 AND provider_id = ANY($2::text[])
         ORDER BY created_at, id`,
        [ownerId, providers],
      );
      return rows.map((row) => ({
        providerId: row.provider_id,
        linkedAt: row.created_at.toISOString(),
      }));
    },
    async unlink(ownerId, providerId) {
      // Every account of that provider: two of its accounts may share the Owner's address.
      const { rowCount } = await pool.query(
        "DELETE FROM owner_accounts WHERE owner_id = $1 AND provider_id = $2",
        [ownerId, providerId],
      );
      return (rowCount ?? 0) > 0;
    },
  };
}

function oauth(pool: Pool): OAuthStore {
  return {
    async client(clientId) {
      const { rows } = await pool.query<{
        client_id: string;
        name: string | null;
        uri: string | null;
        icon: string | null;
      }>(
        "SELECT client_id, name, uri, icon FROM oauth_clients WHERE client_id = $1 AND disabled IS NOT TRUE",
        [clientId],
      );
      const [row] = rows;
      return row === undefined
        ? undefined
        : { clientId: row.client_id, name: row.name, uri: row.uri, icon: row.icon };
    },
  };
}

/** Whether a write failed on the uniqueness of the Workspaces' slugs. */
function slugTaken(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === "workspaces_slug_key"
  );
}

interface WorkspaceLimitRow {
  writes_per_agent: number | null;
  writes_per_owner: number | null;
  lease_timeout_minutes: number | null;
  limits_version: number;
}

function limitsOf(row: WorkspaceLimitRow): WorkspaceLimits {
  return {
    limits: {
      writesPerAgent: row.writes_per_agent ?? undefined,
      writesPerOwner: row.writes_per_owner ?? undefined,
      leaseTimeoutMinutes: row.lease_timeout_minutes ?? undefined,
    },
    version: row.limits_version,
  };
}

/** The column of each limit a Workspace tunes. */
const limitColumns = {
  writesPerAgent: "writes_per_agent",
  writesPerOwner: "writes_per_owner",
  leaseTimeoutMinutes: "lease_timeout_minutes",
} as const;

function workspaces(pool: Pool): WorkspaceStore {
  return {
    remove: (workspaceId, actorId, memberId, now) =>
      removeMember(pool, workspaceId, actorId, memberId, now),
    async personal(ownerId) {
      const { rows } = await pool.query<{ id: string; slug: string; name: string }>(
        "SELECT id, slug, name FROM workspaces WHERE personal_owner_id = $1",
        [ownerId],
      );
      return rows[0];
    },
    async createPersonal(workspace, ownerId, memberId, now) {
      await inTransaction(pool, async (client) => {
        await client.query(
          "INSERT INTO workspaces (id, name, slug, created_at, metadata, personal_owner_id) VALUES ($1, $2, $3, $4, $5, $6)",
          [
            workspace.id,
            workspace.name,
            workspace.slug,
            at(now),
            JSON.stringify({ personal: true }),
            ownerId,
          ],
        );
        await client.query(
          "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES ($1, $2, $3, 'owner', $4)",
          [memberId, workspace.id, ownerId, at(now)],
        );
      });
    },
    async find(id) {
      const { rows } = await pool.query<{ id: string; slug: string; name: string }>(
        "SELECT id, slug, name FROM workspaces WHERE id = $1",
        [id],
      );
      return rows[0];
    },
    async setSlug(id, slug) {
      await pool.query("UPDATE workspaces SET slug = $1 WHERE id = $2", [slug, id]);
    },
    async ofOwner(ownerId) {
      const { rows } = await pool.query<
        WorkspaceLimitRow & {
          id: string;
          slug: string;
          name: string;
          created_at: Date;
          personal_owner_id: string | null;
          role: string;
        }
      >(
        `SELECT workspaces.id AS id, slug, name, workspaces.created_at AS created_at,
                personal_owner_id, role, writes_per_agent, writes_per_owner, lease_timeout_minutes,
                limits_version
         FROM workspace_members JOIN workspaces ON workspaces.id = workspace_members.workspace_id
         WHERE workspace_members.owner_id = $1
         ORDER BY workspaces.created_at, workspaces.id`,
        [ownerId],
      );
      return rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        personal: row.personal_owner_id !== null,
        createdAt: row.created_at.toISOString(),
        role: row.role,
        limits: limitsOf(row).limits,
      }));
    },
    async membersAlongside(ownerId) {
      const { rows } = await pool.query<{
        workspace_id: string;
        owner_id: string;
        name: string;
        role: string;
        joined_at: Date;
      }>(
        `SELECT workspace_members.workspace_id AS workspace_id, owner_id, owners.name AS name,
                role, workspace_members.created_at AS joined_at
         FROM workspace_members JOIN owners ON owners.id = workspace_members.owner_id
         WHERE workspace_members.workspace_id IN (
           SELECT workspace_id FROM workspace_members WHERE owner_id = $1
         )
         ORDER BY workspace_members.created_at, workspace_members.id`,
        [ownerId],
      );
      return rows.map((row) => ({
        workspaceId: row.workspace_id,
        ownerId: row.owner_id,
        name: row.name,
        role: row.role,
        joinedAt: row.joined_at.toISOString(),
      }));
    },
    async countCreated(ownerId) {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM workspaces WHERE created_by = $1",
        [ownerId],
      );
      return rows[0]?.n ?? 0;
    },
    async create(workspace, ownerId, memberId, now, ceiling) {
      try {
        return await inTransaction(pool, async (client) => {
          await lockOwner(client, ownerId);
          const inserted = await client.query(
            `INSERT INTO workspaces (id, name, slug, created_at, created_by)
             SELECT $1, $2, $3, $4, $5
             WHERE (SELECT count(*) FROM workspaces WHERE created_by = $5) < $6`,
            [workspace.id, workspace.name, workspace.slug, at(now), ownerId, ceiling],
          );
          if (!one(inserted)) {
            return "limit_reached";
          }
          await client.query(
            "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES ($1, $2, $3, 'owner', $4)",
            [memberId, workspace.id, ownerId, at(now)],
          );
          return "created";
        });
      } catch (error) {
        if (slugTaken(error)) {
          return "slug_taken";
        }
        throw error;
      }
    },
    async roleOf(ownerId, workspaceId) {
      const { rows } = await pool.query<{ role: string }>(
        "SELECT role FROM workspace_members WHERE workspace_id = $1 AND owner_id = $2",
        [workspaceId, ownerId],
      );
      return rows[0]?.role;
    },
    async rename(changed, currentSlug, ownerId) {
      try {
        const updated = await pool.query(
          `UPDATE workspaces SET name = $1, slug = $2
           WHERE id = $3 AND slug = $4 AND EXISTS (
             SELECT 1 FROM workspace_members
             WHERE workspace_id = $3 AND owner_id = $5 AND role IN ('owner', 'admin')
           )`,
          [changed.name, changed.slug, changed.id, currentSlug, ownerId],
        );
        return one(updated) ? "renamed" : "changed_meanwhile";
      } catch (error) {
        if (slugTaken(error)) {
          return "slug_taken";
        }
        throw error;
      }
    },
    async limits(workspaceId) {
      const { rows } = await pool.query<WorkspaceLimitRow>(
        "SELECT writes_per_agent, writes_per_owner, lease_timeout_minutes, limits_version FROM workspaces WHERE id = $1",
        [workspaceId],
      );
      const [row] = rows;
      return row === undefined ? undefined : limitsOf(row);
    },
    async tune(workspaceId, ownerId, changes) {
      const { rows } = await pool.query<WorkspaceLimitRow>(
        `UPDATE workspaces SET ${[
          ...changes.map(([name], index) => `${limitColumns[name]} = $${String(index + 3)}`),
          "limits_version = limits_version + 1",
        ].join(", ")}
         WHERE id = $1 AND EXISTS (
           SELECT 1 FROM workspace_members
           WHERE workspace_id = $1 AND owner_id = $2 AND role IN ('owner', 'admin')
         )
         RETURNING writes_per_agent, writes_per_owner, lease_timeout_minutes, limits_version`,
        [workspaceId, ownerId, ...changes.map(([, value]) => value)],
      );
      const [row] = rows;
      return row === undefined ? undefined : limitsOf(row);
    },
  };
}

interface IndexRow {
  id: string;
  workspace_id: string;
  slug: string;
}

interface InvitationRow {
  id: string;
  workspace_id: string;
  workspace_name: string;
  workspace_slug: string;
  role: InvitedRole;
  status: InvitationStatus;
  email: string | null;
  inviter_id: string;
  inviter_name: string | null;
  member_id: string | null;
  created_at: Date;
  expires_at: Date;
  settled_at: Date | null;
}

/** The columns of an invitation, with the names of its Workspace and of its inviter. */
const invitationColumns = `workspace_invitations.id AS id, workspace_id, workspaces.name AS workspace_name,
  workspaces.slug AS workspace_slug, role, status, workspace_invitations.email AS email, inviter_id,
  owners.name AS inviter_name, member_id, workspace_invitations.created_at AS created_at,
  workspace_invitations.expires_at AS expires_at, settled_at
  FROM workspace_invitations
  JOIN workspaces ON workspaces.id = workspace_invitations.workspace_id
  LEFT JOIN owners ON owners.id = workspace_invitations.inviter_id`;

/** An invitation as it stands at `now`: one pending past its expiry has expired. */
function invitationOf(row: InvitationRow, now: number): Invitation {
  const lapsed = row.status === "pending" && ms(row.expires_at) <= now;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    workspaceSlug: row.workspace_slug,
    role: row.role,
    status: lapsed ? "expired" : row.status,
    email: lapsed ? undefined : (row.email ?? undefined),
    inviterId: row.inviter_id,
    inviterName: row.inviter_name ?? "",
    memberId: row.member_id ?? undefined,
    createdAt: ms(row.created_at),
    expiresAt: ms(row.expires_at),
    settledAt: lapsed ? ms(row.expires_at) : msOrUndefined(row.settled_at),
  };
}

function invitations(pool: Pool): InvitationStore {
  return {
    async create(invitation, now) {
      return inTransaction(pool, async (client) => {
        // A pending invitation past its expiry no longer holds the address.
        await client.query(
          `UPDATE workspace_invitations SET status = 'expired', email = NULL, settled_at = expires_at
           WHERE workspace_id = $1 AND email = $2 AND status = 'pending' AND expires_at <= $3`,
          [invitation.workspaceId, invitation.email, at(now)],
        );
        const member = await client.query(
          `SELECT 1 FROM workspace_members JOIN owners ON owners.id = workspace_members.owner_id
           WHERE workspace_members.workspace_id = $1 AND owners.email = $2`,
          [invitation.workspaceId, invitation.email],
        );
        if ((member.rowCount ?? 0) > 0) {
          return "already_member";
        }
        const inserted = await client.query(
          `INSERT INTO workspace_invitations
             (id, workspace_id, email, role, status, inviter_id, created_at, expires_at)
           VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7)
           ON CONFLICT (workspace_id, email) WHERE status = 'pending' DO NOTHING`,
          [
            invitation.id,
            invitation.workspaceId,
            invitation.email,
            invitation.role,
            invitation.inviterId,
            at(now),
            at(invitation.expiresAt),
          ],
        );
        return one(inserted) ? "created" : "already_invited";
      });
    },
    async find(id, now) {
      const { rows } = await pool.query<InvitationRow>(
        `SELECT ${invitationColumns} WHERE workspace_invitations.id = $1`,
        [id],
      );
      const [row] = rows;
      return row === undefined ? undefined : invitationOf(row, now);
    },
    async ofWorkspace(workspaceId, now) {
      const { rows } = await pool.query<InvitationRow>(
        `SELECT ${invitationColumns} WHERE workspace_id = $1
         ORDER BY workspace_invitations.created_at DESC, workspace_invitations.id COLLATE "C" DESC`,
        [workspaceId],
      );
      return rows.map((row) => invitationOf(row, now));
    },
    async pendingFor(email, now) {
      const { rows } = await pool.query<InvitationRow>(
        `SELECT ${invitationColumns}
         WHERE workspace_invitations.email = $1 AND status = 'pending'
           AND workspace_invitations.expires_at > $2
         ORDER BY workspace_invitations.created_at, workspace_invitations.id COLLATE "C"`,
        [email, at(now)],
      );
      return rows.map((row) => invitationOf(row, now));
    },
    async accept(id, email, ownerId, memberId, now) {
      return inTransaction(pool, async (client) => {
        const { rows } = await client.query<{ workspace_id: string; role: string }>(
          `UPDATE workspace_invitations
           SET status = 'accepted', email = NULL, settled_at = $4, member_id = $3
           WHERE id = $1 AND email = $2 AND status = 'pending' AND expires_at > $4
           RETURNING workspace_id, role`,
          [id, email, ownerId, at(now)],
        );
        const [accepted] = rows;
        if (accepted === undefined) {
          return false;
        }
        // The Workspace's row is locked, so that two acceptances by one Owner make one Member.
        await client.query("SELECT 1 FROM workspaces WHERE id = $1 FOR NO KEY UPDATE", [
          accepted.workspace_id,
        ]);
        await client.query(
          `INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at)
           SELECT $1, $2, $3, $4, $5
           WHERE NOT EXISTS (
             SELECT 1 FROM workspace_members WHERE workspace_id = $2 AND owner_id = $3
           )`,
          [memberId, accepted.workspace_id, ownerId, accepted.role, at(now)],
        );
        return true;
      });
    },
    async decline(id, email, now) {
      return one(
        await pool.query(
          `UPDATE workspace_invitations SET status = 'declined', email = NULL, settled_at = $3
           WHERE id = $1 AND email = $2 AND status = 'pending' AND expires_at > $3`,
          [id, email, at(now)],
        ),
      );
    },
    async withdraw(id, workspaceId, now) {
      return one(
        await pool.query(
          `UPDATE workspace_invitations SET status = 'withdrawn', email = NULL, settled_at = $3
           WHERE id = $1 AND workspace_id = $2 AND status = 'pending' AND expires_at > $3`,
          [id, workspaceId, at(now)],
        ),
      );
    },
  };
}

function indexedOf(row: IndexRow): IndexedProject {
  return { id: row.id, workspaceId: row.workspace_id, slug: row.slug };
}

function projects(pool: Pool): ProjectIndexStore {
  return {
    async ofOwner(ownerId, filter) {
      const { rows } = await pool.query<IndexRow>(
        `SELECT id, workspace_id, slug FROM projects
         WHERE EXISTS (
             SELECT 1 FROM workspace_members
             WHERE workspace_members.workspace_id = projects.workspace_id AND workspace_members.owner_id = $1
           )
           AND (
             $2::text[] IS NULL
             OR workspace_id = ANY($2::text[])
             OR id = ANY($3::text[])
           )
           AND id COLLATE "C" > $4
           AND ($5::text IS NULL OR id = $5)
         ORDER BY id COLLATE "C"
         LIMIT $6`,
        [
          ownerId,
          filter.scope?.workspaceIds ?? null,
          filter.scope?.projectIds ?? [],
          filter.after,
          filter.id ?? null,
          filter.limit ?? null,
        ],
      );
      return rows.map(indexedOf);
    },
    async idBySlug(workspaceId, slug) {
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM projects WHERE workspace_id = $1 AND slug = $2",
        [workspaceId, slug],
      );
      return rows[0]?.id;
    },
    async add(entry) {
      return one(
        await pool.query(
          "INSERT INTO projects (id, workspace_id, slug) VALUES ($1, $2, $3) ON CONFLICT (workspace_id, slug) DO NOTHING",
          [entry.id, entry.workspaceId, entry.slug],
        ),
      );
    },
    async remove(id) {
      await pool.query("DELETE FROM projects WHERE id = $1", [id]);
    },
    async ofWorkspace(workspaceId) {
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM projects WHERE workspace_id = $1",
        [workspaceId],
      );
      return rows.map(({ id }) => id);
    },
  };
}

/**
 * The Members of a Workspace, and the Agents of its Members, not revoked, whose scope lets them
 * write in it or in the Project `projectId`, by identifier: read with `db`, a pool or the
 * connection of a transaction, such as a Project's that re-checks its Tasks in review (#156).
 */
export async function writersIn(
  db: Pool | PoolClient,
  workspaceId: string,
  projectId: string,
): Promise<Array<{ id: string; ownerId: string }>> {
  const { rows } = await db.query<{ id: string; owner_id: string }>(
    `SELECT id, owner_id FROM (
     SELECT owner_id AS id, owner_id FROM workspace_members WHERE workspace_id = $1
     UNION
     SELECT agents.id, agents.owner_id FROM agents
     JOIN workspace_members ON workspace_members.owner_id = agents.owner_id
       AND workspace_members.workspace_id = $1
     WHERE agents.revoked_at IS NULL AND (
       EXISTS (SELECT 1 FROM jsonb_array_elements(agents.scope -> 'workspaces') AS g
         WHERE g ->> 'id' = $1 AND g ->> 'access' = 'write')
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(agents.scope -> 'projects') AS g
         WHERE g ->> 'id' = $2 AND g ->> 'access' = 'write')
     )
     ) AS writers
     ORDER BY id COLLATE "C"`,
    [workspaceId, projectId],
  );
  return rows.map((row) => ({ id: row.id, ownerId: row.owner_id }));
}
