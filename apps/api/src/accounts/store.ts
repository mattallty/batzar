import type { Pool } from "pg";
import type { Agent, Attachment } from "../identity/agents.ts";
import type { ClaimAttempt } from "../identity/claims.ts";
import type { Registration, RegistrationType } from "../identity/registrations.ts";
import type { AgentScope } from "../identity/scope.ts";
import type { TunableLimit } from "../limits.ts";
import type { WorkspaceLimits } from "../project/store.ts";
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
  readonly invitations: InvitationStore;
  readonly projects: ProjectIndexStore;
  /** What Better Auth's instance of the Region is given as its `database`. */
  readonly authDatabase: D1Database | Pool;
  /** Whether the store answers a trivial query, for `GET /v1/health`. */
  answers(): Promise<boolean>;
  /**
   * Deletes the sign-in codes and passkey challenges that have expired, the website sessions
   * past their expiry, and the counts and sign-up claims whose window is over, at `now`; marks
   * the invitations past their expiry `expired`, erasing their address, and deletes those settled
   * for longer than `settledInvitationDays`.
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
  /**
   * What deleting the account of `ownerId` would do (#109, ADR-0027), read now; `undefined` when
   * there is no such Owner. `undefined` itself on the Workers runtime, which deletes no account
   * until the switch (#175).
   */
  readonly deletion?: (ownerId: string) => Promise<AccountDeletionPlan | undefined>;
  /**
   * Deletes the account of `ownerId` at `now`, in one step (#109, ADR-0027): their Agents are
   * revoked, their registrations, Sessions and Inboxes deleted and their handles retired; their
   * personal Workspace, and each Workspace of which they are the last Member, is erased with its
   * Projects; they leave every other Workspace as a departure does (#95); then their account,
   * passkeys, website sessions and every row that holds their address go, and their identifiers
   * leave the Directory. A Workspace of which they are the last `owner`, with other Members,
   * refuses the deletion with `refuse`, and makes its first `admin`, else its first `member`, an
   * `owner` with `promote`. `undefined` on the Workers runtime.
   */
  readonly delete?: (
    ownerId: string,
    now: number,
    lastOwner: "refuse" | "promote",
  ) => Promise<AccountDeletion>;
  /** The Owner who holds the address `email`, for the operator's command (#109). */
  readonly idOf?: (email: string) => Promise<string | undefined>;
}

/** A Workspace as the deletion of an account names it (#109). */
export interface WorkspaceOfDeletion {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly personal: boolean;
  /** How many Projects it holds, deleted ones included. */
  readonly projects: number;
}

/**
 * What deleting an Owner's account does (#109): the Agents it revokes, the Workspaces it erases
 * with their Projects (the personal one, and those of which the Owner is the last Member), those
 * the Owner leaves, and among those the ones of which they are the last `owner`.
 */
export interface AccountDeletionPlan {
  readonly agents: number;
  readonly erased: ReadonlyArray<WorkspaceOfDeletion>;
  readonly left: ReadonlyArray<WorkspaceOfDeletion>;
  readonly lastOwner: ReadonlyArray<WorkspaceOfDeletion>;
}

/**
 * What deleting an account came to: `deleted`, with the address and name it had, which nothing
 * keeps after the answer, and what it did; or why not.
 */
export type AccountDeletion =
  | {
      readonly status: "deleted";
      readonly email: string;
      readonly name: string;
      readonly plan: AccountDeletionPlan;
    }
  | { readonly status: "owner_not_found" }
  | { readonly status: "last_owner"; readonly workspaces: ReadonlyArray<WorkspaceOfDeletion> };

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
   * Takes the Owner `memberId` out of a team Workspace at `now`, on behalf of `actorId`, who
   * leaves when they are the same (#95), in one step: the Owner and their Agents lose access to
   * its Projects, their grants of the Workspace and its Projects leave their Agents' scopes, the
   * Leases those Agents hold there end with `access_lost`, their Inbox items about those Projects
   * are settled and their waits on them close, and they stop being Maintainers there; a Project
   * left with none is maintained by the Workspace's `owner`s. Its Projects then re-check their
   * Tasks in review (#156). `undefined` on the Workers runtime, which removes nobody until the
   * switch (#175).
   */
  readonly remove?: (
    workspaceId: string,
    actorId: string,
    memberId: string,
    now: number,
  ) => Promise<Departure>;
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

/**
 * What taking a Member out of a Workspace came to (#95): `removed`, or why not. The actor is no
 * Member (`workspace_not_found`); the Workspace is personal (`workspace_personal`); a `member`
 * removes another (`role_required`); an `admin` removes an `owner` (`owner_role_required`); the
 * Owner removed is no Member (`member_not_found`); or they are its last `owner`, whom a Workspace
 * always keeps (`last_owner`).
 */
export type Departure =
  | "removed"
  | "workspace_not_found"
  | "workspace_personal"
  | "role_required"
  | "owner_role_required"
  | "member_not_found"
  | "last_owner";

/** The days a settled invitation stays listed, with no address, before it is deleted. */
export const settledInvitationDays = 30;

/** Where an invitation to a Workspace stands (#94). */
export type InvitationStatus = "pending" | "accepted" | "declined" | "withdrawn" | "expired";

/** The roles an invitation gives: a Workspace's `owner`s are made otherwise. */
export type InvitedRole = "admin" | "member";

/**
 * An invitation to a Workspace, as the store reads it at a time: one still pending past its
 * expiry reads as `expired`, without its address, before the purge marks it so.
 */
export interface Invitation {
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly workspaceSlug: string;
  readonly role: InvitedRole;
  readonly status: InvitationStatus;
  /** The invited address, while the invitation is pending; erased once it is settled. */
  readonly email: string | undefined;
  readonly inviterId: string;
  /** The name of the Owner who invited, which may be empty. */
  readonly inviterName: string;
  /** The Owner who accepted it, while they have an account. */
  readonly memberId: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** When it was accepted, declined or withdrawn, or when it expired. */
  readonly settledAt: number | undefined;
}

/**
 * The invitations to the Workspaces of the Region (#94). An invited address is account data
 * (ADR-0001): it is stored here only while its invitation is pending, and erased by the step that
 * settles it.
 */
export interface InvitationStore {
  /**
   * Stores a pending invitation, unless one is pending for the same address in the Workspace at
   * `now` (`already_invited`), or an Owner of the Region with that address is a Member of it
   * (`already_member`). The address is stored as given, in lowercase.
   */
  create(
    invitation: {
      id: string;
      workspaceId: string;
      email: string;
      role: InvitedRole;
      inviterId: string;
      expiresAt: number;
    },
    now: number,
  ): Promise<"created" | "already_invited" | "already_member">;
  /** An invitation, as it stands at `now`. */
  find(id: string, now: number): Promise<Invitation | undefined>;
  /** The invitations of a Workspace, newest first, as they stand at `now`. */
  ofWorkspace(workspaceId: string, now: number): Promise<Array<Invitation>>;
  /** The invitations pending at `now` for `email`, oldest first. */
  pendingFor(email: string, now: number): Promise<Array<Invitation>>;
  /**
   * Accepts an invitation pending at `now` for `email`: marks it `accepted`, erases its address
   * and makes `ownerId` a Member of the Workspace with its role, unless they are one already, in
   * one step. `false` when it is not pending for that address.
   */
  accept(
    id: string,
    email: string,
    ownerId: string,
    memberId: string,
    now: number,
  ): Promise<boolean>;
  /** Declines an invitation pending at `now` for `email`, erasing its address; `false` if none. */
  decline(id: string, email: string, now: number): Promise<boolean>;
  /** Withdraws an invitation pending at `now` in `workspaceId`, erasing its address; `false` if none. */
  withdraw(id: string, workspaceId: string, now: number): Promise<boolean>;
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
