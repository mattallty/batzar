import { Directory, isPublishedIdentifier } from "../directory.ts";
import type { PublishedName } from "../directory.ts";
import { newId } from "../ids.ts";
import { limits } from "../limits.ts";
import { projectsByWorkspace } from "../project/projects.ts";
import { regional } from "../regions.ts";
import type { Region, RegionalStorage } from "../regions.ts";
import { shownLimits } from "./workspace-limits.ts";

/**
 * The roles of a Workspace, those of Better Auth's organization plugin (ADR-0006, GLOSSARY.md).
 * An `owner` or an `admin` invites, removes, renames and tunes the brakes; only an `owner` deletes
 * the Workspace or changes another Member's role; a `member` works in it. A Workspace always keeps
 * at least one `owner`.
 */
export type WorkspaceRole = "owner" | "admin" | "member";

/** Whether a role lets its Member rename the Workspace, change its slug and tune its brakes. */
export function mayRename(role: string): boolean {
  return role === "owner" || role === "admin";
}

/** Whether a role lets its Member tune the brakes the Workspace's Projects start from. */
export const mayTune = mayRename;

/** Workspaces one Owner may create, their personal Workspace aside. */
export const workspacesPerOwner = limits.workspacesPerOwner.default;

interface WorkspaceName {
  id: string;
  slug: string;
  name: string;
}

type PersonalWorkspace = WorkspaceName;

/** The personal Workspace of an Owner, if it exists. */
export async function personalWorkspace(
  accounts: D1Database,
  ownerId: string,
): Promise<PersonalWorkspace | null> {
  return accounts
    .prepare("SELECT id, slug, name FROM workspaces WHERE personal_owner_id = ?1")
    .bind(ownerId)
    .first<PersonalWorkspace>();
}

/** Whether an Owner is a Member of a Workspace stored in `storage`. */
export async function isMemberOf(
  storage: RegionalStorage,
  ownerId: string,
  workspaceId: string,
): Promise<boolean> {
  return (await roleIn(storage, ownerId, workspaceId)) !== undefined;
}

/**
 * Makes sure an Owner is recorded in the Directory and has a personal Workspace whose slug the
 * Directory holds; all of it is made at the first sign-in, and finished at a later one if that
 * failed halfway. Two sign-ins that overlap make one Workspace: the second insert is refused by
 * the unique `personal_owner_id`, and that sign-in goes on with the first one's Workspace.
 */
export async function ensurePersonalWorkspace(
  env: Cloudflare.Env,
  region: Region,
  ownerId: string,
): Promise<void> {
  const { accounts } = regional(env, region);
  const directory = new Directory(env);
  await directory.record({ id: ownerId, region });
  let workspace = await personalWorkspace(accounts, ownerId);
  if (workspace === null) {
    const owner = await accounts
      .prepare("SELECT name FROM owners WHERE id = ?1")
      .bind(ownerId)
      .first<{ name: string }>();
    const made = newPersonalWorkspace(owner?.name ?? "");
    const now = new Date().toISOString();
    try {
      await accounts.batch([
        accounts
          .prepare(
            "INSERT INTO workspaces (id, name, slug, created_at, metadata, personal_owner_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
          )
          .bind(made.id, made.name, made.slug, now, JSON.stringify({ personal: true }), ownerId),
        accounts
          .prepare(
            "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES (?1, ?2, ?3, 'owner', ?4)",
          )
          .bind(newId("mem"), made.id, ownerId, now),
      ]);
      workspace = made;
    } catch (error) {
      // Another sign-in of the same Owner made it in the meantime.
      workspace = await personalWorkspace(accounts, ownerId);
      if (workspace === null) {
        throw error;
      }
    }
  }
  await publishSlug(env, region, workspace);
}

const slugAlphabet = "0123456789abcdefghjkmnpqrstvwxyz";

/** A slug for a personal Workspace: nothing taken from the Owner, who may rename it later. */
function personalSlug(): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    slugAlphabet.charAt(byte % 32),
  ).join("");
  return `w-${random}`;
}

/** The personal Workspace of a new Owner (docs/spec.md, user story 19), not stored yet. */
function newPersonalWorkspace(ownerName: string): PersonalWorkspace {
  const name = ownerName.trim() === "" ? "Personal" : `${ownerName.trim()}'s Workspace`;
  return { id: newId("ws"), slug: personalSlug(), name };
}

/**
 * Publishes a Workspace's slug in the Directory, which keeps slugs unique across both Regions.
 * A slug that the other Region already holds is replaced by a new one, here and in the Region.
 */
async function publishSlug(
  env: Cloudflare.Env,
  region: Region,
  workspace: WorkspaceName,
): Promise<void> {
  const directory = new Directory(env);
  if (
    (await directory.resolve({ kind: "workspace_slug", value: workspace.slug }))?.id ===
    workspace.id
  ) {
    return;
  }
  await directory.record({ id: workspace.id, region });
  let slug = workspace.slug;
  for (
    let attempt = 0;
    !(await directory.publish({ kind: "workspace_slug", value: slug }, workspace.id));
    attempt++
  ) {
    if (attempt === 4) {
      throw new Error("Could not find a free slug for a personal Workspace.");
    }
    slug = personalSlug();
  }
  if (slug !== workspace.slug) {
    await regional(env, region)
      .accounts.prepare("UPDATE workspaces SET slug = ?1 WHERE id = ?2")
      .bind(slug, workspace.id)
      .run();
  }
}

/** A Workspace as its Members see it on the website. */
export interface ListedWorkspace {
  id: string;
  slug: string;
  name: string;
  personal: boolean;
  created_at: string;
  /** The role of the Owner who reads the list. */
  role: string;
  members: Array<{ owner_id: string; name: string; role: string; joined_at: string }>;
  projects: Array<{ id: string; slug: string; name: string; region: Region }>;
  /** The limits its Projects start from (issue #105): the value set, or `null`, and the bounds. */
  limits: ReturnType<typeof shownLimits>;
}

/**
 * The Workspaces an Owner belongs to, oldest first, with their Members and Projects. In this
 * slice every Workspace of an Owner is in their Home Region, whose storage `home` is.
 */
export async function workspacesOfOwner(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
): Promise<Array<ListedWorkspace>> {
  const [workspaces, members, projects] = await Promise.all([
    home.accounts
      .prepare(
        `SELECT workspaces.id AS id, slug, name, workspaces.created_at AS created_at,
                personal_owner_id, role, writes_per_agent, writes_per_owner, lease_timeout_minutes
         FROM workspace_members JOIN workspaces ON workspaces.id = workspace_members.workspace_id
         WHERE workspace_members.owner_id = ?1
         ORDER BY workspaces.created_at, workspaces.id`,
      )
      .bind(ownerId)
      .all<{
        id: string;
        slug: string;
        name: string;
        created_at: string;
        personal_owner_id: string | null;
        role: string;
        writes_per_agent: number | null;
        writes_per_owner: number | null;
        lease_timeout_minutes: number | null;
      }>(),
    home.accounts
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
      }>(),
    projectsByWorkspace(env, home, ownerId),
  ]);
  return workspaces.results.map((workspace) => ({
    id: workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    personal: workspace.personal_owner_id !== null,
    created_at: workspace.created_at,
    role: workspace.role,
    members: members.results
      .filter((member) => member.workspace_id === workspace.id)
      .map(({ owner_id, name, role, joined_at }) => ({ owner_id, name, role, joined_at })),
    projects: projects
      .filter((project) => project.workspace_id === workspace.id)
      .map(({ id, slug, name, region }) => ({ id, slug, name, region })),
    limits: shownLimits({
      writesPerAgent: workspace.writes_per_agent ?? undefined,
      writesPerOwner: workspace.writes_per_owner ?? undefined,
      leaseTimeoutMinutes: workspace.lease_timeout_minutes ?? undefined,
    }),
  }));
}

/** How many Workspaces an Owner created, their personal Workspace aside. */
export async function countCreatedWorkspaces(
  home: RegionalStorage,
  ownerId: string,
): Promise<number> {
  const row = await home.accounts
    .prepare("SELECT count(*) AS n FROM workspaces WHERE created_by = ?1")
    .bind(ownerId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** The longest name a Workspace may have, in characters. */
export const workspaceNameLength = 100;

/** What an Owner may give a Workspace: a name, and a slug published in the Directory. */
export interface WorkspaceChoice {
  name?: string | undefined;
  slug?: string | undefined;
}

/** Why a Workspace's name or slug cannot be what was asked, or `undefined` when it can. */
export function invalidChoice(choice: WorkspaceChoice): string | undefined {
  if (choice.name !== undefined) {
    const name = choice.name.trim();
    if (name === "" || name.length > workspaceNameLength) {
      return `A Workspace's name holds 1 to ${workspaceNameLength} characters.`;
    }
  }
  if (choice.slug !== undefined && !isPublishedIdentifier(choice.slug)) {
    return "A Workspace's slug holds lowercase letters, digits and inner hyphens, at most 30 characters.";
  }
  return undefined;
}

/**
 * Whether a write failed on the account store's own uniqueness of slugs: a slug that a Workspace
 * of this Region bears although the Directory does not hold it, such as a personal Workspace whose
 * first sign-in stopped before publishing it.
 */
function slugTakenInRegion(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: workspaces\.slug/.test(error.message);
}

function slugName(value: string): PublishedName {
  return { kind: "workspace_slug", value };
}

/**
 * Creates a team Workspace in the Owner's Home Region, with the Owner as its first Member and
 * `owner`. The slug is published in the Directory first, which keeps it unique across both
 * Regions; then the Workspace and its Member are written in one batch, which counts the Owner's
 * Workspaces in the same statement so that creations made at once cannot pass the ceiling. A
 * step that fails withdraws the slug.
 */
export async function createWorkspace(
  env: Cloudflare.Env,
  region: Region,
  ownerId: string,
  choice: { name: string; slug: string },
): Promise<WorkspaceName | "slug_taken" | "limit_reached"> {
  const home = regional(env, region);
  if ((await countCreatedWorkspaces(home, ownerId)) >= workspacesPerOwner) {
    return "limit_reached";
  }
  const made = { id: newId("ws"), slug: choice.slug, name: choice.name.trim() };
  const directory = new Directory(env);
  await directory.record({ id: made.id, region });
  if (!(await directory.publish(slugName(made.slug), made.id))) {
    await directory.withdraw(slugName(made.slug), made.id);
    return "slug_taken";
  }
  const now = new Date().toISOString();
  try {
    const [inserted] = await home.accounts.batch([
      home.accounts
        .prepare(
          `INSERT INTO workspaces (id, name, slug, created_at, created_by)
           SELECT ?1, ?2, ?3, ?4, ?5
           WHERE (SELECT count(*) FROM workspaces WHERE created_by = ?5) < ?6`,
        )
        .bind(made.id, made.name, made.slug, now, ownerId, workspacesPerOwner),
      home.accounts
        .prepare(
          `INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at)
           SELECT ?1, ?2, ?3, 'owner', ?4 WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?2)`,
        )
        .bind(newId("mem"), made.id, ownerId, now),
    ]);
    if (inserted?.meta.changes !== 1) {
      await directory.withdraw(slugName(made.slug), made.id);
      return "limit_reached";
    }
    return made;
  } catch (error) {
    await directory.withdraw(slugName(made.slug), made.id).catch(() => undefined);
    if (slugTakenInRegion(error)) {
      return "slug_taken";
    }
    throw error;
  }
}

/** The role of an Owner in a Workspace of their Home Region, or `undefined` if not a Member. */
export async function roleIn(
  home: RegionalStorage,
  ownerId: string,
  workspaceId: string,
): Promise<WorkspaceRole | undefined> {
  const row = await home.accounts
    .prepare("SELECT role FROM workspace_members WHERE workspace_id = ?1 AND owner_id = ?2")
    .bind(workspaceId, ownerId)
    .first<{ role: WorkspaceRole }>();
  return row?.role;
}

/**
 * Renames a Workspace or changes its slug, for one of its `owner`s or `admin`s. A new slug is
 * published in the Directory before the Workspace takes it, and the old one withdrawn after. The
 * update holds only if the slug is still the one read and the Owner still an `owner` or an `admin`,
 * so that of two changes made at once, the second is refused rather than leaving a slug published
 * that no Workspace bears.
 */
export async function changeWorkspace(
  env: Cloudflare.Env,
  region: Region,
  ownerId: string,
  workspaceId: string,
  choice: WorkspaceChoice,
): Promise<
  WorkspaceName | "workspace_not_found" | "role_required" | "slug_taken" | "changed_meanwhile"
> {
  const home = regional(env, region);
  const role = await roleIn(home, ownerId, workspaceId);
  if (role === undefined) {
    return "workspace_not_found";
  }
  if (!mayRename(role)) {
    return "role_required";
  }
  const current = await home.accounts
    .prepare("SELECT id, slug, name FROM workspaces WHERE id = ?1")
    .bind(workspaceId)
    .first<WorkspaceName>();
  if (current === null) {
    return "workspace_not_found";
  }
  const changed = {
    id: current.id,
    slug: choice.slug ?? current.slug,
    name: choice.name?.trim() ?? current.name,
  };
  const directory = new Directory(env);
  const newSlug = changed.slug !== current.slug;
  if (newSlug) {
    // A Workspace made before the Directory held its slug is recorded here.
    await directory.record({ id: current.id, region });
    if (!(await directory.publish(slugName(changed.slug), current.id))) {
      return "slug_taken";
    }
  }
  try {
    const updated = await home.accounts
      .prepare(
        `UPDATE workspaces SET name = ?1, slug = ?2
         WHERE id = ?3 AND slug = ?4 AND EXISTS (
           SELECT 1 FROM workspace_members
           WHERE workspace_id = ?3 AND owner_id = ?5 AND role IN ('owner', 'admin')
         )`,
      )
      .bind(changed.name, changed.slug, current.id, current.slug, ownerId)
      .run();
    if (updated.meta.changes !== 1) {
      if (newSlug) {
        await directory.withdraw(slugName(changed.slug), current.id);
      }
      return "changed_meanwhile";
    }
  } catch (error) {
    if (newSlug) {
      await directory.withdraw(slugName(changed.slug), current.id).catch(() => undefined);
    }
    if (slugTakenInRegion(error)) {
      return "slug_taken";
    }
    throw error;
  }
  if (newSlug) {
    // The change is made: a failure here leaves the old slug pointing at this Workspace, which
    // only keeps it from being taken, and is not reported as a failure of the change.
    await directory.withdraw(slugName(current.slug), current.id).catch(() => undefined);
  }
  return changed;
}
