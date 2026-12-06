import { Directory } from "../directory.ts";
import { newId } from "../ids.ts";
import { regional } from "../regions.ts";
import type { Located, Region } from "../regions.ts";

/** Records an Owner in the Directory: its opaque identifier and its Region, nothing else. */
async function recordOwner(env: Cloudflare.Env, owner: Located): Promise<void> {
  await new Directory(env).record(owner);
}

/**
 * Makes sure an Owner is recorded in the Directory and has a personal Workspace; both are made
 * at the first sign-in, and again at a later one if that failed halfway.
 */
export async function ensurePersonalWorkspace(
  env: Cloudflare.Env,
  region: Region,
  ownerId: string,
): Promise<void> {
  const { accounts } = regional(env, region);
  const existing = await accounts
    .prepare(
      "SELECT 1 FROM workspace_members JOIN workspaces ON workspaces.id = workspace_members.workspace_id WHERE workspace_members.owner_id = ?1 AND workspaces.metadata = ?2",
    )
    .bind(ownerId, JSON.stringify({ personal: true }))
    .first();
  if (existing !== null) {
    return;
  }
  const owner = await accounts
    .prepare("SELECT name FROM owners WHERE id = ?1")
    .bind(ownerId)
    .first<{ name: string }>();
  await recordOwner(env, { id: ownerId, region });
  await createPersonalWorkspace(env, region, { id: ownerId, name: owner?.name ?? "" });
}

const slugAlphabet = "0123456789abcdefghjkmnpqrstvwxyz";

/** A slug for a personal Workspace: nothing taken from the Owner, who may rename it later. */
function personalSlug(): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    slugAlphabet.charAt(byte % 32),
  ).join("");
  return `w-${random}`;
}

/**
 * Creates the personal Workspace of a new Owner (docs/spec.md, user story 19), in the Owner's
 * Region, with the Owner as its only Member. Its slug is published in the Directory first,
 * which keeps slugs unique across both Regions.
 */
async function createPersonalWorkspace(
  env: Cloudflare.Env,
  region: Region,
  owner: { id: string; name: string },
): Promise<{ id: string; slug: string }> {
  const directory = new Directory(env);
  const id = newId("ws");
  await directory.record({ id, region });
  let slug = personalSlug();
  for (let attempt = 0; !(await directory.publish("workspace_slug", slug, id)); attempt++) {
    if (attempt === 4) {
      throw new Error("Could not find a free slug for a personal Workspace.");
    }
    slug = personalSlug();
  }
  const now = new Date().toISOString();
  const name = owner.name.trim() === "" ? "Personal" : `${owner.name.trim()}'s Workspace`;
  await regional(env, region).accounts.batch([
    regional(env, region)
      .accounts.prepare(
        "INSERT INTO workspaces (id, name, slug, created_at, metadata) VALUES (?1, ?2, ?3, ?4, ?5)",
      )
      .bind(id, name, slug, now, JSON.stringify({ personal: true })),
    regional(env, region)
      .accounts.prepare(
        "INSERT INTO workspace_members (id, workspace_id, owner_id, role, created_at) VALUES (?1, ?2, ?3, 'owner', ?4)",
      )
      .bind(newId("mem"), id, owner.id, now),
  ]);
  return { id, slug };
}
