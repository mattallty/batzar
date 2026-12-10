import type { AccountStore, Departure, WorkspaceName } from "../accounts/store.ts";
import { Directory, isPublishedIdentifier } from "../directory.ts";
import type { PublishedName } from "../directory.ts";
import { newId } from "../ids.ts";
import { limits } from "../limits.ts";
import { projectsByWorkspace } from "../project/projects.ts";
import { regional } from "../regions.ts";
import type { Region, RegionalStorage } from "../regions.ts";
import { storesOf } from "../stores.ts";
import { shownLimits } from "./workspace-limits.ts";

/**
 * The roles of a Workspace, those of Better Auth's organization plugin (ADR-0006, GLOSSARY.md).
 * An `owner` or an `admin` invites, removes, renames and tunes the brakes; only an `owner` deletes
 * the Workspace or changes another Member's role; a `member` works in it. A Workspace always keeps
 * at least one `owner`.
 */
export type WorkspaceRole = "owner" | "admin" | "member";

function isRole(role: string | undefined): role is WorkspaceRole {
  return role === "owner" || role === "admin" || role === "member";
}

/** Whether a role lets its Member rename the Workspace, change its slug and tune its brakes. */
export function mayRename(role: string): boolean {
  return role === "owner" || role === "admin";
}

/** Whether a role lets its Member tune the brakes the Workspace's Projects start from. */
export const mayTune = mayRename;

/** Workspaces one Owner may create, their personal Workspace aside. */
export const workspacesPerOwner = limits.workspacesPerOwner.default;

type PersonalWorkspace = WorkspaceName;

/** The personal Workspace of an Owner, if it exists. */
export async function personalWorkspace(
  accounts: AccountStore,
  ownerId: string,
): Promise<PersonalWorkspace | null> {
  return (await accounts.workspaces.personal(ownerId)) ?? null;
}

/** Whether an Owner is a Member of a Workspace stored in `storage`. */
export async function isMemberOf(
  storage: RegionalStorage,
  ownerId: string,
  workspaceId: string,
): Promise<boolean> {
  return (await storage.accounts.workspaces.roleOf(ownerId, workspaceId)) !== undefined;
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
    const made = newPersonalWorkspace((await accounts.owners.nameOf(ownerId)) ?? "");
    try {
      await accounts.workspaces.createPersonal(made, ownerId, newId("mem"), Date.now());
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
    await regional(env, region).accounts.workspaces.setSlug(workspace.id, slug);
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
    home.accounts.workspaces.ofOwner(ownerId),
    home.accounts.workspaces.membersAlongside(ownerId),
    projectsByWorkspace(env, home, ownerId),
  ]);
  return workspaces.map((workspace) => ({
    id: workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    personal: workspace.personal,
    created_at: workspace.createdAt,
    role: workspace.role,
    members: members
      .filter((member) => member.workspaceId === workspace.id)
      .map((member) => ({
        owner_id: member.ownerId,
        name: member.name,
        role: member.role,
        joined_at: member.joinedAt,
      })),
    projects: projects
      .filter((project) => project.workspace_id === workspace.id)
      .map(({ id, slug, name, region }) => ({ id, slug, name, region })),
    limits: shownLimits(workspace.limits, storesOf(env)),
  }));
}

/** How many Workspaces an Owner created, their personal Workspace aside. */
export async function countCreatedWorkspaces(
  home: RegionalStorage,
  ownerId: string,
): Promise<number> {
  return home.accounts.workspaces.countCreated(ownerId);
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
  let outcome: Awaited<ReturnType<AccountStore["workspaces"]["create"]>>;
  try {
    outcome = await home.accounts.workspaces.create(
      made,
      ownerId,
      newId("mem"),
      Date.now(),
      workspacesPerOwner,
    );
  } catch (error) {
    await directory.withdraw(slugName(made.slug), made.id).catch(() => undefined);
    throw error;
  }
  if (outcome !== "created") {
    const withdrawn = directory.withdraw(slugName(made.slug), made.id);
    await (outcome === "slug_taken" ? withdrawn.catch(() => undefined) : withdrawn);
    return outcome;
  }
  return made;
}

/** The role of an Owner in a Workspace of their Home Region, or `undefined` if not a Member. */
export async function roleIn(
  home: RegionalStorage,
  ownerId: string,
  workspaceId: string,
): Promise<WorkspaceRole | undefined> {
  const role = await home.accounts.workspaces.roleOf(ownerId, workspaceId);
  return isRole(role) ? role : undefined;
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
  const current = await home.accounts.workspaces.find(workspaceId);
  if (current === undefined) {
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
  let outcome: Awaited<ReturnType<AccountStore["workspaces"]["rename"]>>;
  try {
    outcome = await home.accounts.workspaces.rename(changed, current.slug, ownerId);
  } catch (error) {
    if (newSlug) {
      await directory.withdraw(slugName(changed.slug), current.id).catch(() => undefined);
    }
    throw error;
  }
  if (outcome !== "renamed") {
    if (newSlug) {
      const withdrawn = directory.withdraw(slugName(changed.slug), current.id);
      await (outcome === "slug_taken" ? withdrawn.catch(() => undefined) : withdrawn);
    }
    return outcome;
  }
  if (newSlug) {
    // The change is made: a failure here leaves the old slug pointing at this Workspace, which
    // only keeps it from being taken, and is not reported as a failure of the change.
    await directory.withdraw(slugName(current.slug), current.id).catch(() => undefined);
  }
  return changed;
}

/**
 * Takes `memberId` out of a team Workspace of the actor's Home Region, on behalf of `actorId`, who
 * leaves it when they are the same (#95): see `WorkspaceStore.remove`. `not_on_this_deployment`
 * on the Workers runtime, which removes nobody until the switch to the server (#175).
 */
export async function removeFromWorkspace(
  env: Cloudflare.Env,
  region: Region,
  actorId: string,
  workspaceId: string,
  memberId: string,
): Promise<Departure | "not_on_this_deployment"> {
  const { remove } = regional(env, region).accounts.workspaces;
  if (remove === undefined) {
    return "not_on_this_deployment";
  }
  return remove(workspaceId, actorId, memberId, Date.now());
}
