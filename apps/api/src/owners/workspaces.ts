import { Directory } from "../directory.ts";
import { newId } from "../ids.ts";
import { regional } from "../regions.ts";
import type { Region, RegionalStorage } from "../regions.ts";

interface PersonalWorkspace {
  id: string;
  slug: string;
  name: string;
}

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
  const row = await storage.accounts
    .prepare("SELECT 1 AS found FROM workspace_members WHERE workspace_id = ?1 AND owner_id = ?2")
    .bind(workspaceId, ownerId)
    .first<{ found: number }>();
  return row !== null;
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
  workspace: PersonalWorkspace,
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
