import { z } from "zod";
import { Project, ThreadWithMessages, isIdentifier, readAsOwner } from "./projects.ts";
import type { Message } from "./projects.ts";
import type { Api } from "../api.ts";

/**
 * The signed-in Owner's Inbox, as the website shows it: what awaits them across their Projects,
 * read with `GET /auth/inbox` and settled with `POST /auth/inbox/:id/handle`, which acknowledges. An
 * item is a pointer (ADR-0015): its kind and the identifiers of its Project, Thread and Message.
 * The page reads the titles and the Author from the Projects themselves,
 * through the same `/v1` reads as the Project pages.
 */

export const InboxItem = z.object({
  id: z.string(),
  // A string, not the kinds known today: the API adds kinds (#144, #148), which show by name.
  kind: z.string(),
  project_id: z.string(),
  thread_id: z.string(),
  message_id: z.string().optional(),
  created_at: z.string(),
});

export type InboxItem = z.infer<typeof InboxItem>;

export const InboxPage = z.object({ items: z.array(InboxItem), next_page: z.string().nullable() });

const Awaiting = z.object({ awaiting: z.number() });

/** How the page names a kind of item, and what it asks of the Owner. */
interface KindShown {
  readonly name: string;
  readonly asks: string;
}

const kinds = new Map<string, KindShown>([
  ["addressed", { name: "Addressed to you", asks: "A Message addressed to you." }],
  [
    "ack_required",
    {
      name: "To acknowledge",
      asks: "A Message addressed to you that asks you to acknowledge it.",
    },
  ],
  [
    "review_requested",
    {
      name: "To review",
      asks: "A result the Project's review policy lets you review. Your verdict, or the Task leaving review, settles it.",
    },
  ],
  [
    "review_unmet",
    {
      name: "Review blocked",
      asks: "A result the review policy of a Project you maintain cannot decide: too few may review it. Change the policy in the Project's settings.",
    },
  ],
  ["lease_expiring", { name: "Lease lapsing", asks: "A Lease about to lapse." }],
  ["lease_lapsed", { name: "Lease lapsed", asks: "A Lease that lapsed: its Task is open again." }],
  [
    "task_landed",
    {
      name: "Landed",
      asks: "A Task whose result you approved: its holder landed the work, and it is done. Nothing is asked of you.",
    },
  ],
]);

/**
 * The name of a kind and what it asks; a kind the website does not know yet is named as the API
 * spells it, and still leads to its Thread.
 */
export function kindShown(kind: string): KindShown {
  return (
    kinds.get(kind) ?? {
      name: kind.replaceAll("_", " "),
      asks: "Something in this Thread awaits you.",
    }
  );
}

// How many items await, for each request of the website: the page and its layout both ask.
const awaitingByRequest = new WeakMap<Request, Promise<number | undefined>>();

/**
 * How many items await the signed-in Owner, or `undefined` when the API cannot say: asked once
 * for each request, however many parts of the page show it.
 */
export function awaitingOf(api: Api, request: Request): Promise<number | undefined> {
  const known = awaitingByRequest.get(request);
  if (known !== undefined) {
    return known;
  }
  const asked = askAwaiting(api, request).catch(() => undefined);
  awaitingByRequest.set(request, asked);
  return asked;
}

async function askAwaiting(api: Api, request: Request): Promise<number | undefined> {
  const response = await api.fetch(
    new Request(new URL("/auth/inbox/awaiting", request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (!response.ok) {
    return undefined;
  }
  const parsed = Awaiting.safeParse(await response.json().catch(() => undefined));
  return parsed.success ? parsed.data.awaiting : undefined;
}

/** An item with what the page read of it in its Project; what it could not read stays undefined. */
export interface ShownItem {
  readonly item: InboxItem;
  readonly project: Project | undefined;
  readonly title: string | undefined;
  readonly message: Message | undefined;
  /** The cursor of the page of its Thread that shows the Message, `undefined` for the first. */
  readonly after: string | undefined;
}

/**
 * What `readAsOwner` answers, or `undefined` when the API fails to: one Project or Thread that
 * cannot be read leaves its items with their identifiers, not the whole page in error.
 */
async function readOrNothing<T>(read: Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await read;
  } catch {
    return undefined;
  }
}

/**
 * How many pages of a Thread the page reads, at most, to find the Message of an item: past 500
 * Messages, the item shows its Thread without who wrote the Message.
 */
const threadPages = 5;

/**
 * The Thread `threadId` of the Project `projectId`, with the Messages `wanted` found in it, read
 * page by page until all are found or the Thread ends.
 */
async function readThread(
  api: Api,
  request: Request,
  projectId: string,
  threadId: string,
  wanted: ReadonlySet<string>,
): Promise<
  | { title: string; messages: Map<string, { message: Message; after: string | undefined }> }
  | undefined
> {
  const messages = new Map<string, { message: Message; after: string | undefined }>();
  let after: string | undefined;
  let title: string | undefined;
  for (let page = 0; page < threadPages; page++) {
    const query = new URLSearchParams({
      limit: "100",
      fields: "author_handle,to,ack_required,acknowledged_by",
    });
    if (after !== undefined) {
      query.set("after", after);
    }
    const thread = await readOrNothing(
      readAsOwner(
        api,
        request,
        `/v1/projects/${projectId}/threads/${threadId}?${query}`,
        ThreadWithMessages,
      ),
    );
    if (thread === undefined) {
      return title === undefined ? undefined : { title, messages };
    }
    title = thread.title;
    for (const message of thread.items) {
      if (wanted.has(message.id)) {
        messages.set(message.id, { message, after });
      }
    }
    if (!thread.more || messages.size === wanted.size) {
      break;
    }
    after = thread.cursor;
  }
  return title === undefined ? undefined : { title, messages };
}

/**
 * The items of a page with what their Projects say of them: each Project and each Thread read
 * once, however many items point at it.
 */
export async function showItems(
  api: Api,
  request: Request,
  items: ReadonlyArray<InboxItem>,
): Promise<Array<ShownItem>> {
  const readable = items.filter(
    (item) => isIdentifier(item.project_id) && isIdentifier(item.thread_id),
  );
  const projectIds = [...new Set(readable.map((item) => item.project_id))];
  const projects = new Map(
    await Promise.all(
      projectIds.map(
        async (id) =>
          [
            id,
            await readOrNothing(readAsOwner(api, request, `/v1/projects/${id}`, Project)),
          ] as const,
      ),
    ),
  );
  const threadKey = (item: InboxItem) => `${item.project_id}/${item.thread_id}`;
  const wanted = new Map<string, Set<string>>();
  for (const item of readable) {
    if (projects.get(item.project_id) === undefined) {
      continue;
    }
    const messages = wanted.get(threadKey(item)) ?? new Set<string>();
    if (item.message_id !== undefined) {
      messages.add(item.message_id);
    }
    wanted.set(threadKey(item), messages);
  }
  const threads = new Map(
    await Promise.all(
      [...wanted].map(async ([key, messages]) => {
        const [projectId = "", threadId = ""] = key.split("/");
        return [key, await readThread(api, request, projectId, threadId, messages)] as const;
      }),
    ),
  );
  return items.map((item) => {
    const thread = threads.get(threadKey(item));
    const found = item.message_id === undefined ? undefined : thread?.messages.get(item.message_id);
    return {
      item,
      project: projects.get(item.project_id),
      title: thread?.title,
      message: found?.message,
      after: found?.after,
    };
  });
}

/** Whether the Owner `ownerId` may still acknowledge `message`: it asks them and they have not. */
export function awaitsAcknowledgement(message: Message, ownerId: string): boolean {
  return (
    message.ack_required === true &&
    (message.to ?? []).includes(ownerId) &&
    message.body !== undefined &&
    message.superseded_by === undefined &&
    !(message.acknowledged_by ?? []).some((mark) => mark.id === ownerId)
  );
}
