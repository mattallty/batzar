import { Directory } from "../directory.ts";
import { regional } from "../regions.ts";
import type { RegionalStorage } from "../regions.ts";
import type { DeletedProject, DeletionRefusal, ProjectRecord } from "./object.ts";
import { indexed } from "./projects.ts";

/**
 * Deleting a Project (ADR-0017): a Maintainer Owner deletes it on the website, which hides it at
 * once; it is erased after a grace period unless a Maintainer Owner restores it before. While it
 * is deleted, its object keeps everything, its entry stays in its Workspace's index and its slug
 * in the Directory, so that restoring it brings it back as it was; every read of it answers that
 * it is not found. Erasing it removes all three.
 */

/** How long a deleted Project waits before it is erased: 30 days. */
export const deletionGrace = 30 * 24 * 60 * 60 * 1000;

/**
 * Erases what names the Project outside its object: its entry in its Workspace's index, then its
 * slug and identifier in the Directory, so that a new Project can take the slug. Each step can be
 * made again. The object then forgets everything itself.
 */
export async function eraseOutside(env: Cloudflare.Env, project: ProjectRecord): Promise<void> {
  const directory = new Directory(env);
  const workspace = await directory.locate(project.workspaceId);
  if (workspace !== undefined) {
    await regional(env, workspace)
      .accounts.prepare("DELETE FROM projects WHERE id = ?1")
      .bind(project.id)
      .run();
  }
  await directory.withdraw(
    { kind: "project_slug", workspaceId: project.workspaceId, value: project.slug },
    project.id,
  );
}

/** The Project `id` of an Owner's Workspaces, with its Region, as the index knows it. */
async function entryOf(home: RegionalStorage, ownerId: string, id: string) {
  const [entry] = await indexed(home, ownerId, { id, limit: 1 });
  return entry;
}

/**
 * Deletes the Project `id`, of a Workspace of the Owner, if they are one of its Maintainers and
 * typed its slug as `confirmation`. Deleting a deleted Project again answers it as it stands.
 */
export async function deleteProject(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
  id: string,
  confirmation: string,
  now: number,
): Promise<DeletedProject | DeletionRefusal | "slug_mismatch"> {
  const entry = await entryOf(home, ownerId, id);
  if (entry === undefined) {
    return "project_not_found";
  }
  if (entry.slug !== confirmation) {
    return "slug_mismatch";
  }
  return regional(env, entry)
    .projects.getByName(entry.id)
    .delete(ownerId, now, now + deletionGrace);
}

/** Restores the deleted Project `id`, of a Workspace of the Owner, if they are one of its Maintainers. */
export async function restoreProject(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
  id: string,
  now: number,
): Promise<ProjectRecord | DeletionRefusal> {
  const entry = await entryOf(home, ownerId, id);
  if (entry === undefined) {
    return "project_not_found";
  }
  return regional(env, entry).projects.getByName(entry.id).restore(ownerId, now);
}

/** The deleted Projects of the Workspaces an Owner belongs to, not erased yet, oldest first. */
export async function deletedProjectsOfOwner(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
): Promise<Array<DeletedProject>> {
  const entries = await indexed(home, ownerId);
  const deleted = await Promise.all(
    entries.map((entry) => regional(env, entry).projects.getByName(entry.id).deletion()),
  );
  return deleted.filter((project) => project !== undefined);
}
