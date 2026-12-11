import { createMiddleware } from "hono/factory";
import { matchedRoutes } from "hono/route";
import { newId } from "./ids.ts";

/**
 * Everything a log line may hold: identifiers, the method, the route pattern
 * and the status. No field takes a body, a header, a query string or a free
 * text, so content cannot reach the server's journal (ADR-0001). This module is the
 * only one allowed to write to the console; the lint configuration refuses
 * `console` everywhere else in the API.
 */
interface RequestLog {
  request_id: string;
  method: string;
  /** The route pattern, such as `/v1/health`, never the path that was sent. */
  route: string;
  status: number;
}

function write(entry: RequestLog): void {
  // Fields are copied one by one so that nothing outside RequestLog slips in.
  console.log(
    JSON.stringify({
      event: "request",
      request_id: entry.request_id,
      method: entry.method,
      route: entry.route,
      status: entry.status,
    }),
  );
}

export type RequestLogVariables = { requestId: string };

/** Gives each request an identifier, returns it in `request-id`, and logs the request once answered. */
export const requestLog = createMiddleware<{ Variables: RequestLogVariables }>(async (c, next) => {
  const requestId = newId("req");
  c.set("requestId", requestId);
  await next();
  c.header("request-id", requestId);
  // Middlewares are registered for every method; the operation that answered is the last route with a method.
  const operation = matchedRoutes(c).findLast((route) => route.method !== "ALL");
  write({
    request_id: requestId,
    method: c.req.method,
    route: operation?.path ?? "unmatched",
    status: c.res.status,
  });
});

/**
 * What a Project did outside any request that someone must be able to see: a row of its outbox
 * given up after its last attempt, an alarm that could not be set, its deletion, restoration or
 * erasure (ADR-0017). Identifiers only, as in
 * RequestLog: the key of a row is made of identifiers.
 */
export type ProjectEvent =
  | {
      event: "outbox_row_given_up";
      project_id: string;
      recipient: string;
      action: "deliver" | "settle" | "settle_project" | "reassign" | "withdraw";
      key: string;
    }
  | {
      event:
        | "alarm_not_set"
        | "project_deleted"
        | "project_restored"
        | "project_erased"
        | "project_erasure_failed";
      project_id: string;
    };

export function logProjectEvent(entry: ProjectEvent): void {
  // Fields are copied one by one so that nothing outside ProjectEvent slips in.
  console.log(
    JSON.stringify(
      entry.event === "outbox_row_given_up"
        ? {
            event: entry.event,
            project_id: entry.project_id,
            recipient: entry.recipient,
            action: entry.action,
            key: entry.key,
          }
        : { event: entry.event, project_id: entry.project_id },
    ),
  );
}

/**
 * What the server's processes do as they start and stop (src/server/). Identifiers only, as in
 * RequestLog: a process id, a port, a count, an exit code, the names of variables of the
 * environment, never their values.
 */
export type ServerEvent =
  | { event: "server_listening"; pid: number; port: number }
  | { event: "server_stopping" | "server_stopped"; pid: number }
  // The primary of the release that a reload names took over from the primary before it.
  | { event: "primary_handed_over"; pid: number }
  | { event: "process_exited"; pid: number; code: number | null; signal: string | null }
  | {
      event: "processes_starting" | "processes_reloading" | "processes_reloaded";
      pid: number;
      processes: number;
    }
  | {
      event: "reload_failed";
      pid: number;
      reason: "configuration_invalid" | "process_exited" | "error";
    }
  | { event: "configuration_invalid"; pid: number; variables: ReadonlyArray<string> }
  | { event: "migrations_applied"; pid: number; migrations: ReadonlyArray<string> }
  | {
      event:
        | "database_connection_lost"
        | "purge_failed"
        | "jobs_failed"
        | "inbox_emails_failed"
        | "admission_emails_failed"
        | "waits_listening_lost"
        | "server_start_failed"
        | "reviews_recheck_failed";
      pid: number;
    }
  | { event: "account_not_found"; pid: number }
  | { event: "deletion_notice_not_sent"; pid: number; reason: "budget" | "failed" }
  | {
      // An Owner's Inbox email that did not go out (#103): by the Owner's identifier only.
      event: "inbox_email_not_sent";
      pid: number;
      owner_id: string;
      reason: "budget" | "failed";
    }
  | {
      // The email of an Admission that did not go out (#280): by the Waitlist entry's identifier
      // only.
      event: "admission_email_not_sent";
      pid: number;
      entry_id: string;
      reason: "budget" | "failed";
    }
  | { event: "operator_usage"; pid: number; usage: string }
  | {
      // An Owner's account deleted (#109): by identifiers and counts only.
      event: "account_deleted";
      pid: number;
      owner_id: string;
      agents: number;
      workspaces_erased: number;
      workspaces_left: number;
    }
  | {
      event: "job_failed" | "job_given_up";
      pid: number;
      job_id: string;
      kind: string;
      project_id: string;
      subject: string;
      attempts: number;
    };

export function logServerEvent(entry: ServerEvent): void {
  // Each event is checked by its type above, and holds no field that takes content.
  console.log(JSON.stringify(entry));
}
