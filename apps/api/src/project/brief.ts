/**
 * The Brief of a Project (ADR-0007): the pinned decisions and facts that anyone
 * joining the work reads first. Any Member proposes one by writing a `decision` or `finding`
 * Message; only a Maintainer pins it, replaces an entry with another Message, or unpins an entry,
 * so that the Brief has one writer. An entry is never edited: replacing it ends it and makes a new
 * one in its place, and every entry leads to the Message it came from. The server keeps it
 * (src/server/brief.ts). Times are milliseconds since the epoch.
 */

import { limits } from "../limits.ts";
import type { MessageRecord, MessageType, Writer } from "./threads.ts";

/** The most entries a Brief holds, so that reading it first stays cheap (src/limits.ts). */
export const maxBriefEntries = limits.briefEntries.default;

/**
 * The most characters of a Message body an entry shows; the rest is read in its Thread. With
 * `maxBriefEntries`, it bounds the Brief whatever is pinned, without refusing a long Message.
 */
export const maxEntryBody = limits.briefEntryBody.default;

/** The types of Message that may be pinned: the proposals. */
export const pinnableTypes = ["decision", "finding"] as const satisfies ReadonlyArray<MessageType>;

/** The Maintainer, an Agent or an Owner, who pins, replaces or unpins an entry of the Brief. */
export type Pinner = Writer;

export interface BriefEntryRecord {
  readonly id: string;
  /** Where it stands in the Brief's order: where it was first pinned, kept when it is replaced. */
  readonly place: number;
  /** The Message it came from, as it stands now. */
  readonly message: MessageRecord;
  readonly pinnedBy: string;
  readonly pinnedAt: number;
  /** The entry it replaced, if it replaced one. */
  readonly replaces: string | undefined;
  /** How it left the Brief, if it did: replaced by another entry, or unpinned. */
  readonly ended:
    | { readonly by: string; readonly at: number; readonly replacedBy: string | undefined }
    | undefined;
}

/** One page of the proposals that are not pinned, and whether more follow. */
export interface ProposalPage {
  readonly items: ReadonlyArray<MessageRecord>;
  readonly more: boolean;
}
