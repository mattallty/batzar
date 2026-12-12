import { z } from "zod";
import type { Api } from "../api.ts";

/** A Workspace as the deletion of an account names it (#109). */
const WorkspaceOfDeletion = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  personal: z.boolean(),
  projects: z.number(),
});

export type WorkspaceOfDeletion = z.infer<typeof WorkspaceOfDeletion>;

/**
 * What deleting the signed-in Owner's account would do, from the API's
 * `GET /auth/account/deletion` (#109): the Agents it revokes, the Workspaces it erases with their
 * Projects, those the Owner leaves, and those of which they are the last owner, which stop it.
 */
export const DeletionPlan = z.object({
  agents: z.number(),
  erased_workspaces: z.array(WorkspaceOfDeletion),
  left_workspaces: z.array(WorkspaceOfDeletion),
  last_owner_of: z.array(WorkspaceOfDeletion),
});

export type DeletionPlan = z.infer<typeof DeletionPlan>;

/**
 * What deleting the signed-in Owner's account would do, asked of the API with the Owner's cookies,
 * or `undefined` where the API deletes no account yet.
 */
export async function readDeletionPlan(
  api: Api,
  request: Request,
): Promise<DeletionPlan | undefined> {
  const response = await api.fetch(
    new Request(new URL("/auth/account/deletion", request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (response.status === 400) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(`The API answered ${response.status} to GET /auth/account/deletion.`);
  }
  return DeletionPlan.parse(await response.json());
}

/** A count with its noun, in the singular for one. */
export function counted(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

/**
 * The signed-in Owner's Inbox email (#103), from the API's `GET /auth/account/inbox-email`:
 * whether it goes out, how long after the first item that waits, and the delays they may choose.
 */
export const InboxEmailSettings = z.object({
  enabled: z.boolean(),
  delay_minutes: z.number(),
  delays: z.array(z.number()),
});

export type InboxEmailSettings = z.infer<typeof InboxEmailSettings>;

/** The signed-in Owner's Inbox email settings, asked of the API with the Owner's cookies. */
export async function readInboxEmail(api: Api, request: Request): Promise<InboxEmailSettings> {
  const response = await api.fetch(
    new Request(new URL("/auth/account/inbox-email", request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (!response.ok) {
    throw new Error(`The API answered ${response.status} to GET /auth/account/inbox-email.`);
  }
  return InboxEmailSettings.parse(await response.json());
}

/** A provider linked to the Owner's account (ADR-0032): GitHub or Google, and since when. */
const LinkedProvider = z.object({ id: z.string(), name: z.string(), linked_at: z.string() });

export type LinkedProvider = z.infer<typeof LinkedProvider>;

/**
 * The providers linked to the signed-in Owner's account, from the API's
 * `GET /auth/account/providers`, or `undefined` when the API could not say: the rest of the account
 * page does without them.
 */
export async function readLinkedProviders(
  api: Api,
  request: Request,
): Promise<Array<LinkedProvider> | undefined> {
  const response = await api.fetch(
    new Request(new URL("/auth/account/providers", request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (!response.ok) {
    return undefined;
  }
  return z.object({ providers: z.array(LinkedProvider) }).parse(await response.json()).providers;
}

/**
 * The names of the providers this deployment offers to sign in with, from the API's
 * `GET /auth/providers`: none when the API could not say.
 */
export async function readOfferedProviders(api: Api, request: Request): Promise<Array<string>> {
  const response = await api.fetch(new Request(new URL("/auth/providers", request.url)));
  if (!response.ok) {
    return [];
  }
  return z
    .object({ providers: z.array(z.object({ name: z.string() })) })
    .parse(await response.json())
    .providers.map(({ name }) => name);
}
