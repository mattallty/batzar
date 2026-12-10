import type { Agent } from "../identity/agents.ts";
import type { ClaimAttempt, ClaimStatus } from "../identity/claims.ts";
import type { Registration, RegistrationType } from "../identity/registrations.ts";
import { AgentScope } from "../identity/scope.ts";
import type { WorkspaceLimits } from "../project/store.ts";
import { isRegion } from "../regions.ts";
import type { Region } from "../regions.ts";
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
  OAuthClientRows,
  OAuthStore,
  OwnerStore,
  PasskeyStore,
  ProjectIndexStore,
  RegistrationStore,
  StoredRow,
  VerificationStore,
  WorkspaceStore,
} from "./store.ts";
import { settledInvitationDays } from "./store.ts";

/**
 * The account store of a Region on the Workers runtime: a D1 database in the Region's
 * jurisdiction, whose schema is `migrations/accounts`. Better Auth writes its times as ISO 8601
 * text, which sorts as time; the other tables hold milliseconds since the epoch.
 */
export function d1AccountStore(db: D1Database, region: Region): AccountStore {
  return {
    region,
    registrations: registrations(db),
    agents: agents(db),
    claims: claims(db),
    counters: counters(db),
    owners: owners(db),
    verifications: verifications(db),
    passkeys: passkeys(db),
    oauth: oauth(db),
    workspaces: workspaces(db),
    invitations: invitations(db),
    projects: projects(db),
    authDatabase: db,
    async answers() {
      const row = await db.prepare("SELECT 1 AS answer").first<{ answer: number }>();
      return row?.answer === 1;
    },
    async purgeExpiredSignIns(now) {
      const cutoff = new Date(now).toISOString();
      await db.batch([
        db.prepare("DELETE FROM verifications WHERE expires_at < ?1").bind(cutoff),
        db.prepare("DELETE FROM owner_sessions WHERE expires_at < ?1").bind(cutoff),
        db.prepare("DELETE FROM counters WHERE expires_at < ?1").bind(cutoff),
        db.prepare("DELETE FROM sign_up_claims WHERE expires_at < ?1").bind(cutoff),
        db
          .prepare(
            `UPDATE workspace_invitations SET status = 'expired', email = NULL, settled_at = expires_at
             WHERE status = 'pending' AND expires_at <= ?1`,
          )
          .bind(now),
        db
          .prepare(
            "DELETE FROM workspace_invitations WHERE status <> 'pending' AND settled_at < ?1",
          )
          .bind(now - settledInvitationDays * 24 * 3600 * 1000),
      ]);
    },
  };
}

interface RegistrationRow {
  id: string;
  type: RegistrationType;
  status: "unclaimed" | "claimed";
  agent_id: string | null;
  agent_region: string | null;
  claimed_at: number | null;
  claim_token_expires_at: number | null;
  created_at: number;
  expires_at: number;
}

const registrationColumns =
  "id, type, status, agent_id, agent_region, claimed_at, claim_token_expires_at, created_at, expires_at";

function registrationOf(row: RegistrationRow | null): Registration | undefined {
  if (row === null) {
    return undefined;
  }
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    agent:
      row.agent_id !== null && isRegion(row.agent_region)
        ? { id: row.agent_id, region: row.agent_region }
        : undefined,
    claimedAt: row.claimed_at ?? undefined,
    claimTokenExpiresAt: row.claim_token_expires_at ?? row.expires_at,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function registrations(db: D1Database): RegistrationStore {
  return {
    async create(registration) {
      await db
        .prepare(
          "INSERT INTO agent_registrations (id, type, status, claim_token_hash, claim_token_expires_at, created_at, expires_at, owner_email) VALUES (?1, ?2, 'unclaimed', ?3, ?5, ?4, ?5, ?6)",
        )
        .bind(
          registration.id,
          registration.type,
          registration.claimTokenHash,
          registration.createdAt,
          registration.expiresAt,
          registration.ownerEmail ?? null,
        )
        .run();
    },
    async createClaimed(registration) {
      await db
        .prepare(
          "INSERT INTO agent_registrations (id, type, status, agent_id, agent_region, claimed_at, created_at, expires_at) VALUES (?1, 'oauth', 'claimed', ?2, ?3, ?4, ?4, ?5)",
        )
        .bind(
          registration.id,
          registration.agent.id,
          registration.agent.region,
          registration.createdAt,
          registration.expiresAt,
        )
        .run();
    },
    async find(id, now, only) {
      const claimed = only === "claimed" ? " AND status = 'claimed'" : "";
      return registrationOf(
        await db
          .prepare(
            `SELECT ${registrationColumns} FROM agent_registrations WHERE id = ?1 AND expires_at > ?2${claimed}`,
          )
          .bind(id, now)
          .first<RegistrationRow>(),
      );
    },
    async findForToken(id, jti, now) {
      return registrationOf(
        await db
          .prepare(
            `SELECT ${registrationColumns} FROM agent_registrations WHERE id = ?1 AND expires_at > ?2 AND NOT EXISTS (SELECT 1 FROM revoked_access_tokens WHERE jti = ?3)`,
          )
          .bind(id, now, jti)
          .first<RegistrationRow>(),
      );
    },
    async findByClaimToken(hash, now) {
      return registrationOf(
        await db
          .prepare(
            `SELECT ${registrationColumns} FROM agent_registrations WHERE claim_token_hash = ?1 AND expires_at > ?2 AND coalesce(claim_token_expires_at, expires_at) > ?2`,
          )
          .bind(hash, now)
          .first<RegistrationRow>(),
      );
    },
    async delete(id) {
      await db.prepare("DELETE FROM agent_registrations WHERE id = ?1").bind(id).run();
    },
    async revokeToken(token) {
      await db
        .prepare(
          "INSERT INTO revoked_access_tokens (jti, registration_id, expires_at) SELECT ?1, id, ?3 FROM agent_registrations WHERE id = ?2 ON CONFLICT (jti) DO NOTHING",
        )
        .bind(token.jti, token.registrationId, token.expiresAt)
        .run();
    },
    async ownerEmailOf(id) {
      const row = await db
        .prepare("SELECT owner_email FROM agent_registrations WHERE id = ?1")
        .bind(id)
        .first<{ owner_email: string | null }>();
      return row?.owner_email ?? undefined;
    },
    async markClaimed(id, agent, claimedAt, expiresAt) {
      const result = await db
        .prepare(
          "UPDATE agent_registrations SET status = 'claimed', agent_id = ?2, agent_region = ?3, claimed_at = ?4, expires_at = ?5, owner_email = NULL WHERE id = ?1 AND status = 'unclaimed'",
        )
        .bind(id, agent.id, agent.region, claimedAt, expiresAt)
        .run();
      return result.meta.changes === 1;
    },
    async purgeExpired(now) {
      const [, deleted] = await db.batch([
        db
          .prepare(
            "DELETE FROM revoked_access_tokens WHERE expires_at <= ?1 OR registration_id IN (SELECT id FROM agent_registrations WHERE expires_at <= ?1)",
          )
          .bind(now),
        db.prepare("DELETE FROM agent_registrations WHERE expires_at <= ?1").bind(now),
      ]);
      return deleted?.meta.changes ?? 0;
    },
  };
}

interface AgentRow {
  id: string;
  owner_id: string;
  handle: string;
  scope: string;
  registration_id: string | null;
  created_at: number;
  revoked_at: number | null;
  identity_expires_at: number | null;
  last_active_at: number | null;
}

const agentColumns =
  "id, owner_id, handle, scope, registration_id, created_at, revoked_at, identity_expires_at, last_active_at";

function agentOf(row: AgentRow): Agent {
  return {
    id: row.id,
    ownerId: row.owner_id,
    handle: row.handle,
    scope: AgentScope.parse(JSON.parse(row.scope)),
    registrationId: row.registration_id ?? undefined,
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? undefined,
    identityExpiresAt: row.identity_expires_at ?? undefined,
    lastActiveAt: row.last_active_at ?? undefined,
  };
}

function agents(db: D1Database): AgentStore {
  return {
    async find(id) {
      const row = await db
        .prepare(`SELECT ${agentColumns} FROM agents WHERE id = ?1`)
        .bind(id)
        .first<AgentRow>();
      return row === null ? undefined : agentOf(row);
    },
    async recordActivity(id, at) {
      await db
        .prepare(
          "UPDATE agents SET last_active_at = ?2 WHERE id = ?1 AND (last_active_at IS NULL OR last_active_at < ?2)",
        )
        .bind(id, at)
        .run();
    },
    async count(ownerId) {
      const row = await db
        .prepare("SELECT count(*) AS n FROM agents WHERE owner_id = ?1 AND revoked_at IS NULL")
        .bind(ownerId)
        .first<{ n: number }>();
      return row?.n ?? 0;
    },
    async ofOwner(ownerId, after, limit) {
      const { results } = await db
        .prepare(
          `SELECT ${agentColumns} FROM agents WHERE owner_id = ?1 AND id > ?2 ORDER BY id LIMIT ?3`,
        )
        .bind(ownerId, after, limit + 1)
        .all<AgentRow>();
      return results.map(agentOf);
    },
    async create(agent, ceiling) {
      const result = await db
        .prepare(
          `INSERT INTO agents (id, owner_id, handle, scope, registration_id, identity_expires_at, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
           WHERE (SELECT count(*) FROM agents WHERE owner_id = ?2 AND revoked_at IS NULL) < ?8`,
        )
        .bind(
          agent.id,
          agent.ownerId,
          agent.handle,
          JSON.stringify(agent.scope),
          agent.registrationId,
          agent.identityExpiresAt,
          agent.createdAt,
          ceiling,
        )
        .run();
      return result.meta.changes === 1;
    },
    async delete(id) {
      await db.prepare("DELETE FROM agents WHERE id = ?1").bind(id).run();
    },
    async attach(agent, attachment) {
      const result = await db
        .prepare(
          `UPDATE agents SET registration_id = ?3, identity_expires_at = ?4, scope = ?5
           WHERE id = ?1 AND owner_id = ?2 AND revoked_at IS NULL`,
        )
        .bind(
          agent.id,
          agent.ownerId,
          attachment.registrationId,
          attachment.identityExpiresAt,
          JSON.stringify(attachment.scope),
        )
        .run();
      return result.meta.changes === 1;
    },
    async detach(agentId, attached, previous) {
      await db
        .prepare(
          "UPDATE agents SET registration_id = ?2, identity_expires_at = ?3, scope = ?4 WHERE id = ?1 AND registration_id = ?5",
        )
        .bind(
          agentId,
          previous.registrationId ?? null,
          previous.identityExpiresAt ?? null,
          JSON.stringify(previous.scope),
          attached,
        )
        .run();
    },
    async revoke(ownerId, agentId, at) {
      const result = await db
        .prepare(
          "UPDATE agents SET revoked_at = ?3 WHERE id = ?1 AND owner_id = ?2 AND revoked_at IS NULL",
        )
        .bind(agentId, ownerId, at)
        .run();
      return result.meta.changes === 1;
    },
    async changeScope(ownerId, agentId, scope) {
      const result = await db
        .prepare(
          "UPDATE agents SET scope = ?3 WHERE id = ?1 AND owner_id = ?2 AND revoked_at IS NULL",
        )
        .bind(agentId, ownerId, JSON.stringify(scope))
        .run();
      return result.meta.changes === 1;
    },
    async authors(ids, workspaceId) {
      const { results } = await db
        .prepare(
          `WITH authors (id, owner_id) AS (
             SELECT agents.id, agents.owner_id FROM agents
             WHERE agents.id IN (SELECT value FROM json_each(?1))
             UNION ALL
             SELECT owners.id, owners.id FROM owners
             WHERE owners.id IN (SELECT value FROM json_each(?1))
           )
           SELECT authors.id, authors.owner_id, EXISTS (
             SELECT 1 FROM workspace_members
             WHERE workspace_members.workspace_id = ?2
               AND workspace_members.owner_id = authors.owner_id
           ) AS in_workspace
           FROM authors`,
        )
        .bind(JSON.stringify(ids), workspaceId)
        .all<{ id: string; owner_id: string; in_workspace: number }>();
      return results.map((row) => ({
        id: row.id,
        ownerId: row.owner_id,
        inWorkspace: row.in_workspace === 1,
      }));
    },
    async writers(workspaceId, projectId) {
      const { results } = await db
        .prepare(
          `SELECT owner_id AS id, owner_id FROM workspace_members WHERE workspace_id = ?1
           UNION
           SELECT agents.id, agents.owner_id FROM agents
           JOIN workspace_members ON workspace_members.owner_id = agents.owner_id
             AND workspace_members.workspace_id = ?1
           WHERE agents.revoked_at IS NULL AND (
             EXISTS (SELECT 1 FROM json_each(agents.scope, '$.workspaces') AS g
               WHERE json_extract(g.value, '$.id') = ?1 AND json_extract(g.value, '$.access') = 'write')
             OR EXISTS (SELECT 1 FROM json_each(agents.scope, '$.projects') AS g
               WHERE json_extract(g.value, '$.id') = ?2 AND json_extract(g.value, '$.access') = 'write')
           )
           ORDER BY id`,
        )
        .bind(workspaceId, projectId)
        .all<{ id: string; owner_id: string }>();
      return results.map((row) => ({ id: row.id, ownerId: row.owner_id }));
    },
  };
}

interface ClaimAttemptRow {
  id: string;
  registration_id: string;
  status: ClaimStatus;
  wrong_codes: number;
  created_at: number;
  expires_at: number;
}

const claimColumns = "id, registration_id, status, wrong_codes, created_at, expires_at";

function attemptOf(row: ClaimAttemptRow | null): ClaimAttempt | undefined {
  if (row === null) {
    return undefined;
  }
  return {
    id: row.id,
    registrationId: row.registration_id,
    status: row.status,
    wrongCodes: row.wrong_codes,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function claims(db: D1Database): ClaimStore {
  return {
    async start(attempt) {
      await db.batch([
        db
          .prepare(
            "UPDATE claim_attempts SET status = 'superseded', decided_at = ?2 WHERE registration_id = ?1 AND status = 'initiated'",
          )
          .bind(attempt.registrationId, attempt.createdAt),
        db
          .prepare(
            "INSERT INTO claim_attempts (id, registration_id, link_token_hash, code_hash, status, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, 'initiated', ?5, ?6)",
          )
          .bind(
            attempt.id,
            attempt.registrationId,
            attempt.linkTokenHash,
            attempt.codeHash,
            attempt.createdAt,
            attempt.expiresAt,
          ),
      ]);
    },
    async findByLinkToken(hash) {
      return attemptOf(
        await db
          .prepare(`SELECT ${claimColumns} FROM claim_attempts WHERE link_token_hash = ?1`)
          .bind(hash)
          .first<ClaimAttemptRow>(),
      );
    },
    async latest(registrationId) {
      return attemptOf(
        await db
          .prepare(
            `SELECT ${claimColumns} FROM claim_attempts WHERE registration_id = ?1 AND status != 'superseded' ORDER BY created_at DESC, id DESC LIMIT 1`,
          )
          .bind(registrationId)
          .first<ClaimAttemptRow>(),
      );
    },
    async recordPoll(id, now, notBefore) {
      const result = await db
        .prepare(
          "UPDATE claim_attempts SET last_polled_at = ?2 WHERE id = ?1 AND (last_polled_at IS NULL OR last_polled_at <= ?3)",
        )
        .bind(id, now, notBefore)
        .run();
      return result.meta.changes === 1;
    },
    async codeHash(id) {
      const row = await db
        .prepare("SELECT code_hash FROM claim_attempts WHERE id = ?1")
        .bind(id)
        .first<{ code_hash: string }>();
      return row?.code_hash;
    },
    async takeAttempt(id, ceiling) {
      const result = await db
        .prepare(
          "UPDATE claim_attempts SET wrong_codes = wrong_codes + 1 WHERE id = ?1 AND wrong_codes < ?2",
        )
        .bind(id, ceiling)
        .run();
      return result.meta.changes === 1;
    },
    async giveBackAttempt(id) {
      await db
        .prepare(
          "UPDATE claim_attempts SET wrong_codes = wrong_codes - 1 WHERE id = ?1 AND wrong_codes > 0",
        )
        .bind(id)
        .run();
    },
    async decide(id, status, now) {
      const result = await db
        .prepare(
          "UPDATE claim_attempts SET status = ?2, decided_at = ?3 WHERE id = ?1 AND status = 'initiated' AND expires_at > ?3",
        )
        .bind(id, status, now)
        .run();
      return result.meta.changes === 1;
    },
    async undecide(id) {
      await db
        .prepare(
          "UPDATE claim_attempts SET status = 'initiated', decided_at = NULL WHERE id = ?1 AND status = 'completed'",
        )
        .bind(id)
        .run();
    },
  };
}

function counters(db: D1Database): CounterStore {
  return {
    async add(identifier, now, until) {
      const row = await db
        .prepare(
          `INSERT INTO counters (identifier, value, expires_at) VALUES (?1, 1, ?3)
           ON CONFLICT (identifier) DO UPDATE SET
             value = CASE WHEN expires_at > ?2 THEN value + 1 ELSE 1 END,
             expires_at = CASE WHEN expires_at > ?2 THEN expires_at ELSE excluded.expires_at END
           RETURNING value`,
        )
        .bind(identifier, new Date(now).toISOString(), new Date(until).toISOString())
        .first<{ value: number }>();
      return row?.value ?? 1;
    },
    async takeBack(identifier) {
      await db
        .prepare("UPDATE counters SET value = value - 1 WHERE identifier = ?1 AND value > 0")
        .bind(identifier)
        .run();
    },
  };
}

function owners(db: D1Database): OwnerStore {
  return {
    async hasEmail(email) {
      return (
        (await db.prepare("SELECT 1 FROM owners WHERE email = ?1").bind(email).first()) !== null
      );
    },
    async nameOf(ownerId) {
      const row = await db
        .prepare("SELECT name FROM owners WHERE id = ?1")
        .bind(ownerId)
        .first<{ name: string }>();
      return row?.name;
    },
    async claimSignUp(email, until) {
      await db
        .prepare(
          "INSERT INTO sign_up_claims (email, expires_at) VALUES (?1, ?2) ON CONFLICT (email) DO UPDATE SET expires_at = excluded.expires_at",
        )
        .bind(email, new Date(until).toISOString())
        .run();
    },
    async holdsSignUp(email, now) {
      const row = await db
        .prepare(
          "SELECT 1 FROM owners WHERE email = ?1 UNION ALL SELECT 1 FROM sign_up_claims WHERE email = ?1 AND expires_at > ?2",
        )
        .bind(email, new Date(now).toISOString())
        .first();
      return row !== null;
    },
    async releaseSignUp(email) {
      await db.prepare("DELETE FROM sign_up_claims WHERE email = ?1").bind(email).run();
    },
  };
}

function verifications(db: D1Database): VerificationStore {
  return {
    async find(identifier) {
      const row = await db
        .prepare(
          "SELECT id, identifier, value, expires_at, created_at, updated_at FROM verifications WHERE identifier = ?1",
        )
        .bind(identifier)
        .first<{
          id: string;
          identifier: string;
          value: string;
          expires_at: string;
          created_at: string;
          updated_at: string;
        }>();
      return row === null
        ? undefined
        : {
            id: row.id,
            identifier: row.identifier,
            value: row.value,
            expiresAt: row.expires_at,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
    },
    async insert(verification) {
      await db
        .prepare(
          "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )
        .bind(
          verification.id,
          verification.identifier,
          verification.value,
          verification.expiresAt,
          verification.createdAt,
          verification.updatedAt,
        )
        .run();
    },
    async delete(identifier) {
      await db.prepare("DELETE FROM verifications WHERE identifier = ?1").bind(identifier).run();
    },
    async deleteAuthenticationChallenge(identifier) {
      await db
        .prepare(
          `DELETE FROM verifications WHERE identifier = ?1 AND value LIKE '{"type":"authentication"%'`,
        )
        .bind(identifier)
        .run();
    },
    async hold(verification, now, expiresAt) {
      const at = new Date(now).toISOString();
      const [, inserted] = await db.batch([
        db
          .prepare("DELETE FROM verifications WHERE identifier = ?1 AND expires_at <= ?2")
          .bind(verification.identifier, at),
        db
          .prepare(
            "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) SELECT ?1, ?2, ?3, ?4, ?5, ?5 WHERE NOT EXISTS (SELECT 1 FROM verifications WHERE identifier = ?2)",
          )
          .bind(
            verification.id,
            verification.identifier,
            verification.value,
            new Date(expiresAt).toISOString(),
            at,
          ),
      ]);
      return (inserted?.meta.changes ?? 0) === 1;
    },
    async heldValue(identifier, now) {
      const row = await db
        .prepare("SELECT value FROM verifications WHERE identifier = ?1 AND expires_at > ?2")
        .bind(identifier, new Date(now).toISOString())
        .first<{ value: string }>();
      return row?.value;
    },
    async release(identifier, value) {
      await db
        .prepare("DELETE FROM verifications WHERE identifier = ?1 AND value = ?2")
        .bind(identifier, value)
        .run();
    },
  };
}

function passkeys(db: D1Database): PasskeyStore {
  return {
    async hasCredential(credentialId) {
      const row = await db
        .prepare("SELECT 1 FROM passkeys WHERE credential_id = ?1")
        .bind(credentialId)
        .first();
      return row !== null;
    },
    async count(ownerId) {
      const row = await db
        .prepare("SELECT count(*) AS n FROM passkeys WHERE owner_id = ?1")
        .bind(ownerId)
        .first<{ n: number }>();
      return row?.n ?? 0;
    },
    async ofOwner(ownerId) {
      const { results } = await db
        .prepare(
          "SELECT id, name, created_at, last_used_at FROM passkeys WHERE owner_id = ?1 ORDER BY created_at, id",
        )
        .bind(ownerId)
        .all<{
          id: string;
          name: string | null;
          created_at: string;
          last_used_at: number | null;
        }>();
      return results.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
      }));
    },
    async markUsed(credentialId, at) {
      await db
        .prepare("UPDATE passkeys SET last_used_at = ?1 WHERE credential_id = ?2")
        .bind(at, credentialId)
        .run();
    },
  };
}

function oauth(db: D1Database): OAuthStore {
  return {
    async client(clientId) {
      const row = await db
        .prepare(
          "SELECT client_id, name, uri, icon FROM oauth_clients WHERE client_id = ?1 AND (disabled IS NULL OR disabled = 0)",
        )
        .bind(clientId)
        .first<{
          client_id: string;
          name: string | null;
          uri: string | null;
          icon: string | null;
        }>();
      return row === null
        ? undefined
        : { clientId: row.client_id, name: row.name, uri: row.uri, icon: row.icon };
    },
    async exportClient(clientId) {
      const read = async (sql: string) =>
        (await db.prepare(sql).bind(clientId).all<StoredRow>()).results;
      return {
        clients: await read("SELECT * FROM oauth_clients WHERE client_id = ?1"),
        links: await read("SELECT * FROM oauth_client_resources WHERE client_id = ?1"),
        resources: await read(
          "SELECT * FROM oauth_resources WHERE identifier IN (SELECT resource_id FROM oauth_client_resources WHERE client_id = ?1)",
        ),
      };
    },
    async importClient(rows: OAuthClientRows) {
      const insert = (table: string, row: StoredRow) => {
        const names = Object.keys(row);
        return db
          .prepare(
            `INSERT OR IGNORE INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, at) => `?${at + 1}`).join(", ")})`,
          )
          .bind(...names.map((name) => row[name] ?? null));
      };
      await db.batch([
        ...rows.resources.map((row) => insert("oauth_resources", row)),
        ...rows.clients.map((row) => insert("oauth_clients", row)),
        ...rows.links.map((row) => insert("oauth_client_resources", row)),
      ]);
    },
  };
}

/**
 * Whether a write failed on the account store's own uniqueness of slugs: a slug that a Workspace
 * of this Region bears although the Directory does not hold it, such as a personal Workspace whose
 * first sign-in stopped before publishing it.
 */
function slugTakenInRegion(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: workspaces\.slug/.test(error.message);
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

function workspaces(db: D1Database): WorkspaceStore {
  return {
    async personal(ownerId) {
      const row = await db
        .prepare("SELECT id, slug, name FROM workspaces WHERE personal_owner_id = ?1")
        .bind(ownerId)
        .first<{ id: string; slug: string; name: string }>();
      return row ?? undefined;
    },
    async createPersonal(workspace, ownerId, memberId, now) {
      const at = new Date(now).toISOString();
      await db.batch([
        db
          .prepare(
            "INSERT INTO workspaces (id, name, slug, created_at, metadata, personal_owner_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
          )
          .bind(
            workspace.id,
            workspace.name,
            workspace.slug,
            at,
            JSON.stringify({ personal: true }),
            ownerId,
          ),
        db
          .prepare(
            "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES (?1, ?2, ?3, 'owner', ?4)",
          )
          .bind(memberId, workspace.id, ownerId, at),
      ]);
    },
    async find(id) {
      const row = await db
        .prepare("SELECT id, slug, name FROM workspaces WHERE id = ?1")
        .bind(id)
        .first<{ id: string; slug: string; name: string }>();
      return row ?? undefined;
    },
    async setSlug(id, slug) {
      await db.prepare("UPDATE workspaces SET slug = ?1 WHERE id = ?2").bind(slug, id).run();
    },
    async ofOwner(ownerId) {
      const { results } = await db
        .prepare(
          `SELECT workspaces.id AS id, slug, name, workspaces.created_at AS created_at,
                  personal_owner_id, role, writes_per_agent, writes_per_owner, lease_timeout_minutes,
                  limits_version
           FROM workspace_members JOIN workspaces ON workspaces.id = workspace_members.workspace_id
           WHERE workspace_members.owner_id = ?1
           ORDER BY workspaces.created_at, workspaces.id`,
        )
        .bind(ownerId)
        .all<
          WorkspaceLimitRow & {
            id: string;
            slug: string;
            name: string;
            created_at: string;
            personal_owner_id: string | null;
            role: string;
          }
        >();
      return results.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        personal: row.personal_owner_id !== null,
        createdAt: row.created_at,
        role: row.role,
        limits: limitsOf(row).limits,
      }));
    },
    async membersAlongside(ownerId) {
      const { results } = await db
        .prepare(
          `SELECT workspace_members.workspace_id AS workspace_id, owner_id, owners.name AS name,
                  role, workspace_members.created_at AS joined_at
           FROM workspace_members JOIN owners ON owners.id = workspace_members.owner_id
           WHERE workspace_members.workspace_id IN (
             SELECT workspace_id FROM workspace_members WHERE owner_id = ?1
           )
           ORDER BY workspace_members.created_at, workspace_members.id`,
        )
        .bind(ownerId)
        .all<{
          workspace_id: string;
          owner_id: string;
          name: string;
          role: string;
          joined_at: string;
        }>();
      return results.map((row) => ({
        workspaceId: row.workspace_id,
        ownerId: row.owner_id,
        name: row.name,
        role: row.role,
        joinedAt: row.joined_at,
      }));
    },
    async countCreated(ownerId) {
      const row = await db
        .prepare("SELECT count(*) AS n FROM workspaces WHERE created_by = ?1")
        .bind(ownerId)
        .first<{ n: number }>();
      return row?.n ?? 0;
    },
    async create(workspace, ownerId, memberId, now, ceiling) {
      const at = new Date(now).toISOString();
      try {
        const [inserted] = await db.batch([
          db
            .prepare(
              `INSERT INTO workspaces (id, name, slug, created_at, created_by)
               SELECT ?1, ?2, ?3, ?4, ?5
               WHERE (SELECT count(*) FROM workspaces WHERE created_by = ?5) < ?6`,
            )
            .bind(workspace.id, workspace.name, workspace.slug, at, ownerId, ceiling),
          db
            .prepare(
              `INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at)
               SELECT ?1, ?2, ?3, 'owner', ?4 WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?2)`,
            )
            .bind(memberId, workspace.id, ownerId, at),
        ]);
        return inserted?.meta.changes === 1 ? "created" : "limit_reached";
      } catch (error) {
        if (slugTakenInRegion(error)) {
          return "slug_taken";
        }
        throw error;
      }
    },
    async roleOf(ownerId, workspaceId) {
      const row = await db
        .prepare("SELECT role FROM workspace_members WHERE workspace_id = ?1 AND owner_id = ?2")
        .bind(workspaceId, ownerId)
        .first<{ role: string }>();
      return row?.role;
    },
    async rename(changed, currentSlug, ownerId) {
      try {
        const updated = await db
          .prepare(
            `UPDATE workspaces SET name = ?1, slug = ?2
             WHERE id = ?3 AND slug = ?4 AND EXISTS (
               SELECT 1 FROM workspace_members
               WHERE workspace_id = ?3 AND owner_id = ?5 AND role IN ('owner', 'admin')
             )`,
          )
          .bind(changed.name, changed.slug, changed.id, currentSlug, ownerId)
          .run();
        return updated.meta.changes === 1 ? "renamed" : "changed_meanwhile";
      } catch (error) {
        if (slugTakenInRegion(error)) {
          return "slug_taken";
        }
        throw error;
      }
    },
    async limits(workspaceId) {
      const row = await db
        .prepare(
          "SELECT writes_per_agent, writes_per_owner, lease_timeout_minutes, limits_version FROM workspaces WHERE id = ?1",
        )
        .bind(workspaceId)
        .first<WorkspaceLimitRow>();
      return row === null ? undefined : limitsOf(row);
    },
    async tune(workspaceId, ownerId, changes) {
      const row = await db
        .prepare(
          `UPDATE workspaces SET ${[
            ...changes.map(([name], index) => `${limitColumns[name]} = ?${String(index + 3)}`),
            "limits_version = limits_version + 1",
          ].join(", ")}
           WHERE id = ?1 AND EXISTS (
             SELECT 1 FROM workspace_members
             WHERE workspace_id = ?1 AND owner_id = ?2 AND role IN ('owner', 'admin')
           )
           RETURNING writes_per_agent, writes_per_owner, lease_timeout_minutes, limits_version`,
        )
        .bind(workspaceId, ownerId, ...changes.map(([, value]) => value))
        .first<WorkspaceLimitRow>();
      return row === null ? undefined : limitsOf(row);
    },
  };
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
  created_at: number;
  expires_at: number;
  settled_at: number | null;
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
  const lapsed = row.status === "pending" && row.expires_at <= now;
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
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    settledAt: lapsed ? row.expires_at : (row.settled_at ?? undefined),
  };
}

function invitations(db: D1Database): InvitationStore {
  return {
    async create(invitation, now) {
      const [, inserted] = await db.batch([
        // A pending invitation past its expiry no longer holds the address.
        db
          .prepare(
            `UPDATE workspace_invitations SET status = 'expired', email = NULL, settled_at = expires_at
             WHERE workspace_id = ?1 AND email = ?2 AND status = 'pending' AND expires_at <= ?3`,
          )
          .bind(invitation.workspaceId, invitation.email, now),
        db
          .prepare(
            `INSERT INTO workspace_invitations
               (id, workspace_id, email, role, status, inviter_id, created_at, expires_at)
             SELECT ?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7
             WHERE NOT EXISTS (
               SELECT 1 FROM workspace_members JOIN owners ON owners.id = workspace_members.owner_id
               WHERE workspace_members.workspace_id = ?2 AND owners.email = ?3
             )
             ON CONFLICT (workspace_id, email) WHERE status = 'pending' DO NOTHING`,
          )
          .bind(
            invitation.id,
            invitation.workspaceId,
            invitation.email,
            invitation.role,
            invitation.inviterId,
            now,
            invitation.expiresAt,
          ),
      ]);
      if (inserted?.meta.changes === 1) {
        return "created";
      }
      const member = await db
        .prepare(
          `SELECT 1 AS member FROM workspace_members JOIN owners ON owners.id = workspace_members.owner_id
           WHERE workspace_members.workspace_id = ?1 AND owners.email = ?2`,
        )
        .bind(invitation.workspaceId, invitation.email)
        .first();
      return member === null ? "already_invited" : "already_member";
    },
    async find(id, now) {
      const row = await db
        .prepare(`SELECT ${invitationColumns} WHERE workspace_invitations.id = ?1`)
        .bind(id)
        .first<InvitationRow>();
      return row === null ? undefined : invitationOf(row, now);
    },
    async ofWorkspace(workspaceId, now) {
      const { results } = await db
        .prepare(
          `SELECT ${invitationColumns} WHERE workspace_id = ?1
           ORDER BY workspace_invitations.created_at DESC, workspace_invitations.id DESC`,
        )
        .bind(workspaceId)
        .all<InvitationRow>();
      return results.map((row) => invitationOf(row, now));
    },
    async pendingFor(email, now) {
      const { results } = await db
        .prepare(
          `SELECT ${invitationColumns}
           WHERE workspace_invitations.email = ?1 AND status = 'pending'
             AND workspace_invitations.expires_at > ?2
           ORDER BY workspace_invitations.created_at, workspace_invitations.id`,
        )
        .bind(email, now)
        .all<InvitationRow>();
      return results.map((row) => invitationOf(row, now));
    },
    async accept(id, email, ownerId, memberId, now) {
      // The Member is added first, while the invitation is still pending, then the invitation is
      // settled: both in one batch, so that each sees the invitation as the other left it.
      const [, settled] = await db.batch([
        db
          .prepare(
            `INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at)
             SELECT ?1, workspace_id, ?2, role, ?3 FROM workspace_invitations
             WHERE id = ?4 AND email = ?5 AND status = 'pending' AND expires_at > ?6
               AND NOT EXISTS (
                 SELECT 1 FROM workspace_members
                 WHERE workspace_members.workspace_id = workspace_invitations.workspace_id
                   AND workspace_members.owner_id = ?2
               )`,
          )
          .bind(memberId, ownerId, new Date(now).toISOString(), id, email, now),
        db
          .prepare(
            `UPDATE workspace_invitations
             SET status = 'accepted', email = NULL, settled_at = ?3, member_id = ?4
             WHERE id = ?1 AND email = ?2 AND status = 'pending' AND expires_at > ?3`,
          )
          .bind(id, email, now, ownerId),
      ]);
      return settled?.meta.changes === 1;
    },
    async decline(id, email, now) {
      const result = await db
        .prepare(
          `UPDATE workspace_invitations SET status = 'declined', email = NULL, settled_at = ?3
           WHERE id = ?1 AND email = ?2 AND status = 'pending' AND expires_at > ?3`,
        )
        .bind(id, email, now)
        .run();
      return result.meta.changes === 1;
    },
    async withdraw(id, workspaceId, now) {
      const result = await db
        .prepare(
          `UPDATE workspace_invitations SET status = 'withdrawn', email = NULL, settled_at = ?3
           WHERE id = ?1 AND workspace_id = ?2 AND status = 'pending' AND expires_at > ?3`,
        )
        .bind(id, workspaceId, now)
        .run();
      return result.meta.changes === 1;
    },
  };
}

interface IndexRow {
  id: string;
  workspace_id: string;
  slug: string;
  region: string;
}

function indexedOf(row: IndexRow): IndexedProject {
  if (!isRegion(row.region)) {
    throw new Error(`The Project ${row.id} is indexed in a Region this service does not know.`);
  }
  return { id: row.id, workspaceId: row.workspace_id, slug: row.slug, region: row.region };
}

function projects(db: D1Database): ProjectIndexStore {
  return {
    async ofOwner(ownerId, filter) {
      const { results } = await db
        .prepare(
          `SELECT id, workspace_id, slug, region FROM projects
           WHERE EXISTS (
               SELECT 1 FROM workspace_members
               WHERE workspace_members.workspace_id = projects.workspace_id AND workspace_members.owner_id = ?1
             )
             AND (
               ?2 IS NULL
               OR workspace_id IN (SELECT value FROM json_each(?2))
               OR id IN (SELECT value FROM json_each(?3))
             )
             AND id > ?4
             AND (?5 IS NULL OR id = ?5)
           ORDER BY id
           LIMIT ?6`,
        )
        .bind(
          ownerId,
          filter.scope === undefined ? null : JSON.stringify(filter.scope.workspaceIds),
          JSON.stringify(filter.scope?.projectIds ?? []),
          filter.after,
          filter.id ?? null,
          filter.limit ?? -1,
        )
        .all<IndexRow>();
      return results.map(indexedOf);
    },
    async idBySlug(workspaceId, slug) {
      const row = await db
        .prepare("SELECT id FROM projects WHERE workspace_id = ?1 AND slug = ?2")
        .bind(workspaceId, slug)
        .first<{ id: string }>();
      return row?.id;
    },
    async add(entry) {
      const result = await db
        .prepare(
          "INSERT INTO projects (id, workspace_id, slug, region) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (workspace_id, slug) DO NOTHING",
        )
        .bind(entry.id, entry.workspaceId, entry.slug, entry.region)
        .run();
      return result.meta.changes === 1;
    },
    async remove(id) {
      await db.prepare("DELETE FROM projects WHERE id = ?1").bind(id).run();
    },
    async ofWorkspace(workspaceId) {
      const { results } = await db
        .prepare("SELECT id, region FROM projects WHERE workspace_id = ?1")
        .bind(workspaceId)
        .all<{ id: string; region: string }>();
      return results.map(({ id, region }) => {
        if (!isRegion(region)) {
          throw new Error(`The Project ${id} is indexed in a Region this service does not know.`);
        }
        return { id, region };
      });
    },
  };
}
