import type { Pool } from "pg";
import type { Agent, Attachment } from "../identity/agents.ts";
import type { ClaimAttempt } from "../identity/claims.ts";
import type { Registration, RegistrationType } from "../identity/registrations.ts";
import type { AgentScope } from "../identity/scope.ts";
import type { TunableLimit } from "../limits.ts";
import type { WorkspaceLimits } from "../project/object.ts";
import type { Located, Region } from "../regions.ts";

/**
 * The account store of one Region (docs/spec.md, "Modules"): its registrations, Agents, claim
 * ceremonies and counts, and the tables of Better Auth that hold its Owners, their sign-in, their
 * Workspaces and the index of their Projects. It has two implementations until the switch to the
 * server (ADR-0022): a D1 database in the Region's jurisdiction (src/accounts/d1.ts), and the
 * tables of the server's PostgreSQL database. `regional()` reaches it, and nothing else.
 *
 * Each method is one step that the store makes whole: what two requests made at once must not
 * both pass, such as a ceiling, is checked in the same statement as the write. Times are
 * milliseconds since the epoch, except those that Better Auth writes, which are ISO 8601 text.
 */
export interface AccountStore {
  readonly region: Region;
  readonly registrations: RegistrationStore;
  readonly agents: AgentStore;
  readonly claims: ClaimStore;
  readonly counters: CounterStore;
  readonly owners: OwnerStore;
  readonly verifications: VerificationStore;
  readonly passkeys: PasskeyStore;
  readonly oauth: OAuthStore;
  readonly workspaces: WorkspaceStore;
  readonly projects: ProjectIndexStore;
  /** What Better Auth's instance of the Region is given as its `database`. */
  readonly authDatabase: D1Database | Pool;
  /** Whether the store answers a trivial query, for `GET /v1/health`. */
  answers(): Promise<boolean>;
  /**
   * Deletes the sign-in codes and passkey challenges that have expired, the website sessions
   * past their expiry, and the counts and sign-up claims whose window is over, at `now`.
   */
  purgeExpiredSignIns(now: number): Promise<void>;
}

/** The registrations of Agents, and the access tokens revoked before their expiry. */
export interface RegistrationStore {
  create(registration: {
    id: string;
    type: RegistrationType;
    ownerEmail: string | undefined;
    claimTokenHash: string;
    createdAt: number;
    expiresAt: number;
  }): Promise<void>;
  /** Stores a registration claimed at once for `agent`, with no claim token: an MCP client's. */
  createClaimed(registration: {
    id: string;
    agent: Located;
    createdAt: number;
    expiresAt: number;
  }): Promise<void>;
  /** The registration `id`, unless it expired at `now`; given `claimed`, only a claimed one. */
  find(id: string, now: number, only?: "claimed"): Promise<Registration | undefined>;
  /** The registration `id`, unless it expired at `now` or the token `jti` was revoked. */
  findForToken(id: string, jti: string, now: number): Promise<Registration | undefined>;
  /** The registration whose claim token hashes to `hash`, while that token works at `now`. */
  findByClaimToken(hash: string, now: number): Promise<Registration | undefined>;
  delete(id: string): Promise<void>;
  /** Records a revoked token of a registration that exists, until `expiresAt`. Idempotent. */
  revokeToken(token: { registrationId: string; jti: string; expiresAt: number }): Promise<void>;
  /** The address an unclaimed `service_auth` registration named. */
  ownerEmailOf(id: string): Promise<string | undefined>;
  /** Claims an unclaimed registration and erases its address; `false` when claimed already. */
  markClaimed(id: string, agent: Located, claimedAt: number, expiresAt: number): Promise<boolean>;
  /** Deletes the registrations expired at `now` and the revoked tokens past their expiry or theirs. */
  purgeExpired(now: number): Promise<number>;
}

/** The Agents claimed by the Owners whose Home Region it is. */
export interface AgentStore {
  find(id: string): Promise<Agent | undefined>;
  /** Writes the last activity of an Agent, unless a later one is written. */
  recordActivity(id: string, at: number): Promise<void>;
  /** The Agents of an Owner that are not revoked. */
  count(ownerId: string): Promise<number>;
  /** The Agents of an Owner, revoked ones included, by identifier: after `after`, `limit` + 1 at most. */
  ofOwner(ownerId: string, after: string, limit: number): Promise<Array<Agent>>;
  /** Stores an Agent unless its Owner has `ceiling` that are not revoked; `false` when refused. */
  create(
    agent: {
      id: string;
      ownerId: string;
      handle: string;
      scope: AgentScope;
      registrationId: string;
      identityExpiresAt: number;
      createdAt: number;
    },
    ceiling: number,
  ): Promise<boolean>;
  delete(id: string): Promise<void>;
  /** Sets an Agent's registration and scope, if its Owner's and not revoked; `false` otherwise. */
  attach(
    agent: Pick<Agent, "id" | "ownerId">,
    attachment: { registrationId: string; identityExpiresAt: number; scope: AgentScope },
  ): Promise<boolean>;
  /** Puts back `previous`, while the Agent's registration is still `attached`. */
  detach(agentId: string, attached: string, previous: Attachment): Promise<void>;
  /** Revokes an Agent of `ownerId`; `false` when it has no such Agent, or it was revoked. */
  revoke(ownerId: string, agentId: string, at: number): Promise<boolean>;
  /** Sets the scope of an Agent of `ownerId` not revoked; `false` when it has no such Agent. */
  changeScope(ownerId: string, agentId: string, scope: AgentScope): Promise<boolean>;
  /**
   * Of `ids`, the Agents and Owners stored here, each with its Owner and whether that Owner is a
   * Member of `workspaceId`.
   */
  authors(
    ids: ReadonlyArray<string>,
    workspaceId: string,
  ): Promise<Array<{ id: string; ownerId: string; inWorkspace: boolean }>>;
  /**
   * The Members of a Workspace, and the Agents of its Members, not revoked, whose scope lets them
   * write in it or in the Project `projectId`, by identifier.
   */
  writers(workspaceId: string, projectId: string): Promise<Array<{ id: string; ownerId: string }>>;
}

/** Claim ceremonies, their link token as a SHA-256 and their code as an HMAC. */
export interface ClaimStore {
  /** Supersedes the ceremony of the registration in progress, and stores a new one, at once. */
  start(attempt: {
    id: string;
    registrationId: string;
    linkTokenHash: string;
    codeHash: string;
    createdAt: number;
    expiresAt: number;
  }): Promise<void>;
  findByLinkToken(hash: string): Promise<ClaimAttempt | undefined>;
  /** The latest ceremony of a registration not superseded. */
  latest(registrationId: string): Promise<ClaimAttempt | undefined>;
  /** Records a poll at `now`, unless the previous one came after `notBefore`; `false` then. */
  recordPoll(id: string, now: number, notBefore: number): Promise<boolean>;
  codeHash(id: string): Promise<string | undefined>;
  /** Counts a wrong code, unless `ceiling` are counted; `false` then. */
  takeAttempt(id: string, ceiling: number): Promise<boolean>;
  giveBackAttempt(id: string): Promise<void>;
  /** Decides a ceremony in progress that has not expired at `now`; `false` otherwise. */
  decide(id: string, status: "completed" | "refused", now: number): Promise<boolean>;
  /** Puts a `completed` ceremony back in progress. */
  undecide(id: string): Promise<void>;
}

/** Counts kept for a window from their first event (src/owners/counters.ts). */
export interface CounterStore {
  /** Adds one to the count, opening a window that ends at `until` if none is open at `now`. */
  add(identifier: string, now: number, until: number): Promise<number>;
  takeBack(identifier: string): Promise<void>;
}

/** The Owners, Better Auth's users. */
export interface OwnerStore {
  /** Whether an Owner has this address. */
  hasEmail(email: string): Promise<boolean>;
  /** The name of an Owner, which may be empty; `undefined` when there is no such Owner. */
  nameOf(ownerId: string): Promise<string | undefined>;
  /** Claims an address for a sign-up until `until`, or extends the claim. */
  claimSignUp(email: string, until: number): Promise<void>;
  /** Whether an Owner has this address, or a sign-up claims it at `now`. */
  holdsSignUp(email: string, now: number): Promise<boolean>;
  releaseSignUp(email: string): Promise<void>;
}

/** A row of Better Auth's `verifications`, its times as ISO 8601 text. */
export interface Verification {
  readonly id: string;
  readonly identifier: string;
  readonly value: string;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Better Auth's `verifications`: sign-in codes, passkey challenges, consent choices. */
export interface VerificationStore {
  find(identifier: string): Promise<Verification | undefined>;
  insert(verification: Verification): Promise<void>;
  delete(identifier: string): Promise<void>;
  /** Deletes the challenge of a passkey sign-in under `identifier`, and nothing else. */
  deleteAuthenticationChallenge(identifier: string): Promise<void>;
  /**
   * Holds `value` under `identifier` until `expiresAt`, unless a value is held there at `now`:
   * `false` then. One that expired is replaced.
   */
  hold(
    verification: Omit<Verification, "updatedAt" | "createdAt" | "expiresAt">,
    now: number,
    expiresAt: number,
  ): Promise<boolean>;
  /** The value held under `identifier` at `now`. */
  heldValue(identifier: string, now: number): Promise<string | undefined>;
  /** Deletes what is held under `identifier`, if it is `value`. */
  release(identifier: string, value: string): Promise<void>;
}

/** The passkeys of Owners. */
export interface PasskeyStore {
  hasCredential(credentialId: string): Promise<boolean>;
  count(ownerId: string): Promise<number>;
  /**
   * The passkeys of an Owner, oldest first, those of unknown creation before; their creation as
   * ISO 8601 text, or null where it is unknown.
   */
  ofOwner(ownerId: string): Promise<
    Array<{
      id: string;
      name: string | null;
      createdAt: string | null;
      lastUsedAt: number | null;
    }>
  >;
  markUsed(credentialId: string, at: number): Promise<void>;
}

/** A value of a column, as a store reads it. */
export type StoredValue =
  | string
  | number
  | boolean
  | Date
  | null
  | ReadonlyArray<StoredValue>
  | { readonly [key: string]: StoredValue };

/** A row of a table, by column. */
export type StoredRow = Readonly<Record<string, StoredValue>>;

/** The rows of a client registered dynamically, as one store hands them to another. */
export interface OAuthClientRows {
  readonly resources: ReadonlyArray<StoredRow>;
  readonly clients: ReadonlyArray<StoredRow>;
  readonly links: ReadonlyArray<StoredRow>;
}

/** The tables of Better Auth's OAuth provider. */
export interface OAuthStore {
  /** A client that is not disabled, as the consent page names it. */
  client(
    clientId: string,
  ): Promise<
    { clientId: string; name: string | null; uri: string | null; icon: string | null } | undefined
  >;
  /** The rows of a client and of the resources it is linked to. */
  exportClient(clientId: string): Promise<OAuthClientRows>;
  /** Writes the rows of a client, keeping those already here. */
  importClient(rows: OAuthClientRows): Promise<void>;
}

/** A Workspace's identifier, slug and name. */
export interface WorkspaceName {
  id: string;
  slug: string;
  name: string;
}

/** A Workspace an Owner belongs to, with the Owner's role and the limits it set. */
export interface MemberWorkspace extends WorkspaceName {
  readonly personal: boolean;
  /** ISO 8601. */
  readonly createdAt: string;
  readonly role: string;
  readonly limits: WorkspaceLimits["limits"];
}

/** A Member of a Workspace. */
export interface WorkspaceMember {
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly name: string;
  readonly role: string;
  /** ISO 8601. */
  readonly joinedAt: string;
}

/** The Workspaces of the Region, the tables of Better Auth's organization plugin. */
export interface WorkspaceStore {
  personal(ownerId: string): Promise<WorkspaceName | undefined>;
  /** Stores a personal Workspace with its Owner as `owner`; throws when the Owner has one. */
  createPersonal(
    workspace: WorkspaceName,
    ownerId: string,
    memberId: string,
    now: number,
  ): Promise<void>;
  find(id: string): Promise<WorkspaceName | undefined>;
  setSlug(id: string, slug: string): Promise<void>;
  /** The Workspaces of an Owner, oldest first. */
  ofOwner(ownerId: string): Promise<Array<MemberWorkspace>>;
  /** The Members of every Workspace of an Owner, oldest first. */
  membersAlongside(ownerId: string): Promise<Array<WorkspaceMember>>;
  /** The Workspaces an Owner created, their personal one aside. */
  countCreated(ownerId: string): Promise<number>;
  /**
   * Stores a team Workspace with its creator as `owner`, unless the creator created `ceiling`:
   * `limit_reached` then; `slug_taken` when a Workspace of the Region bears the slug.
   */
  create(
    workspace: WorkspaceName,
    ownerId: string,
    memberId: string,
    now: number,
    ceiling: number,
  ): Promise<"created" | "limit_reached" | "slug_taken">;
  roleOf(ownerId: string, workspaceId: string): Promise<string | undefined>;
  /**
   * Renames a Workspace, while its slug is `currentSlug` and `ownerId` an `owner` or an `admin` of
   * it: `changed_meanwhile` otherwise; `slug_taken` when a Workspace of the Region bears the slug.
   */
  rename(
    changed: WorkspaceName,
    currentSlug: string,
    ownerId: string,
  ): Promise<"renamed" | "changed_meanwhile" | "slug_taken">;
  limits(workspaceId: string): Promise<WorkspaceLimits | undefined>;
  /**
   * Sets the limits `changes` names, `null` for the default, and raises their version, while
   * `ownerId` is an `owner` or an `admin`: `undefined` otherwise.
   */
  tune(
    workspaceId: string,
    ownerId: string,
    changes: ReadonlyArray<readonly [TunableLimit, number | null]>,
  ): Promise<WorkspaceLimits | undefined>;
}

/** An entry of the index of a Workspace's Projects. */
export interface IndexedProject extends Located {
  readonly workspaceId: string;
  readonly slug: string;
}

/** The index of the Projects of the Region's Workspaces, wherever each Project is stored. */
export interface ProjectIndexStore {
  /**
   * The Projects of the Workspaces `ownerId` belongs to, by identifier: after `after`, the one
   * named `id`, at most `limit`, and, given `workspaceIds` or `projectIds`, those of its
   * Workspaces or among its Projects only.
   */
  ofOwner(
    ownerId: string,
    filter: {
      scope: { workspaceIds: ReadonlyArray<string>; projectIds: ReadonlyArray<string> } | undefined;
      after: string;
      id: string | undefined;
      limit: number | undefined;
    },
  ): Promise<Array<IndexedProject>>;
  /** The Project of a Workspace that bears `slug`. */
  idBySlug(workspaceId: string, slug: string): Promise<string | undefined>;
  /** Adds an entry, unless the Workspace has a Project with its slug: `false` then. */
  add(entry: IndexedProject): Promise<boolean>;
  remove(id: string): Promise<void>;
  ofWorkspace(workspaceId: string): Promise<Array<Located>>;
}
