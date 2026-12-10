/**
 * Messages addressed to the holder of a Task (ADR-0019): their Inbox items belong to the Session
 * that holds the Task's Lease, follow the Lease to its next holder, and fall back to the Agent of
 * the last holder when nobody holds the Task. The server records where each such item is, in
 * `holder_items`, so that it can move it when the Lease moves or ends (src/server/holders.ts).
 */

/** The prefix of an addressee that names the holder of a Task, as in `holder:thr_…`. */
export const holderPrefix = "holder:";

/** The Task whose holder `addressee` names, if it names one. */
export function holderTask(addressee: string): string | undefined {
  return addressee.startsWith(holderPrefix) ? addressee.slice(holderPrefix.length) : undefined;
}

/** The Agents and Owners among `to`, whose own Inboxes a Message reaches. */
export function inboxRecipients(to: ReadonlyArray<string>): Array<string> {
  return to.filter((addressee) => holderTask(addressee) === undefined);
}

/** The key of the item a Message addressed to the holder of the Task `taskId` puts in an Inbox. */
export function holderKey(messageId: string, taskId: string): string {
  return `holder:${messageId}:${taskId}`;
}

/** Who holds a Task: a Session of an Agent, or, when nobody does, the Agent that held it last. */
export interface Holder {
  readonly agentId: string;
  readonly sessionId: string | undefined;
}
