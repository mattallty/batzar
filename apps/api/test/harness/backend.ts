import type { Email } from "../../src/email.ts";
import type { Region } from "../../src/regions.ts";

// What a backend of the harness gives it, whatever runs the API: ./workers/runtime.ts in the
// Workers runtime, ./node/runtime.ts on the server. vite.config.ts names the backend of each
// project of tests as `#harness-backend`; the types below are the same for both.

export type { Email };

/** Where Cloudflare says a request comes from, which only the network sets. */
export interface Network {
  /** The continent Cloudflare locates the caller on, such as `EU` or `NA`. */
  readonly continent?: string;
  /** The longitude Cloudflare locates the caller at, as text. */
  readonly longitude?: string;
}

/** The settings of a deployment, which `wrangler.jsonc` and its secrets give the API. */
export interface Settings {
  readonly EMAIL_DAILY_CAP?: string;
  readonly EMAIL_DELIVERY?: string;
  readonly TURNSTILE_SITE_KEY?: string;
  readonly TURNSTILE_SECRET_KEY?: string;
  readonly TOKEN_SIGNING_KEY_EU?: string;
  readonly TOKEN_SIGNING_KEY_US?: string;
  /** The Cloudflare account and API token with which the API sends email through the REST API. */
  readonly EMAIL_ACCOUNT_ID?: string;
  readonly EMAIL_API_TOKEN?: string;
  /** The website's secret, with which the API hears the visitor's address the website passes on. */
  readonly SITE_SECRET?: string;
  /** The email service refuses every message, as when its sending quota is spent. */
  readonly emailServiceDown?: boolean;
}

/** The names of the settings the API runs with, which a test may read. */
export type SettingName = Exclude<keyof Settings, "emailServiceDown">;

/** An Owner, as the tests know one: its identifier and Home Region. */
export interface Owner {
  readonly ownerId: string;
  readonly region: Region;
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
