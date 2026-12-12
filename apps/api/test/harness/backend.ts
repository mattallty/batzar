import type { Email } from "../../src/email.ts";

// The types the harness gives the tests (./index.ts), which the runtime of the server
// (./node/runtime.ts) implements.

export type { Email };

/** The settings of a deployment, which its environment gives the server (src/server/config.ts). */
export interface Settings {
  readonly EMAIL_DAILY_CAP?: string;
  readonly EMAIL_DELIVERY?: string;
  readonly TURNSTILE_SITE_KEY?: string;
  readonly TURNSTILE_SECRET_KEY?: string;
  readonly TOKEN_SIGNING_KEY?: string;
  /** The Cloudflare account and API token with which the API sends email through the REST API. */
  readonly EMAIL_ACCOUNT_ID?: string;
  readonly EMAIL_API_TOKEN?: string;
  /** The website's secret, with which the API hears the visitor's address the website passes on. */
  readonly SITE_SECRET?: string;
  /** The Operators, by Owner identifier, separated by commas or spaces (ADR-0033). */
  readonly OPERATOR_OWNER_IDS?: string;
  /** The OAuth applications of GitHub and Google sign-in (ADR-0032), which ./providers.ts fakes. */
  readonly OAUTH_GITHUB_CLIENT_ID?: string;
  readonly OAUTH_GITHUB_CLIENT_SECRET?: string;
  readonly OAUTH_GOOGLE_CLIENT_ID?: string;
  readonly OAUTH_GOOGLE_CLIENT_SECRET?: string;
  /** The email service refuses every message, as when its sending quota is spent. */
  readonly emailServiceDown?: boolean;
}

/** The names of the settings the API runs with, which a test may read. */
export type SettingName = Exclude<keyof Settings, "emailServiceDown">;

/** An Owner, as the tests know one: its identifier. */
export interface Owner {
  readonly ownerId: string;
}

export type WorkspaceRole = "owner" | "admin" | "member";

/** A WebSocket the API accepted, as the test holds it. */
export interface Socket {
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code: number; reason: string }) => void,
  ): void;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

/** What answers a request the API sends out, or `undefined` to let the next one answer. */
export type Answer = (request: Request) => Promise<Response | undefined> | Response | undefined;
